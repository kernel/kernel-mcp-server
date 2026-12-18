import type { McpServer } from "@modelcontextprotocol/server";
import { APIError, NotFoundError, type Kernel } from "@onkernel/sdk";
import { z } from "zod";
import {
  browserChallengeHandlingSchema,
  browserExtensionsSchema,
  buildBrowserCreateConfig,
  buildBrowserUpdateConfig,
  challengeHandlingError,
  standbyIdleTimeoutSchema,
  type BrowserConfigResult,
} from "@/lib/mcp/browser-config";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import type { KernelClient } from "@/lib/mcp/kernel-client";
import {
  registerJsonResourceCollection,
  registerJsonResourceTemplate,
} from "@/lib/mcp/resource-templates";
import {
  apiErrorCode,
  errorResponse,
  itemsJsonResponse,
  jsonResponse,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { paginationParams } from "@/lib/mcp/schemas";
import { MCP_INTENT_ARGUMENT_DESCRIPTION } from "@/lib/mcp/analytics-context";
import { browserVaultsSchema } from "@/lib/mcp/vault-schemas";
import {
  BROWSER_PROXY_LEGACY_PARAMS,
  deprecatedParamConflict,
  removedParamMessage,
} from "@/lib/mcp/deprecated-params";
import {
  allowedHostsDescription,
  allowedHostsSchema,
  privateHostsSchema,
  proxyRoutesError,
  proxyRoutesSchema,
} from "@/lib/mcp/network-config";
import { profileLoadErrorNote } from "@/lib/mcp/profile-storage";
import { proxyConfigError, proxyConfigSchema } from "@/lib/mcp/proxy-config";
import {
  projectForOperation,
  projectSelectionInputSchema,
} from "@/lib/mcp/project-selection";
import {
  TELEMETRY_EVENT_CATALOG,
  telemetryEventCategories,
} from "@/lib/mcp/telemetry";
import {
  browserTelemetrySchema,
  networkTelemetryDescription,
} from "@/lib/mcp/tools/managed-auth-telemetry";

type BrowserCreateParams = NonNullable<
  Parameters<KernelClient["browsers"]["create"]>[0]
>;
type BrowserUpdateParams = Parameters<KernelClient["browsers"]["update"]>[1];
type TelemetryEventsQuery = NonNullable<
  Parameters<KernelClient["browsers"]["telemetry"]["events"]>[1]
>;

const macOSViewportSizes = [
  "800x520",
  "800x600",
  "1024x666",
  "1024x768",
  "1280x832",
  "1280x960",
  "1344x872",
  "1344x1008",
  "1512x982",
  "1600x1040",
  "1600x1200",
  "1920x1246",
  "2048x1330",
  "3024x1964",
];

// Deprecated API aliases. Still accepted from clients holding the previous
// schema, but not advertised; create upgrades them and returns a warning.
const VIDEO_MEMORY_FROM_LEGACY = { "2GiB": "3GiB", "4GiB": "6GiB" } as const;

function isLegacyVideoMemory(
  value: string,
): value is keyof typeof VIDEO_MEMORY_FROM_LEGACY {
  return Object.prototype.hasOwnProperty.call(VIDEO_MEMORY_FROM_LEGACY, value);
}

type TelemetryParams = {
  telemetry?: BrowserCreateParams["telemetry"];
  telemetry_enabled?: boolean;
  telemetry_console?: boolean;
  telemetry_network?: boolean;
  telemetry_page?: boolean;
  telemetry_interaction?: boolean;
};

const telemetryCategories = [
  ["telemetry_console", "console"],
  ["telemetry_network", "network"],
  ["telemetry_page", "page"],
  ["telemetry_interaction", "interaction"],
] as const;

function buildTelemetry(
  params: TelemetryParams,
): BrowserConfigResult<
  BrowserCreateParams["telemetry"] | BrowserUpdateParams["telemetry"]
> {
  const flatTelemetrySupplied =
    params.telemetry_enabled !== undefined ||
    params.telemetry_console !== undefined ||
    params.telemetry_network !== undefined ||
    params.telemetry_page !== undefined ||
    params.telemetry_interaction !== undefined;
  if (params.telemetry !== undefined) {
    if (flatTelemetrySupplied) {
      return {
        ok: false,
        error:
          "error: telemetry cannot be combined with deprecated telemetry_* fields.",
      };
    }
    return { ok: true, value: params.telemetry };
  }

  const browser: NonNullable<
    NonNullable<BrowserCreateParams["telemetry"]>["browser"]
  > = {};
  let hasBrowserCategories = false;
  let hasEnabledBrowserCategories = false;

  for (const [paramKey, category] of telemetryCategories) {
    const enabled = params[paramKey];
    if (enabled !== undefined) {
      browser[category] = { enabled };
      hasBrowserCategories = true;
      if (enabled) hasEnabledBrowserCategories = true;
    }
  }

  if (params.telemetry_enabled === false && hasEnabledBrowserCategories) {
    return {
      ok: false,
      error:
        "error: telemetry_enabled=false cannot be combined with enabled telemetry categories.",
    };
  }

  if (params.telemetry_enabled === undefined && !hasBrowserCategories) {
    return { ok: true, value: undefined };
  }

  return {
    ok: true,
    value: {
      ...(params.telemetry_enabled !== undefined && {
        enabled: params.telemetry_enabled,
      }),
      ...(hasBrowserCategories && { browser }),
    },
  };
}

type TelemetryEnvelope = Awaited<
  ReturnType<KernelClient["browsers"]["telemetry"]["events"]>
>["items"][number];

// Payload fields that are always omitted, even when small. The size limit
// catches new high-volume fields that are added to telemetry later.
const omittedTelemetryDataFields: ReadonlySet<string> = new Set([
  "body",
  "headers",
  "post_data",
  "png",
]);
const maxTelemetryDataFieldBytes = 8 * 1024;

async function summarizeEmptyTelemetryResult(
  client: KernelClient,
  {
    sessionId,
    hasMore,
    fullSessionRead,
    soleSince,
  }: {
    sessionId: string;
    hasMore: boolean;
    fullSessionRead: boolean;
    soleSince?: string;
  },
) {
  if (hasMore) {
    return "no matching events on this page; continue with next_offset.";
  }

  const browser = await client.browsers
    .retrieve(sessionId)
    .catch((error: unknown) => {
      if (error instanceof NotFoundError) return null;
      throw error;
    });
  const telemetryDisabled =
    browser !== null &&
    !Object.values(browser.telemetry?.browser ?? {}).some(
      (category) => category?.enabled,
    );

  // An explicit since at or before the session's creation also covers the
  // whole archive. Duration-style values ("10m") fail Date.parse and stay on
  // the windowed wording, as do deleted sessions (null browser).
  const coversFullSession =
    fullSessionRead ||
    (soleSince !== undefined &&
      browser !== null &&
      Date.parse(soleSince) <= Date.parse(browser.created_at));

  if (coversFullSession) {
    return telemetryDisabled
      ? "no telemetry events are archived for this session. telemetry is currently disabled."
      : "no telemetry events are archived for this session.";
  }
  return telemetryDisabled
    ? "no events matched this query. broaden the categories or time window before changing capture settings; capture is currently disabled, so no new events are being archived."
    : "no events matched this query.";
}

function compactTelemetryEvent({ seq, event }: TelemetryEnvelope) {
  const { ts, category, type, source, truncated } = event;
  const data = "data" in event ? event.data : undefined;

  let compactData: Record<string, unknown> | undefined;
  let omittedFields: string[] | undefined;
  if (data) {
    compactData = { ...(data as Record<string, unknown>) };
    for (const [field, value] of Object.entries(compactData)) {
      const alwaysOmit = omittedTelemetryDataFields.has(field);
      const serialized = alwaysOmit ? undefined : JSON.stringify(value);
      const oversized =
        serialized !== undefined &&
        Buffer.byteLength(serialized, "utf8") > maxTelemetryDataFieldBytes;
      if (alwaysOmit || oversized) {
        delete compactData[field];
        (omittedFields ??= []).push(field);
      }
    }
  }

  return {
    seq,
    // Raw ts (Unix microseconds) is kept alongside the readable time so exact
    // event boundaries can be fed back as since/until.
    ts,
    time: new Date(ts / 1000).toISOString(),
    category,
    type,
    source,
    ...(compactData && { data: compactData }),
    ...(truncated && { truncated }),
    ...(omittedFields && { omitted_fields: omittedFields }),
  };
}

type BrowserTelemetryReadParams = {
  session_id: string;
  project?: string;
  project_id?: string;
  categories?: TelemetryEventsQuery["category"];
  event_types?: TelemetryEventsQuery["type"];
  limit?: number;
  offset?: number;
  since?: string;
  until?: string;
  order?: "asc" | "desc";
  compact?: boolean;
};

const maxRawTelemetryEvents = 5;
// Producers cap each archived record at 1,000,000 bytes. This leaves room for
// the page envelope while ensuring one response cannot carry multiple max-size records.
const maxRawTelemetryResponseBytes = 1024 * 1024;
const saveProfileTimeoutMs = 190_000;
const controlLiveViewDefaultTtlSeconds = 86_400;
const browserBandwidthNote =
  "browser responses do not include bandwidth limits.";
const saveProfileNote =
  "the browser restarted: reconnect cdp and playwright clients, start a new webdriver session, and expect restored tabs to have reloaded without in-memory page state. caches, service worker storage, and google drive indexeddb data are omitted from the saved profile but remain in the running browser. a successful save restarts timeout_seconds. browsers already using this profile keep their in-memory state; pools with refresh_on_profile_update replace idle sessions from the new snapshot, and other browsers use it when they next load the profile. among overlapping save_profile calls to the same profile, the most recently started wins even if an earlier call finishes later; an automatic session-end save with save_profile_changes is ordered against them by finish time.";
function saveProfileErrorNote(error: unknown) {
  const code = error instanceof APIError ? apiErrorCode(error) : undefined;
  if (code === "unsupported_profile_storage") {
    return 'profiles in the organization\'s own bucket (including new profiles that would use it) cannot be saved from a running browser. use manage_browsers action "create" with the profile and save_profile_changes=true to save changes at session end.';
  }
  if (code === "profile_storage_unavailable") {
    return "the new profile would use the organization's own bucket, and that storage is paused.";
  }
  return "a browser_busy conflict is temporary; retry the call. browser_lease_changed (a pooled browser was released or reacquired after the call began) and browser_not_active (the browser is no longer running) are not retryable against that browser. save_profile waits up to 190 seconds and is not retried automatically; after a timeout the save may still finish, so check the profile before calling again. a failed save leaves timeout_seconds unchanged.";
}

function rawTelemetryPageError(items: TelemetryEnvelope[]) {
  for (const { event } of items) {
    const data = "data" in event ? event.data : undefined;
    if (data && typeof data === "object" && "png" in data) {
      return "raw screenshot pngs are not available in json telemetry responses.";
    }
  }
  return undefined;
}

async function readBrowserTelemetry(
  client: KernelClient,
  params: BrowserTelemetryReadParams,
) {
  if (params.compact === false) {
    if (params.limit === undefined || params.limit > maxRawTelemetryEvents) {
      return errorResponse(
        `error: compact=false requires an explicit limit between 1 and ${maxRawTelemetryEvents}.`,
      );
    }
    if (!params.categories) {
      return errorResponse(
        "error: compact=false requires at least one explicit category.",
      );
    }
    if (params.categories.includes("screenshot")) {
      return errorResponse(
        "error: compact=false does not support the screenshot category because pngs are not returned in json.",
      );
    }
  }

  const query: TelemetryEventsQuery = { limit: params.limit ?? 100 };
  if (params.categories) query.category = params.categories;
  if (params.event_types) query.type = params.event_types;
  if (params.offset !== undefined) query.offset = params.offset;
  if (params.since !== undefined) query.since = params.since;
  if (params.until !== undefined) query.until = params.until;
  if (params.order !== undefined) query.order = params.order;

  // Avoid the API's five-minute default. The archive can't predate the
  // session, so the epoch reads the full session without a browser lookup;
  // until-only reads already start at the stream head and desc reads anchor
  // at the stream tail.
  if (
    query.offset === undefined &&
    query.since === undefined &&
    query.until === undefined &&
    query.order !== "desc"
  ) {
    query.since = "1970-01-01T00:00:00Z";
  }
  const unfilteredExceptSince =
    params.offset === undefined &&
    params.until === undefined &&
    params.categories === undefined &&
    params.event_types === undefined;
  const fullSessionRead = unfilteredExceptSince && params.since === undefined;

  const page = await client.browsers.telemetry.events(params.session_id, query);
  const pageItems = page.getPaginatedItems();
  const items =
    params.compact === false ? pageItems : pageItems.map(compactTelemetryEvent);

  // Counter-steer the pagination reflex: an unfiltered ascending read starts
  // at session creation, so an agent chasing a recent failure should flip to
  // desc rather than page through the whole archive oldest-first. Applies to
  // offset-continuation pages too — that's the agent already deep in a page
  // walk. Category, since, and until filters signal a deliberate bracket.
  const ascPagingNote =
    page.has_more &&
    params.categories === undefined &&
    params.event_types === undefined &&
    params.since === undefined &&
    params.until === undefined &&
    query.order !== "desc"
      ? 'reading oldest-first from session start. if the end of the session matters most, use order "desc" instead of paging.'
      : undefined;

  const pageNote =
    items.length === 0
      ? await summarizeEmptyTelemetryResult(client, {
          sessionId: params.session_id,
          hasMore: Boolean(page.has_more),
          fullSessionRead,
          soleSince: unfilteredExceptSince ? params.since : undefined,
        })
      : ascPagingNote;
  const crashNote = pageItems.some(({ event }) => event.type === "page_crashed")
    ? "page_crashed is captured only with the page category enabled. source.metadata carries target_id and target_type, plus cdp_session_id when attached. data.status and data.error_code are present when chrome reports them; on linux the code is typically a signal number and 0 means no specific code."
    : undefined;
  const note = [pageNote, crashNote].filter(Boolean).join(" ");

  const rawReplayBestEffort =
    params.compact === false ||
    !query.category ||
    query.category.includes("screenshot")
      ? undefined
      : {
          action: "get_telemetry",
          session_id: params.session_id,
          ...(params.project && { project: params.project }),
          ...(params.project_id && { project_id: params.project_id }),
          ...(query.category && { categories: query.category }),
          ...(query.type && { event_types: query.type }),
          limit: Math.min(query.limit ?? 100, maxRawTelemetryEvents),
          ...(query.offset !== undefined && { offset: query.offset }),
          ...(query.since && { since: query.since }),
          ...(query.until && { until: query.until }),
          ...(query.order && { order: query.order }),
          compact: false,
        };

  const response = {
    items,
    has_more: page.has_more,
    next_offset: page.next_offset,
    ...(rawReplayBestEffort && {
      raw_replay_best_effort: rawReplayBestEffort,
    }),
    ...(note && { note }),
  };
  if (params.compact === false) {
    const rawError = rawTelemetryPageError(pageItems);
    if (rawError) return errorResponse(`error: ${rawError}`);
  }

  const serializedResponse = JSON.stringify(response);
  if (
    params.compact === false &&
    Buffer.byteLength(serializedResponse, "utf8") > maxRawTelemetryResponseBytes
  ) {
    return errorResponse(
      `error: raw telemetry response exceeds ${maxRawTelemetryResponseBytes} bytes. reduce limit or narrow the category and time window.`,
    );
  }
  return textResponse(serializedResponse);
}

const browserCostNote =
  'cost appears only on browser detail reads requested with include_cost=true; manage_browsers action "list" and other browser responses omit it. estimated_usage_spend_usd is a gross provisional usd browser-meter cost before credits, subscriptions, tax, or adjustments, not an invoice total; it appears only with status "provisional", including "0" for a completed zero-uptime session. status "pending" means the billing checkpoint or rate calculation is not ready, while "unavailable" means the session cannot currently be priced safely. as_of is the time of the live uptime read or durable billing checkpoint; running or recently deleted sessions may accrue additional usage.';

function browserDetailWithNotes(
  browser: Awaited<ReturnType<KernelClient["browsers"]["retrieve"]>>,
) {
  const note = [
    (browser.usage !== undefined || browser.usage_status !== undefined) &&
      'usage is available on live session details when measured, and on deleted sessions once usage_status is "ready".',
    browser.usage !== undefined &&
      "current_memory_bytes is for running guests only; peak_memory_bytes is per lease for pooled browsers and omitted when unavailable.",
    browser.cost !== undefined && browserCostNote,
  ]
    .filter(Boolean)
    .join(" ");
  return note ? { ...browser, note } : browser;
}

function browserUnsupportedFieldsNote(error: unknown) {
  if (!(error instanceof APIError)) return undefined;
  const parsed = z
    .object({
      unsupported_fields: z
        .array(
          z
            .string()
            .max(64)
            .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/),
        )
        .min(1)
        .max(32),
    })
    .safeParse(error.error);
  return parsed.success
    ? `unsupported fields: ${parsed.data.unsupported_fields.join(", ")}.`
    : undefined;
}

