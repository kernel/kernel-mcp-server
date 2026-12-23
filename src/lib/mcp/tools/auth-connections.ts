import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  browserChallengeHandlingSchema,
  challengeHandlingError,
} from "@/lib/mcp/browser-config";
import { createKernelClient } from "@/lib/mcp/kernel-client";
import { authConnectionCreateStorageNote } from "@/lib/mcp/profile-storage";
import {
  AuthLoginStartError,
  SIGN_IN_WITH_VAULT,
  waitForAuthConnection,
} from "@/lib/mcp/tools/managed-auth-state";
import { newLoginFailureReader } from "@/lib/mcp/tools/managed-auth-start-failure";
import { managedAuthBrowserTelemetrySchema } from "@/lib/mcp/tools/managed-auth-telemetry";
import {
  errorResponse,
  itemsJsonResponse,
  jsonResponse,
  paginatedJsonResponse,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { paginationParams } from "@/lib/mcp/schemas";
import {
  DEPRECATED_TOOL_PARAMS,
  deprecatedParamConflict,
  objectRejectingRemovedParams,
} from "@/lib/mcp/deprecated-params";
import { proxyConfigError, proxyConfigSchema } from "@/lib/mcp/proxy-config";
import {
  projectForOperation,
  projectSelectionInputSchema,
} from "@/lib/mcp/project-selection";

const healthCheckResultNote =
  "status is the connection state after the check, not the check outcome. use result for the verdict: INCONCLUSIVE and transient FAILED checks retain the prior status, while terminal configuration failures set NEEDS_AUTH. evidence is the strongest visible session signal reported.";
const authAttemptFailureNote =
  "failed or expired attempts may include error_code and error_message. phase is where the attempt stopped, error_detail is the scrubbed blocker, and page_url omits query and fragment. for baa and zdr organizations, error_detail is omitted and page_url is host-only.";

// The additive wait action returns a sanitized snapshot (safeJsonResponse);
// every pre-existing action keeps its established raw response shape.
function safeJsonResponse(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value),
      },
    ],
    structuredContent: value as Record<string, unknown>,
  };
}