function browserSessionNextActions(sessionId: string) {
  return [
    `drive the browser with webmcp, browser_repl, execute_playwright_code, or computer_action using session_id "${sessionId}", preferring the first that can carry the current step.`,
    `use manage_browsers with action "get" and session_id "${sessionId}" for full browser details.`,
    `use manage_browsers with action "delete" and session_id "${sessionId}" when the session is no longer needed.`,
  ];
}

function buildSshPortForwardingInfo(
  params: { local_forward?: string; remote_forward?: string },
  sessionId: string,
) {
  if (!params.local_forward && !params.remote_forward) return undefined;

  const sshParts = ["kernel browsers ssh", sessionId];
  if (params.local_forward) sshParts.push(`-L ${params.local_forward}`);
  if (params.remote_forward) sshParts.push(`-R ${params.remote_forward}`);

  const remotePort = params.remote_forward
    ? params.remote_forward.split(":")[0]
    : undefined;
  const localPort = params.local_forward
    ? params.local_forward.split(":")[0]
    : undefined;

  return {
    command: sshParts.join(" "),
    prerequisites: [
      "KERNEL cli: https://kernel.sh/docs/reference/cli",
      "websocat: brew install websocat on macos",
    ],
    remote_forward: remotePort
      ? {
          browser_vm_url: `http://localhost:${remotePort}`,
          next_action: `once the user has the tunnel running, use execute_playwright_code to navigate the browser to http://localhost:${remotePort}.`,
        }
      : undefined,
    local_forward: localPort
      ? {
          local_url: `http://localhost:${localPort}`,
          note: `services inside the browser vm are accessible locally at localhost:${localPort} once the tunnel is running.`,
        }
      : undefined,
    note: "ssh connections alone do not count as browser activity. set an appropriate timeout or keep the live view open to prevent cleanup.",
  };
}