export function registerAuthConnectionTools(server: McpServer) {
  // manage_auth_connections -- Manage hosted login agent connections
  server.registerTool(
    "manage_auth_connections",
    {
      description:
        'manage reusable authenticated profiles for third-party websites. these are hosted login agent connections, the older flow. default to fill from vault (manage_vault_credentials, then manage_vault_items fill) and a saved profile. create a connection only if the user explicitly asks for one or the organization already uses them. on managed_auth_create_not_enabled, switch to fill from vault and don\'t retry. before a browser task that needs a user account, call "list" with the exact domain_filter and inspect every page. if one relevant connection is authenticated, create the browser with its profile_name. if multiple relevant accounts exist, ask the user which one to use. if authentication is needed and open_auth_login is available, prefer that secure app so credentials and mfa never enter chat: a direct user request to log in is already consent; if login is only discovered incidentally, ask first. for a new app login, choose a concise stable profile name derived from the service unless the user specified one. the programmatic actions remain available for every client: "create" or "update" a connection, "login" to start a hosted flow, "submit" fields or choices, "get" status, inspect the "timeline", "delete", or "wait" for completion. prefer interaction_id with canonical field_values or selected_choice_id when the connection returns fields or choices. when hitl is enabled and get returns flow_step=AWAITING_HUMAN_INTERVENTION, have the person complete the challenge in live_view_url, then submit the returned human_intervention choice. reauthentication never pauses for this step. after authentication, resume the original task with manage_browsers using the verified profile_name.',
      inputSchema: objectRejectingRemovedParams("manage_auth_connections")({
        ...projectSelectionInputSchema(),
        action: z
          .enum([
            "create",
            "list",
            "get",
            "update",
            "delete",
            "login",
            "submit",
            "timeline",
            "wait",
          ])
          .describe("operation to perform."),
        id: z
          .string()
          .describe(
            "auth connection id. required for get, update, delete, login, submit, and timeline.",
          )
          .optional(),
        domain: z
          .string()
          .describe("(create) target domain (e.g. 'netflix.com').")
          .optional(),
        profile_name: z
          .string()
          .describe(
            "(create) profile to manage auth for; creates it if missing. only one connection per profile and domain. (list) filter by profile_name.",
          )
          .optional(),
        allowed_domains: z
          .array(z.string())
          .describe(
            "(create, update) additional hostname roots valid for credential entry. exact hostnames and their subdomains are allowed; leading www. and *. are normalized away. an omitted or empty list leaves credential entry unrestricted.",
          )
          .optional(),
        credential_name: z
          .string()
          .describe(
            "(create, update) name of a pre-stored KERNEL credential to use for automatic login.",
          )
          .optional(),
        credential_provider: z
          .string()
          .describe(
            "(create, update) external credential provider name (e.g. '1password'). use with credential_path or credential_auto.",
          )
          .optional(),
        credential_path: z
          .string()
          .describe(
            "(create, update) provider-specific item path (e.g. `VaultName/ItemName`).",
          )
          .optional(),
        credential_auto: z
          .boolean()
          .describe(
            "(create, update) if true, the provider auto-looks up credentials by domain.",
          )
          .optional(),
        login_url: z
          .string()
          .describe(
            "(create, update) optional explicit login page url to skip discovery. on update, use an empty string to clear it.",
          )
          .optional(),
        health_check_interval: z
          .number()
          .int()
          .min(300)
          .max(86400)
          .describe(
            "(create, update) seconds between automatic health checks. plan-dependent minimum, max 86400.",
          )
          .optional(),
        health_checks: z
          .boolean()
          .describe(
            "(create, update) enable scheduled authentication health checks. defaults to true on create.",
          )
          .optional(),
        hitl: z
          .boolean()
          .describe(
            "(create, update) when a login is blocked by a captcha the browser cannot complete, pause for a person instead of failing. the flow moves to AWAITING_HUMAN_INTERVENTION; have the person complete the challenge in live_view_url, then submit the returned human_intervention choice. reauthentication never pauses. defaults to false on create.",
          )
          .optional(),
        auto_reauth: z
          .boolean()
          .describe(
            "(create, update) permit automatic re-authentication after a scheduled health check detects an expired session. defaults to true on create and has no effect when health_checks is false.",
          )
          .optional(),
        save_credentials: z
          .boolean()
          .describe(
            "(create, update) save credentials after each successful login. defaults to true on create.",
          )
          .optional(),
        record_session: z
          .boolean()
          .describe(
            "(create, update) set the connection default for recording replay video of future login, reauth, and health-check browser sessions. (login) override that default for this login only. omitted preserves the api default or inherited value.",
          )
          .optional(),
        skill_mode: z
          .enum(["enabled", "disabled"])
          .describe(
            "(login) enable or disable reading and writing learned domain login skills for this accepted login. defaults to enabled; automatic reauth inherits the selected mode until a later accepted login enables it or omits this field.",
          )
          .optional(),
        browser: z
          .object({
            location: z
              .object({
                locale: z
                  .string()
                  .min(1)
                  .nullable()
                  .describe(
                    "canonical bcp 47 locale for login, reauthentication, and health-check browsers. omit on create to use the region default, omit on update to preserve it, or use null on update to clear it.",
                  )
                  .optional(),
              })
              .strict()
              .describe(
                "(create, update only) browser locale for future connection sessions. not supported as a per-login override.",
              )
              .optional(),
            challenge_handling: browserChallengeHandlingSchema
              .describe(
                "(create, update, login) automatic handling of challenges such as captchas for authorized logins. supplying it alone suppresses the legacy site-compatibility default. enabling it leaves direct egress unchanged; turning it off switches KERNEL's default compatibility proxy to direct egress. omit on update to keep or on login to inherit.",
              )
              .optional(),
            captcha_solver: browserChallengeHandlingSchema
              .describe(
                "deprecated: use browser.challenge_handling instead. both fields may be supplied only with the same value.",
              )
              .optional(),
            proxy: proxyConfigSchema()
              .describe(
                "egress with exactly one of mode, id, or name. omit on create to derive egress from the compatibility settings, on update to keep, or on login to inherit the connection default.",
              )
              .optional(),
            region: z
              .enum(["us-east", "us-west", "eu-west", "ap-southeast"])
              .describe(
                "region for connection browser sessions. defaults to us-east on create; omitted on update or login preserves or inherits the connection setting.",
              )
              .optional(),
            stealth: z
              .boolean()
              .describe(
                "deprecated: use browser.challenge_handling and browser.proxy instead. true enables challenge handling with KERNEL's default compatibility proxy on create unless proxy is set. defaults to true on create when neither this flag nor challenge_handling (or its alias) is set. setting true does not change an existing proxy; use browser.proxy.mode=auto for default proxy selection. cannot combine with challenge_handling.enabled=false.",
              )
              .optional(),
            telemetry: managedAuthBrowserTelemetrySchema
              .describe(
                "use { enabled: true } for the default operational categories (control, connection, system, captcha); browser category settings can opt into console, network, page, interaction, screenshot, or platform capture, tune control cdp exclusions, and configure otlp export or storage. omitted preserves the api default or inherited value.",
              )
              .optional(),
          })
          .describe(
            "connection browser settings. create/update set defaults; login may override challenge_handling, proxy, region, telemetry, and the legacy compatibility flag, but not location.",
          )
          .optional(),
        browser_telemetry: managedAuthBrowserTelemetrySchema
          .describe(
            "deprecated: use `browser.telemetry` instead. (create, update) set the connection default for browser telemetry. (login) override it for this login only. use { enabled: true } for the default operational categories (control, connection, system, captcha); browser category settings can opt into console, network, page, interaction, screenshot, or platform capture, tune control cdp exclusions, and configure otlp export or storage. omitted preserves the api default or inherited value.",
          )
          .optional(),
        browser_region: z
          .enum(["us-east", "us-west", "eu-west", "ap-southeast"])
          .describe(
            "deprecated: use `browser.region` instead. (create, update) set the region for future connection browser sessions. (login) override the region for this login only. defaults to us-east on create; omitted on update or login preserves or inherits the connection setting.",
          )
          .optional(),
        browser_stealth: z
          .boolean()
          .describe(
            "deprecated: use the site-compatibility setting in `browser` instead. (create, update, login) whether connection browser sessions use site-compatibility settings. defaults to true on create; omitted on update or login preserves or inherits the connection setting.",
          )
          .optional(),
        proxy_mode: z
          .enum(["direct", "default"])
          .describe(
            "deprecated: use `browser.proxy.mode` instead. (create, update, login) direct disables proxy egress; default is the legacy alias of auto.",
          )
          .optional(),
        domain_filter: z
          .string()
          .describe("(list) filter by domain.")
          .optional(),
        query: z
          .string()
          .describe("(list) search by connection id, domain, or profile name.")
          .optional(),
        ...paginationParams,
        interaction_id: z
          .string()
          .min(1)
          .describe(
            "(submit) opaque interaction id returned with canonical fields and choices. required with field_values or selected_choice_id.",
          )
          .optional(),
        field_values: z
          .record(z.string(), z.string())
          .describe(
            "(submit) canonical map of field id to value. use with interaction_id when `get` returns fields.",
          )
          .optional(),
        selected_choice_id: z
          .string()
          .min(1)
          .describe(
            "(submit) canonical choice id. use with interaction_id when `get` returns choices. submit a human_intervention choice only after the person finishes the challenge in live_view_url.",
          )
          .optional(),
        fields: z
          .record(z.string(), z.string())
          .describe(
            "(submit, legacy) map of discovered field name to value. prefer interaction_id and field_values when canonical fields are present.",
          )
          .optional(),
        mfa_option_id: z
          .string()
          .describe(
            "(submit) id of the mfa option to use, from mfa_options on the connection.",
          )
          .optional(),
        sign_in_option_id: z
          .string()
          .min(1)
          .describe(
            "(submit, legacy) sign-in option id from sign_in_options. prefer selected_choice_id when canonical choices are present.",
          )
          .optional(),
        sso_button_selector: z
          .string()
          .describe(
            "(submit, legacy) xpath of an oda sso button. cannot be combined with sso_provider.",
          )
          .optional(),
        sso_provider: z
          .string()
          .describe(
            "(submit, legacy) provider from pending_sso_buttons for a cua sso choice. cannot be combined with sso_button_selector.",
          )
          .optional(),
        timeline_type: z
          .enum(["login", "reauth", "health_check"])
          .describe("(timeline) filter events by type.")
          .optional(),
        wait_seconds: z
          .number()
          .int()
          .min(1)
          .max(30)
          .describe("(wait) long-poll duration. defaults to 25 seconds.")
          .optional(),
        required_flow_type: z
          .enum(["LOGIN", "REAUTH"])
          .describe("(wait) require this newly completed flow type.")
          .optional(),
        flow_checkpoint: z
          .string()
          .min(1)
          .describe(
            "(wait) signed flow checkpoint supplied by open_auth_login or begin_auth_login; forward it unchanged.",
          )
          .optional(),
      }),
      annotations: {
        title: "manage hosted login agent connections",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const project = projectForOperation(ctx.http.authInfo, params);
      const client = createKernelClient(ctx.http.authInfo.token, project);

      const buildProxy = () =>
        params.proxy_mode ? { mode: params.proxy_mode } : undefined;
      const buildBrowser = () => {
        if (params.browser !== undefined) {
          return Object.keys(params.browser).length > 0
            ? params.browser
            : undefined;
        }
        const proxy = buildProxy();
        return params.browser_region !== undefined ||
          params.browser_stealth !== undefined ||
          params.browser_telemetry !== undefined ||
          proxy
          ? {
              ...(params.browser_region !== undefined && {
                region: params.browser_region,
              }),
              ...(params.browser_stealth !== undefined && {
                stealth: params.browser_stealth,
              }),
              ...(params.browser_telemetry !== undefined && {
                telemetry: params.browser_telemetry,
              }),
              ...(proxy && { proxy }),
            }
          : undefined;
      };
      const buildCredential = () => {
        const hasName = !!params.credential_name;
        const hasProvider = !!params.credential_provider;
        const hasPath = !!params.credential_path;
        const autoTrue = params.credential_auto === true;
        if (hasName && (hasProvider || hasPath || autoTrue)) {
          return {
            error:
              "credential_name cannot be combined with credential_provider, credential_path, or credential_auto. use one of: { credential_name } for KERNEL credentials, { credential_provider, credential_path } for an external provider item, or { credential_provider, credential_auto: true } for provider domain lookup.",
          };
        }
        if ((hasPath || autoTrue) && !hasProvider) {
          return {
            error:
              "credential_path and credential_auto require credential_provider.",
          };
        }
        if (hasPath && autoTrue) {
          return {
            error:
              "credential_path and credential_auto: true are alternatives — provide exactly one.",
          };
        }
        if (hasProvider && !hasPath && !autoTrue) {
          return {
            error:
              "credential_provider requires either credential_path or credential_auto: true.",
          };
        }
        return {
          credential:
            hasName || hasProvider
              ? {
                  ...(hasName && { name: params.credential_name }),
                  ...(hasProvider && { provider: params.credential_provider }),
                  ...(hasPath && { path: params.credential_path }),
                  ...(autoTrue && { auto: true }),
                }
              : undefined,
        };
      };

      try {
        if (params.browser !== undefined) {
          const error =
            deprecatedParamConflict(
              "browser",
              params,
              DEPRECATED_TOOL_PARAMS.manage_auth_connections,
            ) ??
            (params.browser.proxy &&
              proxyConfigError("browser.proxy", params.browser.proxy));
          if (error) return errorResponse(`error: ${error}`);
          if (
            params.browser.challenge_handling !== undefined &&
            params.action !== "create" &&
            params.action !== "update" &&
            params.action !== "login"
          ) {
            return errorResponse(
              "error: browser.challenge_handling applies only to create, update, and login.",
            );
          }
          const challengeError = challengeHandlingError(
            params.browser,
            "browser.",
          );
          if (challengeError) return errorResponse(`error: ${challengeError}`);
        }
        if (params.skill_mode !== undefined && params.action !== "login") {
          return errorResponse("error: skill_mode is login-only.");
        }
        if (params.browser?.location !== undefined) {
          if (params.action === "login") {
            return errorResponse(
              "error: browser.location is not supported for login; set it on the connection with create or update.",
            );
          }
          if (
            params.action === "create" &&
            params.browser.location.locale === null
          ) {
            return errorResponse(
              "error: browser.location.locale=null is update-only; omit it on create to use the region default.",
            );
          }
        }

        switch (params.action) {
          case "create": {
            if (!params.domain || !params.profile_name) {
              return errorResponse(
                "error: domain and profile_name are required for create.",
              );
            }
            const { credential, error } = buildCredential();
            if (error) return errorResponse(`error: ${error}`);
            const browser = buildBrowser();
            const connection = await client.auth.connections.create({
              domain: params.domain,
              profile_name: params.profile_name,
              ...(params.allowed_domains !== undefined && {
                allowed_domains: params.allowed_domains,
              }),
              ...(credential && { credential }),
              ...(params.login_url && { login_url: params.login_url }),
              ...(params.health_check_interval !== undefined && {
                health_check_interval: params.health_check_interval,
              }),
              ...(params.health_checks !== undefined && {
                health_checks: params.health_checks,
              }),
              ...(params.hitl !== undefined && { hitl: params.hitl }),
              ...(params.auto_reauth !== undefined && {
                auto_reauth: params.auto_reauth,
              }),
              ...(params.save_credentials !== undefined && {
                save_credentials: params.save_credentials,
              }),
              ...(params.record_session !== undefined && {
                record_session: params.record_session,
              }),
              ...(browser && { browser }),
            });
            if (!connection)
              return errorResponse("failed to create auth connection");
            return jsonResponse(connection);
          }
          case "list": {
            const page = await client.auth.connections.list({
              ...(params.profile_name && { profile_name: params.profile_name }),
              ...(params.domain_filter && { domain: params.domain_filter }),
              ...(params.query && { query: params.query }),
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
            });
            return paginatedJsonResponse(page);
          }
          case "get": {
            if (!params.id)
              return errorResponse("error: id is required for get.");
            const connection = await client.auth.connections.retrieve(
              params.id,
            );
            const note = [
              connection.last_health_check &&
                `in last_health_check, ${healthCheckResultNote}`,
              (connection.flow_status === "FAILED" ||
                connection.flow_status === "EXPIRED") && authAttemptFailureNote,
            ]
              .filter(Boolean)
              .join(" ");
            return jsonResponse(note ? { ...connection, note } : connection);
          }
          case "update": {
            if (!params.id)
              return errorResponse("error: id is required for update.");
            const { credential, error } = buildCredential();
            if (error) return errorResponse(`error: ${error}`);
            const browser = buildBrowser();
            const hasUpdate =
              params.allowed_domains !== undefined ||
              credential !== undefined ||
              params.login_url !== undefined ||
              params.health_check_interval !== undefined ||
              params.health_checks !== undefined ||
              params.hitl !== undefined ||
              params.auto_reauth !== undefined ||
              params.save_credentials !== undefined ||
              params.record_session !== undefined ||
              browser !== undefined;
            if (!hasUpdate) {
              return errorResponse(
                "error: update requires at least one connection setting.",
              );
            }
            const connection = await client.auth.connections.update(params.id, {
              ...(params.allowed_domains !== undefined && {
                allowed_domains: params.allowed_domains,
              }),
              ...(credential && { credential }),
              ...(params.login_url !== undefined && {
                login_url: params.login_url,
              }),
              ...(params.health_check_interval !== undefined && {
                health_check_interval: params.health_check_interval,
              }),
              ...(params.health_checks !== undefined && {
                health_checks: params.health_checks,
              }),
              ...(params.hitl !== undefined && { hitl: params.hitl }),
              ...(params.auto_reauth !== undefined && {
                auto_reauth: params.auto_reauth,
              }),
              ...(params.save_credentials !== undefined && {
                save_credentials: params.save_credentials,
              }),
              ...(params.record_session !== undefined && {
                record_session: params.record_session,
              }),
              ...(browser && { browser }),
            });
            return jsonResponse(connection);
          }
          case "delete": {
            if (!params.id)
              return errorResponse("error: id is required for delete.");
            await client.auth.connections.delete(params.id);
            return textResponse("auth connection deleted successfully");
          }
          case "login": {
            if (!params.id)
              return errorResponse("error: id is required for login.");
            const browser = buildBrowser();
            const hasOverrides =
              browser !== undefined ||
              params.record_session !== undefined ||
              params.skill_mode !== undefined;
            const response = await client.auth.connections.login(
              params.id,
              hasOverrides
                ? {
                    ...(browser && { browser }),
                    ...(params.record_session !== undefined && {
                      record_session: params.record_session,
                    }),
                    ...(params.skill_mode !== undefined && {
                      skill_mode: params.skill_mode,
                    }),
                  }
                : undefined,
            );
            return jsonResponse(response);
          }
          case "submit": {
            if (!params.id)
              return errorResponse("error: id is required for submit.");
            const hasCanonicalFields =
              !!params.field_values &&
              Object.keys(params.field_values).length > 0;
            const hasLegacyFields =
              !!params.fields && Object.keys(params.fields).length > 0;
            const hasCanonicalSubmission =
              hasCanonicalFields || !!params.selected_choice_id;
            const hasLegacySubmission =
              hasLegacyFields ||
              !!params.mfa_option_id ||
              !!params.sign_in_option_id ||
              !!params.sso_button_selector ||
              !!params.sso_provider;
            if (!hasCanonicalSubmission && !hasLegacySubmission) {
              return errorResponse(
                "error: submit requires at least one of field_values, selected_choice_id, fields, mfa_option_id, sign_in_option_id, sso_button_selector, or sso_provider.",
              );
            }
            if (params.interaction_id && !hasCanonicalSubmission) {
              return errorResponse(
                "error: interaction_id requires field_values or selected_choice_id.",
              );
            }
            if (hasCanonicalSubmission && hasLegacySubmission) {
              return errorResponse(
                "error: field_values and selected_choice_id cannot be combined with legacy input fields.",
              );
            }
            if (hasCanonicalSubmission && !params.interaction_id) {
              return errorResponse(
                "error: interaction_id is required with field_values or selected_choice_id.",
              );
            }
            if (
              params.sso_button_selector &&
              (params.sso_provider ||
                params.mfa_option_id ||
                params.sign_in_option_id)
            ) {
              return errorResponse(
                "error: sso_button_selector cannot be combined with other input types.",
              );
            }
            if (
              params.sso_provider &&
              (params.mfa_option_id || params.sign_in_option_id)
            ) {
              return errorResponse(
                "error: sso_provider cannot be combined with mfa_option_id or sign_in_option_id.",
              );
            }
            if (
              params.sign_in_option_id &&
              (hasLegacyFields || params.mfa_option_id)
            ) {
              return errorResponse(
                "error: sign_in_option_id cannot be combined with fields or mfa_option_id.",
              );
            }
            const response = await client.auth.connections.submit(params.id, {
              ...(params.interaction_id && {
                interaction_id: params.interaction_id,
              }),
              ...(hasCanonicalFields && { field_values: params.field_values }),
              ...(params.selected_choice_id && {
                selected_choice_id: params.selected_choice_id,
              }),
              ...(hasLegacyFields && { fields: params.fields }),
              ...(params.mfa_option_id && {
                mfa_option_id: params.mfa_option_id,
              }),
              ...(params.sign_in_option_id && {
                sign_in_option_id: params.sign_in_option_id,
              }),
              ...(params.sso_button_selector && {
                sso_button_selector: params.sso_button_selector,
              }),
              ...(params.sso_provider && {
                sso_provider: params.sso_provider,
              }),
            });
            return jsonResponse(response);
          }
          case "timeline": {
            if (!params.id)
              return errorResponse("error: id is required for timeline.");
            const page = await client.auth.connections.timeline(params.id, {
              ...(params.timeline_type && { type: params.timeline_type }),
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
            });
            const items = page.getPaginatedItems();
            const note = [
              items.some((event) => event.type === "health_check") &&
                `for health_check events, ${healthCheckResultNote}`,
              items.some(
                (event) =>
                  event.type !== "health_check" &&
                  (event.status === "FAILED" || event.status === "EXPIRED"),
              ) && authAttemptFailureNote,
            ]
              .filter(Boolean)
              .join(" ");
            return itemsJsonResponse(items, {
              has_more: page.has_more,
              next_offset: page.next_offset,
              note,
            });
          }
          case "wait": {
            if (!params.id && (!params.domain_filter || !params.profile_name)) {
              return errorResponse(
                "error: wait requires id, or both domain_filter and profile_name.",
              );
            }
            if (params.flow_checkpoint && !params.id) {
              return errorResponse(
                "error: a flow_checkpoint wait requires its connection id.",
              );
            }
            const result = await waitForAuthConnection(
              client,
              {
                ...(params.id && { connectionId: params.id }),
                ...(params.domain_filter && { domain: params.domain_filter }),
                ...(params.profile_name && {
                  profileName: params.profile_name,
                }),
                ...(params.required_flow_type && {
                  requiredFlowType: params.required_flow_type,
                }),
                ...(params.flow_checkpoint && {
                  flowCheckpoint: params.flow_checkpoint,
                }),
              },
              {
                timeoutMs: (params.wait_seconds ?? 25) * 1_000,
                signal: ctx.mcpReq.signal,
                ...(!params.id && {
                  startFailure: newLoginFailureReader({
                    authInfo: ctx.http.authInfo,
                    project,
                    domain: params.domain_filter!,
                    profileName: params.profile_name!,
                  }),
                }),
              },
            );
            return safeJsonResponse({
              ...result,
              instruction: result.start_failure
                ? result.start_failure.code
                  ? `the login can't start, for the reason in start_failure. stop waiting, tell the user, and don't retry. ${SIGN_IN_WITH_VAULT}`
                  : `the login didn't start, for the reason in start_failure. stop waiting and tell the user. if they want to try again, resolve the reason first, then call open_auth_login. otherwise, ${SIGN_IN_WITH_VAULT}`
                : result.state === "authenticated"
                  ? "authentication is verified. continue the pending task now, using this profile_name when creating the browser."
                  : result.state === "failed"
                    ? "authentication did not complete. explain the safe error and ask whether to retry the login flow."
                    : result.connection?.flow_step ===
                        "AWAITING_HUMAN_INTERVENTION"
                      ? "authentication needs a person to complete a challenge. call manage_auth_connections with action=get and this connection id to read live_view_url, interaction_id, and choices. have the person finish the challenge in the live view, then submit the human_intervention choice with interaction_id and selected_choice_id. do not keep waiting before that submission."
                      : "authentication is still pending. immediately call manage_auth_connections with action=wait and the same selector again. do not ask the user to report completion.",
            });
          }
        }
      } catch (error) {
        if (error instanceof AuthLoginStartError) {
          return errorResponse(error.safeMessage);
        }
        throwToolError(
          "manage_auth_connections",
          params.action,
          error,
          params.action === "create"
            ? authConnectionCreateStorageNote(error)
            : undefined,
        );
      }
    },
  );
}