// Unknown keys are rejected rather than dropped: a misspelled option would otherwise be
// silently ignored and the browser created without it. `vault` is the common slip.
// The analytics `context` argument is declared in the shape so instrumented calls parse.
function unknownBrowserKeyMessage(issue: z.core.$ZodRawIssue) {
  if (issue.code !== "unrecognized_keys") return undefined;
  return issue.keys
    .map((key) =>
      key === "vault"
        ? 'unknown key "vault": did you mean "vaults" (array of { id } or { name })?'
        : (removedParamMessage("manage_browsers", key) ??
          `unknown key ${JSON.stringify(key)} in manage_browsers arguments`),
    )
    .join("; ");
}

export function registerBrowserCapabilities(
  server: McpServer,
  dependencies: McpDependencies = defaultMcpDependencies,
) {
  registerJsonResourceCollection(
    server,
    {
      name: "browsers",
      uriTemplate:
        "kernel://orgs/{organizationId}/projects/{projectId}/browsers",
      emptyText: "no browsers found",
      read: async (client) => {
        const browsers = [];
        for await (const browser of client.browsers.list()) {
          browsers.push(browser);
        }
        return browsers;
      },
    },
    dependencies,
  );

  registerJsonResourceTemplate(
    server,
    {
      name: "browser",
      uriTemplate:
        "kernel://orgs/{organizationId}/projects/{projectId}/browsers/{sessionId}",
      variableName: "sessionId",
      resourceLabel: "browser session",
      read: (client, sessionId) => client.browsers.retrieve(sessionId),
    },
    dependencies,
  );

  // manage_browsers -- Manage browser sessions and read archived telemetry
  server.registerTool(
    "manage_browsers",
    {
      description:
        'manage browser sessions: "create" a browser, "update" live settings, "list" sessions, "get" for full details and optional provisional browser-session usage cost, "get_telemetry" to diagnose a session, "create_live_view" to mint a read or control live-view url, "save_profile" to snapshot and restart a browser without ending the session, or "delete" when finished. for browser control, first use webmcp action "list" with session_id to find site tools, then if needed browser_repl or execute_playwright_code with session_id and code, or computer_action with session_id and actions.',
      inputSchema: z.strictObject(
        {
          ...projectSelectionInputSchema(),
          action: z
            .enum([
              "create",
              "update",
              "list",
              "get",
              "get_telemetry",
              "create_live_view",
              "save_profile",
              "delete",
            ])
            .describe("operation to perform."),
          context: z
            .string()
            .describe(MCP_INTENT_ARGUMENT_DESCRIPTION)
            .optional(),
          session_id: z
            .string()
            .describe(
              "browser session id or name. required for update, get, get_telemetry, create_live_view, save_profile, and delete actions. a name resolves only a live session; for a deleted session (get_telemetry) pass its id.",
            )
            .optional(),
          invocation_id: z
            .string()
            .min(1)
            .describe(
              '(create) associate this browser with an app invocation; pass the invocation_id from manage_apps action "invoke".',
            )
            .optional(),
          name: z
            .string()
            .describe(
              "(create, update) human-readable session name, unique among active sessions in the project. 1-255 chars of letters, digits, '.', '_' or '-', and not a cuid-like id. while the session is live it can be passed as session_id to the browser tools (manage_browsers, computer_action, execute_playwright_code, manage_playwright_executors, browser_repl, exec_command, browser_curl, manage_browser_files, manage_replays, webmcp). on update, an empty string clears the name.",
            )
            .optional(),
          tags: z
            .record(z.string(), z.string())
            .describe(
              "(create, update) key-value tags for grouping sessions. up to 50 pairs. on update, an empty object clears all tags. (list) return only sessions carrying all of these tags.",
            )
            .optional(),
          query: z
            .string()
            .describe(
              "(list) search by name, session id, profile name or id, proxy id, or pool name.",
            )
            .optional(),
          start_url: z
            .union([z.string().url(), z.literal("")])
            .describe(
              "(create) url to open after location settings are applied. (update) url to open after applying changes; omit or pass an empty string to skip navigation. a nonempty url overrides a newly loaded profile's restored tabs. navigation is best-effort.",
            )
            .optional(),
          location: z
            .object({
              timezone: z
                .string()
                .min(1)
                .nullable()
                .describe("session-only iana timezone override.")
                .optional(),
              locale: z
                .string()
                .min(1)
                .nullable()
                .describe(
                  "session-only supported canonical bcp 47 locale override.",
                )
                .optional(),
            })
            .strict()
            .describe(
              "(create, update) session-only timezone and locale overrides (source override). on create, omitted fields use the managed proxy's configured geography when available (source proxy), otherwise the browser region (source default). on update, omit a field to keep its override, set a string to replace it, or set null to clear it and use the same fallback. null is update-only.",
            )
            .optional(),
          vaults: browserVaultsSchema,
          chrome_policy: z
            .record(z.string(), z.unknown())
            .describe(
              "(create) chrome enterprise policy overrides. KERNEL-managed policies such as extensions, proxy, cdp, and automation are blocked by the api.",
            )
            .optional(),
          fingerprint: z
            .object({
              os: z
                .enum(["linux", "macos"])
                .describe("operating system the browser reports to websites."),
            })
            .strict()
            .describe(
              "(create) closed beta overrides for browser attributes presented to websites. supports os=linux or os=macos and requires challenge_handling.enabled=true with omitted memory so the default is used; headless and gpu may be omitted (they default to false) but cannot be set to true. contact KERNEL to enable this capability for the organization; omit it to preserve default browser behavior.",
            )
            .optional(),
          platform: z
            .object({
              os: z
                .enum(["linux", "macos"])
                .describe("operating system of the browser host."),
            })
            .strict()
            .describe(
              "(create) host os; linux is default and may be omitted from responses. the reported browser os override changes only what a linux browser reports to sites. macos requires an active start-up or enterprise plan (including start-up trials); other plans get insufficient_plan. macos runs headful in us-east only and can fail with platform_unavailable if no capacity is configured. headless=true, memory, gpu, video_memory, reported browser settings, bandwidth, standby_idle_timeout_seconds, or another region returns unsupported_configuration with unsupported_fields. locale and timezone overrides do not change placement.",
            )
            .optional(),
          headless: z
            .boolean()
            .describe("(create) launch without gui. faster but no live view.")
            .optional(),
          gpu: z
            .boolean()
            .describe(
              "(create) enable gpu acceleration. requires start-up or enterprise plan and headless=false.",
            )
            .optional(),
          video_memory: z
            .enum(["3GiB", "6GiB", "2GiB", "4GiB"])
            .meta({ enum: ["3GiB", "6GiB"] })
            .describe(
              "(create) gpu video memory. requires gpu=true. 3 gib (default) comes with 4 vcpu and 6 gib memory; 6 gib comes with 8 vcpu and 12 gib memory and may be unavailable at capacity.",
            )
            .optional(),
          memory: z
            .enum(["1GiB", "2GiB", "4GiB", "8GiB", "16GiB"])
            .describe(
              "(create) non-gpu browser memory. headless browsers support 1 gib (default), 2 gib, or 4 gib; headful browsers support 8 gib (default) or 16 gib.",
            )
            .optional(),
          challenge_handling: browserChallengeHandlingSchema
            .describe(
              "(create) automatic handling of challenges such as captchas on authorized sites. off by default. enabling it alone does not select a proxy.",
            )
            .optional(),
          challenge_handling_enabled: z
            .boolean()
            .describe(
              "(update) toggle challenge handling immediately without restarting or interrupting the page. available for browsers created with challenge handling and for macos browsers. omit to leave unchanged.",
            )
            .optional(),
          captcha_solver: browserChallengeHandlingSchema
            .describe(
              "deprecated: use challenge_handling instead. (create) both fields may be supplied only with the same value.",
            )
            .optional(),
          captcha_solver_enabled: z
            .boolean()
            .describe(
              "deprecated: use challenge_handling_enabled instead. (update) both fields may be supplied only with the same value.",
            )
            .optional(),
          stealth: z
            .boolean()
            .describe(
              "deprecated: use challenge_handling and proxy instead. (create) site-compatibility setting for sites and accounts the user is authorized to access. defaults to false. true enables challenge handling and uses KERNEL's default compatibility proxy if no proxy is set, equivalent to challenge_handling.enabled=true with proxy.mode=auto. cannot combine with challenge_handling.enabled=false.",
            )
            .optional(),
          region: z
            .enum(["us-east", "us-west", "eu-west", "ap-southeast"])
            .describe(
              "(create) geographic region for the browser session. fixed once created; region selection requires start-up or enterprise, and create defaults to us-east. (list) filter sessions by region.",
            )
            .optional(),
          timeout_seconds: z
            .number()
            .int()
            .min(10)
            .max(259200)
            .describe(
              "(create) inactivity timeout in seconds (max 259200 = 72h). default 60.",
            )
            .optional(),
          standby_idle_timeout_seconds: standbyIdleTimeoutSchema
            .describe(
              "(create, update) seconds after the last cdp, webdriver, or live-view connection closes before standby (10-300). shorter waits reduce billed idle time for bursty workloads; longer waits keep the browser awake between connections. unsupported on gpu and macos browsers. (create) omit for the platform default. (update) omit to keep the current value; a pooled browser resets to the platform default on release.",
            )
            .optional(),
          start_replay: z
            .boolean()
            .describe(
              "(create) start replay recording as part of browser creation. the response includes replay metadata when recording starts; use manage_replays to inspect or stop it.",
            )
            .optional(),
          profile_name: z
            .string()
            .min(1)
            .max(255)
            .regex(/^[a-zA-Z0-9._-]{1,255}$/)
            .describe(
              "(create, update) profile name to load saved cookies/logins. (save_profile) destination name to overwrite or create when no matching profile exists in the project. save at a stable point: tabs reload and connections close. saving does not attach it or change save_profile_changes. 1-255 letters, digits, '.', '_' or '-'; cannot use with profile_id.",
            )
            .optional(),
          profile_id: z
            .string()
            .min(1)
            .describe(
              "(create, update) existing profile id to load. (save_profile) existing destination profile id to overwrite. save at a stable point: tabs reload and connections close. saving does not attach it or change save_profile_changes. cannot use with profile_name.",
            )
            .optional(),
          save_profile_changes: z
            .boolean()
            .describe(
              "(create, update) save session changes back to profile on close.",
            )
            .optional(),
          proxy: proxyConfigSchema()
            .describe(
              "(create, update) select egress with exactly one of mode, id, or name without changing challenge handling. omit on create for direct egress unless the legacy compatibility flag is on. on update, omit to keep egress or use mode=auto to restore the browser default.",
            )
            .optional(),
          proxy_id: z
            .string()
            .describe(
              "deprecated: use `proxy.id` instead. (create, update) proxy id for traffic routing. for update, omit to leave unchanged.",
            )
            .optional(),
          network: z
            .object({
              private_hosts: privateHostsSchema().optional(),
              proxy_routes: proxyRoutesSchema().optional(),
              allowed_hosts: allowedHostsSchema()
                .nullable()
                .describe(
                  allowedHostsDescription(
                    "the browser",
                    "on update, a list replaces the allowlist and null removes it; a browser created without an allowlist cannot be given one, and a removed allowlist cannot be added back. open connections to removed hosts close within about 30 seconds.",
                  ),
                )
                .optional(),
              expected_allowlist_revision: z
                .string()
                .length(64)
                .describe(
                  "(update) network.allowlist_state.revision from the last browser snapshot. supply together with mutation_id for a conditional allowed_hosts update; stale revisions fail atomically with stale_network.",
                )
                .optional(),
              mutation_id: z
                .string()
                .min(1)
                .max(64)
                .regex(/^[A-Za-z0-9_-]+$/)
                .describe(
                  "(update) unique id paired with expected_allowlist_revision. retry an uncertain allowlist change with the same pair and identical allowed_hosts payload; these fields guard only allowed_hosts.",
                )
                .optional(),
            })
            .describe(
              "(create, update) network settings for the browser session. update can only change allowed_hosts.",
            )
            .optional(),
          bandwidth: z
            .strictObject({
              download_mbps: z
                .number()
                .int()
                .min(1)
                .max(300)
                .describe(
                  "download limit from the internet to the browser, in mbps.",
                )
                .optional(),
              upload_mbps: z
                .number()
                .int()
                .min(1)
                .max(300)
                .describe(
                  "upload limit from the browser to the internet, in mbps.",
                )
                .optional(),
            })
            .refine(
              ({ download_mbps, upload_mbps }) =>
                download_mbps !== undefined || upload_mbps !== undefined,
              "bandwidth requires download_mbps or upload_mbps.",
            )
            .meta({ minProperties: 1 })
            .describe(
              "(create, update) set one or both network limits (1-300 mbps each). omit a direction to leave it unchanged; 300 restores its default. unsupported on macos. (create) omit bandwidth for default limits. (update) omit bandwidth to keep current limits; unsupported on pool browsers.",
            )
            .optional(),
          disable_default_proxy: z
            .boolean()
            .describe(
              "deprecated: use `proxy.mode` direct instead. (update) connect directly instead of through the session's default KERNEL-managed proxy.",
            )
            .optional(),
          kiosk_mode: z
            .boolean()
            .describe("(create) hide address bar/tabs in live view.")
            .optional(),
          viewport_width: z
            .number()
            .int()
            .min(1)
            .describe(
              `(create, update) window width in pixels; pair with viewport_height. linux: positive, at least 64 when headful; on create omit both for 1920x1080 at 25 hz (60 hz for gpu). macos width x height must be one of ${macOSViewportSizes.join(", ")}.`,
            )
            .optional(),
          viewport_height: z
            .number()
            .int()
            .min(1)
            .describe(
              "(create, update) window height in pixels; pair with viewport_width. linux: positive, at least 64 when headful. macos: see the supported pairs in viewport_width.",
            )
            .optional(),
          viewport_refresh_rate: z
            .number()
            .int()
            .min(1)
            .describe(
              "(create, update) display refresh rate in hz. macos accepts only 60. when omitted, macos and gpu browsers use 60; other browsers derive it from the dimensions.",
            )
            .optional(),
          viewport_force: z
            .boolean()
            .describe(
              "(update) force viewport changes even when live view or recording is active.",
            )
            .optional(),
          extensions: browserExtensionsSchema
            .describe(
              "(create) extensions to load, each selected by exactly one id or name. use this array for multiple extensions; cannot be combined with extension_id or extension_name.",
            )
            .optional(),
          extension_id: z
            .string()
            .describe(
              "deprecated: use extensions. (create) one extension id to load.",
            )
            .optional(),
          extension_name: z
            .string()
            .describe(
              "deprecated: use extensions. (create) one extension name to load.",
            )
            .optional(),
          local_forward: z
            .string()
            .describe(
              "(create) ssh local forwarding (localport:host:remoteport).",
            )
            .optional(),
          remote_forward: z
            .string()
            .describe(
              "(create) ssh remote forwarding (remoteport:host:localport). use to expose local dev server to browser.",
            )
            .optional(),
          status: z
            .enum(["active", "deleted", "all"])
            .describe(
              '(list) default "active" searches all active sessions. "deleted" and "all" limit query and tags matches to sessions created in the last 24 hours, including active sessions in "all".',
            )
            .optional(),
          include_deleted: z
            .boolean()
            .describe(
              "(get) include a soft-deleted session for audit. a deleted session must be addressed by id, not name.",
            )
            .optional(),
          include_cost: z
            .boolean()
            .describe(
              "(get) include provisional usage cost; default is off. true adds calculation work.",
            )
            .optional(),
          limit: paginationParams.limit.describe(
            "(list, get_telemetry) max results per page (1-100). get_telemetry defaults to 100; the list default is set by the api.",
          ),
          offset: paginationParams.offset.describe(
            "(list) deprecated: use page_token instead. skips this many results (default 0); ignored when page_token is set. (get_telemetry) opaque cursor: pass next_offset from the previous response and preserve categories, until, and order. do not derive it from event seq values.",
          ),
          page_token: z
            .string()
            .min(1)
            .describe("(list) next_page_token from the previous page.")
            .optional(),
          categories: z
            .array(z.enum(telemetryEventCategories))
            .min(1)
            .describe(
              `(get_telemetry) restrict results to these event categories. a filtered page can be empty while has_more is true. ${TELEMETRY_EVENT_CATALOG}`,
            )
            .optional(),
          event_types: z
            .array(z.string().min(1))
            .min(1)
            .describe(
              "(get_telemetry) restrict results to event types such as page_crashed, captcha_solve_started, or captcha_challenge_result. combines with categories, so an event must match both filters.",
            )
            .optional(),
          since: z
            .string()
            .describe(
              "(get_telemetry) start of the window: an rfc-3339 timestamp or a duration like '30m' meaning that long ago. defaults to session creation. ignored when offset is set; cannot be combined with order=desc.",
            )
            .optional(),
          until: z
            .string()
            .describe(
              "(get_telemetry) end of the window (exclusive): an rfc-3339 timestamp or a duration like '5m'. preserve it while paging.",
            )
            .optional(),
          order: z
            .enum(["asc", "desc"])
            .describe(
              "(get_telemetry) read direction. asc (default) reads oldest first from session start; desc reads newest first. prefer desc when diagnosing a recent failure in a long session — it reaches the end without paging. preserve it while paging.",
            )
            .optional(),
          compact: z
            .boolean()
            .describe(
              "(get_telemetry) defaults to true. compact items flatten the event envelope, add an iso time, and omit data fields named body, headers, post_data, or png plus any data field over 8 kib; omitted_fields lists removals. an eligible category-filtered compact response includes raw_replay_best_effort arguments targeting the same page start, but late events or retention may change results between calls. raw mode requires explicit categories and limit<=5, rejects screenshot pngs, and caps the serialized response at 1 mib.",
            )
            .optional(),
          telemetry: browserTelemetrySchema
            .nullable()
            .describe(
              "(create, update) full telemetry configuration. enabled=true starts the default operational categories; browser controls every category, including screenshot/platform and control cdp exclusions; export selects an existing otlp destination; storage.enabled=false requires export and is creation-only for a browser. null or {} means no telemetry on create and no change on update. cannot be combined with deprecated telemetry_* fields.",
            )
            .optional(),
          telemetry_enabled: z
            .boolean()
            .describe(
              "deprecated: use telemetry.enabled. (create, update) enable telemetry, or disable telemetry when false. telemetry is off unless requested. the default category set is the lightweight operational bundle (control, connection, system, captcha) and does not include console, network, or page — enable those explicitly when you intend to debug page behavior.",
            )
            .optional(),
          telemetry_console: z
            .boolean()
            .describe(
              "(create, update) enable or disable console telemetry (console output and uncaught exceptions). off by default; enable for debugging.",
            )
            .optional(),
          telemetry_network: z
            .boolean()
            .describe(
              `(create, update) enable or disable request/response capture. ${networkTelemetryDescription}`,
            )
            .optional(),
          telemetry_page: z
            .boolean()
            .describe(
              "(create, update) enable or disable page lifecycle telemetry (navigation, load, layout shifts, lcp). off by default; enable for debugging.",
            )
            .optional(),
          telemetry_interaction: z
            .boolean()
            .describe(
              "(create, update) enable or disable user interaction telemetry (clicks, keys, scrolls). off by default; enable for debugging.",
            )
            .optional(),
          live_view_scope: z
            .enum(["read", "control"])
            .describe(
              "(create_live_view) headful only. read (default) allows viewing; control also allows input. both urls are bearer credentials that cannot be revoked before expiry; share only privately with the intended user.",
            )
            .optional(),
          live_view_ttl_seconds: z
            .number()
            .int()
            .min(1)
            .max(31_536_000)
            .describe(
              "(create_live_view) seconds until the url expires. when omitted, a control url expires after 86400 seconds (24 hours), and a read url stays valid until the browser is deleted or, for a pooled browser, released.",
            )
            .optional(),
        },
        { error: unknownBrowserKeyMessage },
      ),
      annotations: {
        title: "manage KERNEL browser sessions",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const client = dependencies.createKernelClient(
        ctx.http.authInfo.token,
        projectForOperation(ctx.http.authInfo, params),
      );
      const hasProxyUpdate =
        params.proxy !== undefined ||
        params.proxy_id !== undefined ||
        params.disable_default_proxy !== undefined;

      try {
        if (params.vaults !== undefined && params.action !== "create") {
          return errorResponse(
            "vault bindings are creation-only; they cannot be added to an existing browser.",
          );
        }
        if (params.action !== "create" && params.fingerprint !== undefined) {
          return errorResponse(
            "fingerprint overrides are creation-only; use a new browser to change them.",
          );
        }
        if (params.action !== "create" && params.platform !== undefined) {
          return errorResponse(
            "error: platform is creation-only; use a new browser to change the host operating system.",
          );
        }
        if (params.action !== "create" && params.action !== "update") {
          if (params.start_url === "") {
            return errorResponse("error: an empty start_url is update-only.");
          }
          if (params.bandwidth !== undefined) {
            return errorResponse(
              "error: bandwidth applies only to create and update.",
            );
          }
          if (params.standby_idle_timeout_seconds !== undefined) {
            return errorResponse(
              "error: standby_idle_timeout_seconds applies only to create and update.",
            );
          }
        }
        if (params.action !== "get" && params.include_cost !== undefined) {
          return errorResponse("error: include_cost applies only to get.");
        }
        if (params.action !== "list" && params.page_token !== undefined) {
          return errorResponse("error: page_token is list-only.");
        }
        if (params.action !== "create" && params.invocation_id !== undefined) {
          return errorResponse("error: invocation_id is creation-only.");
        }
        if (
          params.action !== "create" &&
          (params.challenge_handling !== undefined ||
            params.captcha_solver !== undefined)
        ) {
          return errorResponse(
            "error: challenge_handling and captcha_solver are creation-only; use challenge_handling_enabled for update.",
          );
        }
        if (
          params.action !== "update" &&
          (params.challenge_handling_enabled !== undefined ||
            params.captcha_solver_enabled !== undefined)
        ) {
          return errorResponse(
            "error: challenge_handling_enabled and captcha_solver_enabled are update-only.",
          );
        }
        if (
          params.challenge_handling_enabled !== undefined &&
          params.captcha_solver_enabled !== undefined &&
          params.challenge_handling_enabled !== params.captcha_solver_enabled
        ) {
          return errorResponse(
            "error: captcha_solver_enabled cannot be combined with a different challenge_handling_enabled value.",
          );
        }
        const challengeError = challengeHandlingError(params);
        if (challengeError) return errorResponse(`error: ${challengeError}`);
        if (params.action !== "create" && params.start_replay !== undefined) {
          return errorResponse(
            "error: start_replay is creation-only; use manage_replays on an existing browser.",
          );
        }
        if (
          params.action !== "create_live_view" &&
          (params.live_view_scope !== undefined ||
            params.live_view_ttl_seconds !== undefined)
        ) {
          return errorResponse(
            "error: live_view_scope and live_view_ttl_seconds apply only to the create_live_view action.",
          );
        }
        if (
          params.action !== "create" &&
          (params.extensions !== undefined ||
            params.extension_id !== undefined ||
            params.extension_name !== undefined)
        ) {
          return errorResponse(
            "extensions are creation-only; use a new browser for a different stored extension set.",
          );
        }
        if (
          params.action !== "create" &&
          (params.network?.proxy_routes !== undefined ||
            params.network?.private_hosts !== undefined)
        ) {
          return errorResponse(
            "proxy routes and private hosts are creation-only; only network.allowed_hosts can change on an existing browser.",
          );
        }
        if (params.proxy !== undefined) {
          const error =
            proxyConfigError("proxy", params.proxy) ??
            deprecatedParamConflict(
              "proxy",
              params,
              BROWSER_PROXY_LEGACY_PARAMS,
            );
          if (error) return errorResponse(`error: ${error}`);
        }
        if (params.network !== undefined) {
          const error = proxyRoutesError(params.network.proxy_routes);
          if (error) return errorResponse(`error: ${error}`);
          const hasRevision =
            params.network.expected_allowlist_revision !== undefined;
          const hasMutation = params.network.mutation_id !== undefined;
          if (hasRevision !== hasMutation) {
            return errorResponse(
              "error: network.expected_allowlist_revision and network.mutation_id must be supplied together.",
            );
          }
          if (params.action !== "update" && (hasRevision || hasMutation)) {
            return errorResponse(
              "error: conditional allowlist fields are update-only.",
            );
          }
        }
        switch (params.action) {
          case "create": {
            const challengeHandling =
              params.challenge_handling ?? params.captcha_solver;
            if (
              params.fingerprint !== undefined &&
              ((challengeHandling?.enabled !== true && params.stealth !== true) ||
                params.headless === true ||
                params.gpu === true ||
                params.memory !== undefined)
            ) {
              return errorResponse(
                "error: fingerprint requires challenge_handling.enabled=true, headless=false and gpu=false (the defaults when omitted), and omitted memory so the default is used.",
              );
            }
            const createParams: Kernel.BrowserCreateParams = {};
            if (params.invocation_id !== undefined)
              createParams.invocation_id = params.invocation_id;
            if (params.vaults !== undefined)
              createParams.vaults = params.vaults;
            if (params.fingerprint !== undefined)
              createParams.fingerprint = params.fingerprint;
            if (params.platform !== undefined)
              createParams.platform = params.platform;
            if (params.headless !== undefined)
              createParams.headless = params.headless;
            if (params.gpu !== undefined) createParams.gpu = params.gpu;
            let videoMemoryWarning: string | undefined;
            if (params.video_memory !== undefined) {
              if (isLegacyVideoMemory(params.video_memory)) {
                const current = VIDEO_MEMORY_FROM_LEGACY[params.video_memory];
                createParams.video_memory = current;
                videoMemoryWarning = `video_memory "${params.video_memory}" is deprecated and was created as "${current}"; use "${current}" instead.`;
              } else {
                createParams.video_memory = params.video_memory;
              }
            }
            if (params.memory !== undefined)
              createParams.memory = params.memory;
            if (params.challenge_handling !== undefined)
              createParams.challenge_handling = params.challenge_handling;
            if (params.captcha_solver !== undefined)
              createParams.captcha_solver = params.captcha_solver;
            if (params.stealth !== undefined)
              createParams.stealth = params.stealth;
            if (params.region !== undefined)
              createParams.region = params.region;
            if (params.timeout_seconds !== undefined)
              createParams.timeout_seconds = params.timeout_seconds;
            if (params.standby_idle_timeout_seconds !== undefined)
              createParams.standby_idle_timeout_seconds =
                params.standby_idle_timeout_seconds;
            if (params.bandwidth !== undefined)
              createParams.bandwidth = params.bandwidth;
            if (params.start_replay !== undefined)
              createParams.start_replay = params.start_replay;
            if (params.kiosk_mode !== undefined)
              createParams.kiosk_mode = params.kiosk_mode;
            if (
              params.chrome_policy &&
              Object.keys(params.chrome_policy).length > 0
            ) {
              createParams.chrome_policy = params.chrome_policy;
            }
            if (params.proxy !== undefined) createParams.proxy = params.proxy;
            if (params.proxy_id) createParams.proxy_id = params.proxy_id;
            if (params.location !== undefined) {
              const { timezone, locale } = params.location;
              if (timezone === null || locale === null) {
                return errorResponse(
                  "error: null location fields are update-only; omit the field on create.",
                );
              }
              createParams.location = {
                ...(timezone !== undefined && { timezone }),
                ...(locale !== undefined && { locale }),
              };
            }
            if (params.network !== undefined) {
              const {
                allowed_hosts,
                expected_allowlist_revision: _expectedRevision,
                mutation_id: _mutationID,
                ...network
              } = params.network;
              if (allowed_hosts === null) {
                return errorResponse(
                  "error: a null network.allowed_hosts is update-only; omit it for unfiltered egress.",
                );
              }
              createParams.network =
                allowed_hosts === undefined
                  ? network
                  : { ...network, allowed_hosts };
            }
            if (params.name !== undefined) createParams.name = params.name;
            if (params.tags !== undefined) createParams.tags = params.tags;
            const browserConfig = buildBrowserCreateConfig(params);
            if (!browserConfig.ok) return errorResponse(browserConfig.error);
            const { viewport } = browserConfig.value;
            if (params.platform?.os === "macos" && viewport) {
              const size = `${viewport.width}x${viewport.height}`;
              if (!macOSViewportSizes.includes(size)) {
                return errorResponse(
                  `error: unsupported macos viewport ${size}. choose a size from viewport_width.`,
                );
              }
              if (
                viewport.refresh_rate !== undefined &&
                viewport.refresh_rate !== 60
              ) {
                return errorResponse(
                  "error: on macos, set viewport_refresh_rate to 60 or omit it.",
                );
              }
            }
            Object.assign(createParams, browserConfig.value);
            const telemetry = buildTelemetry(params);
            if (!telemetry.ok) return errorResponse(telemetry.error);
            if (telemetry.value !== undefined)
              createParams.telemetry = telemetry.value;

            const browser = await client.browsers.create(
              createParams,
              params.vaults?.length
                ? { maxRetries: 0, signal: ctx.mcpReq.signal }
                : undefined,
            );
            if (!browser)
              return errorResponse("failed to create browser session");

            const sshPortForwarding = buildSshPortForwardingInfo(
              params,
              browser.session_id,
            );
            return jsonResponse({
              browser,
              ...(videoMemoryWarning && { warning: videoMemoryWarning }),
              ...(params.bandwidth !== undefined && {
                note: browserBandwidthNote,
              }),
              next_actions: browserSessionNextActions(browser.session_id),
              ...(sshPortForwarding && {
                ssh_port_forwarding: sshPortForwarding,
              }),
            });
          }
          case "update": {
            if (!params.session_id)
              return errorResponse(
                "error: session_id is required for update action.",
              );
            if (
              params.memory !== undefined ||
              params.video_memory !== undefined ||
              params.region !== undefined
            ) {
              return errorResponse(
                "error: memory, video_memory, and region are creation-only.",
              );
            }
            const updateParams: BrowserUpdateParams = {};
            if (params.standby_idle_timeout_seconds !== undefined)
              updateParams.standby_idle_timeout_seconds =
                params.standby_idle_timeout_seconds;
            if (params.bandwidth !== undefined)
              updateParams.bandwidth = params.bandwidth;
            if (params.challenge_handling_enabled !== undefined) {
              updateParams.challenge_handling_enabled =
                params.challenge_handling_enabled;
            }
            if (params.captcha_solver_enabled !== undefined) {
              updateParams.captcha_solver_enabled =
                params.captcha_solver_enabled;
            }
            if (params.proxy !== undefined) updateParams.proxy = params.proxy;
            if (params.disable_default_proxy !== undefined) {
              updateParams.disable_default_proxy = params.disable_default_proxy;
            }
            if (params.proxy_id !== undefined) {
              updateParams.proxy_id = params.proxy_id;
            }
            if (
              params.network?.allowed_hosts !== undefined ||
              params.network?.expected_allowlist_revision !== undefined ||
              params.network?.mutation_id !== undefined
            ) {
              updateParams.network = {
                ...(params.network.allowed_hosts !== undefined && {
                  allowed_hosts: params.network.allowed_hosts,
                }),
                ...(params.network.expected_allowlist_revision !==
                  undefined && {
                  expected_allowlist_revision:
                    params.network.expected_allowlist_revision,
                }),
                ...(params.network.mutation_id !== undefined && {
                  mutation_id: params.network.mutation_id,
                }),
              };
            }
            if (params.location !== undefined)
              updateParams.location = params.location;
            if (params.name !== undefined) updateParams.name = params.name;
            if (params.tags !== undefined) updateParams.tags = params.tags;
            const browserConfig = buildBrowserUpdateConfig(params);
            if (!browserConfig.ok) return errorResponse(browserConfig.error);
            Object.assign(updateParams, browserConfig.value);
            const telemetry = buildTelemetry(params);
            if (!telemetry.ok) return errorResponse(telemetry.error);
            if (telemetry.value !== undefined)
              updateParams.telemetry = telemetry.value;

            if (Object.keys(updateParams).length === 0) {
              return errorResponse(
                "error: at least one update field is required.",
              );
            }

            const browser = await client.browsers.update(
              params.session_id,
              updateParams,
            );
            if (!browser)
              return errorResponse("failed to update browser session");
            const note = [
              params.bandwidth !== undefined && browserBandwidthNote,
              hasProxyUpdate &&
                "if the proxy change affected location, the new location was applied before the proxy binding was saved. traffic switches asynchronously.",
            ]
              .filter(Boolean)
              .join(" ");
            return jsonResponse({
              browser,
              ...(note && { note }),
              next_actions: browserSessionNextActions(browser.session_id),
            });
          }
          case "list": {
            const { data: page, response } = await client.browsers
              .list({
                ...(params.status && { status: params.status }),
                ...(params.region && { region: params.region }),
                ...(params.query && { query: params.query }),
                ...(params.tags !== undefined && { tags: params.tags }),
                ...(params.limit !== undefined && { limit: params.limit }),
                ...(params.offset !== undefined && { offset: params.offset }),
                ...(params.page_token !== undefined && {
                  page_token: params.page_token,
                }),
              })
              .withResponse();
            const nextOffset = response.headers.get("x-next-offset");
            const detailsNote =
              'use action "get" with session_id for full browser details.';
            return itemsJsonResponse(page.getPaginatedItems(), {
              has_more: page.has_more,
              ...(params.page_token === undefined && {
                next_offset:
                  nextOffset === null ? null : Number.parseInt(nextOffset, 10),
              }),
              next_page_token: page.next_page_token,
              mapItem: ({ cdp_ws_url: _cdpWsUrl, ...browser }) => browser,
              note:
                page.next_page_token && page.has_more !== false
                  ? `for the next page, call manage_browsers action "list" with page_token and the same filters and limit. ${detailsNote}`
                  : detailsNote,
            });
          }
          case "get": {
            if (!params.session_id)
              return errorResponse(
                "error: session_id is required for get action.",
              );
            const browser =
              params.include_cost === undefined &&
              params.include_deleted === undefined
                ? await client.browsers.retrieve(params.session_id)
                : await client.browsers.retrieve(params.session_id, {
                    ...(params.include_cost !== undefined && {
                      include_cost: params.include_cost,
                    }),
                    ...(params.include_deleted !== undefined && {
                      include_deleted: params.include_deleted,
                    }),
                  });
            if (!browser)
              return errorResponse(
                `browser session "${params.session_id}" not found`,
              );
            return jsonResponse(browserDetailWithNotes(browser));
          }
          case "get_telemetry": {
            if (!params.session_id)
              return errorResponse(
                "error: session_id is required for get_telemetry action.",
              );
            if (params.since !== undefined && params.order === "desc") {
              return errorResponse(
                "error: since cannot be combined with order=desc. use until to bound a newest-first read, or order=asc with since.",
              );
            }
            return await readBrowserTelemetry(client, {
              session_id: params.session_id,
              project: params.project,
              project_id: params.project_id,
              categories: params.categories,
              event_types: params.event_types,
              limit: params.limit,
              offset: params.offset,
              since: params.since,
              until: params.until,
              order: params.order,
              compact: params.compact,
            });
          }
          case "create_live_view": {
            if (!params.session_id) {
              return errorResponse(
                "error: session_id is required for create_live_view action.",
              );
            }
            // A control url cannot be revoked, so it expires by default.
            const defaultedTtl =
              params.live_view_scope === "control" &&
              params.live_view_ttl_seconds === undefined;
            const ttlSeconds = defaultedTtl
              ? controlLiveViewDefaultTtlSeconds
              : params.live_view_ttl_seconds;
            const liveView = await client.browsers.liveView.create(
              params.session_id,
              {
                ...(params.live_view_scope !== undefined && {
                  scope: params.live_view_scope,
                }),
                ...(ttlSeconds !== undefined && { ttl_seconds: ttlSeconds }),
              },
              // Each call mints a capability URL that cannot be revoked. Never
              // retry a request whose response may have been lost.
              { maxRetries: 0, signal: ctx.mcpReq.signal },
            );
            return jsonResponse({
              ...liveView,
              note:
                "this bearer url opens only the live view, not cdp, webdriver, or other browser endpoints. it cannot be revoked before expiry; share it only with the intended viewer." +
                (defaultedTtl
                  ? " control urls expire after 24 hours by default; pass live_view_ttl_seconds to choose another lifetime."
                  : ""),
            });
          }
          case "save_profile": {
            if (!params.session_id) {
              return errorResponse(
                "error: session_id is required for save_profile action.",
              );
            }
            if (
              params.profile_id !== undefined &&
              params.profile_name !== undefined
            ) {
              return errorResponse(
                "error: cannot specify both profile_name and profile_id for save_profile.",
              );
            }
            if (
              params.profile_id === undefined &&
              params.profile_name === undefined
            ) {
              return errorResponse(
                "error: profile_name or profile_id is required for save_profile.",
              );
            }
            if (params.save_profile_changes !== undefined) {
              return errorResponse(
                "error: save_profile_changes does not apply to save_profile; saving does not attach the destination profile or change the browser's session-end save setting.",
              );
            }

            // A save can outlast the SDK's one-minute default, and a retry would
            // start a second save and restart the browser again.
            const options = {
              maxRetries: 0,
              timeout: saveProfileTimeoutMs,
              signal: ctx.mcpReq.signal,
            };
            const profile =
              params.profile_id !== undefined
                ? await client.browsers.saveProfile(
                    params.session_id,
                    { id: params.profile_id },
                    options,
                  )
                : await client.browsers.saveProfile(
                    params.session_id,
                    { name: params.profile_name },
                    options,
                  );
            return jsonResponse({ ...profile, note: saveProfileNote });
          }
          case "delete": {
            if (!params.session_id)
              return errorResponse(
                "error: session_id is required for delete action.",
              );
            await client.browsers.deleteByID(params.session_id);
            return textResponse("browser session deleted successfully");
          }
        }
      } catch (error) {
        if (
          params.action === "list" &&
          error instanceof APIError &&
          error.status === 429
        ) {
          const retryAfter = error.headers?.get("retry-after");
          const wait =
            retryAfter && /^\d+$/.test(retryAfter)
              ? `wait ${retryAfter} seconds`
              : "wait";
          throwToolError(
            "manage_browsers",
            params.action,
            error,
            `${wait} before retrying manage_browsers action "list" with the same arguments.`,
          );
        }
        const note = [
          params.action === "save_profile"
            ? saveProfileErrorNote(error)
            : undefined,
          params.action === "create" || params.action === "update"
            ? profileLoadErrorNote(error)
            : undefined,
          browserUnsupportedFieldsNote(error),
          params.action === "update" && error instanceof APIError
            ? apiErrorCode(error) === "browser_location_unconfirmed"
              ? 'create a new browser with manage_browsers action "create".'
              : params.location !== undefined && !hasProxyUpdate
                ? 'if applying a saved override failed, retry manage_browsers action "update" with session_id and location.'
                : undefined
            : undefined,
          params.action === "update" &&
          params.bandwidth !== undefined &&
          error instanceof APIError &&
          error.status === 409
            ? "if the browser could not apply the bandwidth change right now, retry later."
            : undefined,
        ]
          .filter((value): value is string => value !== undefined)
          .join(" ");
        throwToolError(
          "manage_browsers",
          params.action,
          error,
          note || undefined,
        );
      }
    },
  );
}
