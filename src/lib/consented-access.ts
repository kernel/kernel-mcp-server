import { Server, type CallToolResult } from "@modelcontextprotocol/server";
import { APIError } from "@onkernel/sdk";
import { z } from "zod";
import type { KernelClient } from "@/lib/mcp/kernel-client";
import { apiErrorCode } from "@/lib/mcp/responses";
import { longOperationOptions } from "@/lib/mcp/request-options";
import { name, version } from "../../server.json";

const GRANT_PATH = "/consented_access/grants/current";
const INVOKE_TIMEOUT_SEC = 60;

const grantSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["active", "reauth_required", "revoked"]),
  site: z.string().min(1),
  browser_id: z.string().min(1),
  pack: z.string(),
  tools: z.array(
    z.object({
      name: z.string().min(1),
      label: z.string().min(1),
      effect: z.string().min(1),
    }),
  ),
});
export type ConsentedGrant = z.infer<typeof grantSchema>;

export type GrantLookup =
  | { status: "ok"; grant: ConsentedGrant }
  | { status: "rejected"; statusCode: 401 | 403 }
  | { status: "unavailable" };

// The grant behind an exchanged per-site token. The API answers 401 for a
// credential it no longer accepts and 403 or 404 for one that is not a grant.
// Grants are read on every request so a revoke takes effect at once.
export async function fetchConsentedGrant(
  client: KernelClient,
  signal?: AbortSignal,
): Promise<GrantLookup> {
  let body: unknown;
  try {
    body = await client.get<unknown>(GRANT_PATH, {
      signal,
      maxRetries: 0,
      timeout: 5_000,
    });
  } catch (error) {
    if (error instanceof APIError && error.status === 401)
      return { status: "rejected", statusCode: 401 };
    if (
      error instanceof APIError &&
      (error.status === 403 || error.status === 404)
    )
      return { status: "rejected", statusCode: 403 };
    console.warn(`consented grant lookup failed: ${String(error)}`);
    return { status: "unavailable" };
  }
  const grant = grantSchema.safeParse(body);
  if (!grant.success) {
    console.error("consented grant response is outside the API contract");
    return { status: "unavailable" };
  }
  return { status: "ok", grant: grant.data };
}

const STATUS_MESSAGES: Record<
  Exclude<ConsentedGrant["status"], "active">,
  string
> = {
  reauth_required:
    "the user's sign-in to this site expired; send them a new consent link",
  revoked: "the user revoked this access",
};

function toolError(error: string, message: string): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error, message }) }],
    isError: true,
  };
}

function apiToolError(error: unknown, note?: string): CallToolResult {
  if (!(error instanceof APIError)) throw error;
  const code =
    apiErrorCode(error) ??
    (error.status ? `kernel_api_${error.status}` : "kernel_api_unreachable");
  return toolError(code, note ? `${error.message} ${note}` : error.message);
}

// The page supplies the input schema; MCP requires an object schema.
function objectSchema(
  schema: unknown,
): { type: "object" } & Record<string, unknown> {
  return schema &&
    typeof schema === "object" &&
    (schema as { type?: unknown }).type === "object"
    ? (schema as { type: "object" } & Record<string, unknown>)
    : { type: "object" };
}

type LiveTools = Awaited<
  ReturnType<KernelClient["browsers"]["webmcp"]["listTools"]>
>["tools"];

// One live registration per tool name, the first the browser lists. The API
// already filters the list to the grant's tools.
function byName(tools: LiveTools): Map<string, LiveTools[number]> {
  const named = new Map<string, LiveTools[number]>();
  for (const entry of tools)
    if (!named.has(entry.tool.name)) named.set(entry.tool.name, entry);
  return named;
}

// An MCP server exposing exactly the tools the end user approved for this
// grant. Names, titles and effects come from the grant, which KERNEL writes;
// only the input schema comes from the page. Tools the page has not
// registered yet are still listed, so the consented set stays stable.
export function createConsentedSiteServer(
  grant: ConsentedGrant,
  client: KernelClient,
): Server {
  const server = new Server(
    { name: `${name}/sites/${grant.site}`, version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", async () => {
    let live = new Map<string, LiveTools[number]>();
    if (grant.status === "active") {
      try {
        live = byName(
          (await client.browsers.webmcp.listTools(grant.browser_id)).tools,
        );
      } catch (error) {
        console.warn(`consented tools unavailable: ${String(error)}`);
      }
    }
    return {
      tools: grant.tools.map((tool) => ({
        name: tool.name,
        title: tool.label,
        description: `${tool.label}. Effect: ${tool.effect}.`,
        inputSchema: objectSchema(live.get(tool.name)?.tool.inputSchema),
        annotations: {
          title: tool.label,
          readOnlyHint: tool.effect === "read_only",
        },
      })),
    };
  });

  server.setRequestHandler("tools/call", async (request) => {
    const toolName = request.params.name;
    if (!grant.tools.some((tool) => tool.name === toolName))
      return toolError("not_consented", `the user did not approve ${toolName}`);
    if (grant.status !== "active")
      return toolError(grant.status, STATUS_MESSAGES[grant.status]);

    let live: Map<string, LiveTools[number]>;
    try {
      live = byName(
        (await client.browsers.webmcp.listTools(grant.browser_id)).tools,
      );
    } catch (error) {
      return apiToolError(error);
    }
    const entry = live.get(toolName);
    if (!entry)
      return toolError(
        "tool_unavailable",
        `${toolName} is not available in the signed-in page right now`,
      );

    let result;
    try {
      result = await client.browsers.webmcp.invokeTool(
        grant.browser_id,
        {
          tool_ref: entry.tool_ref,
          input: request.params.arguments ?? {},
          timeout_sec: INVOKE_TIMEOUT_SEC,
        },
        longOperationOptions(INVOKE_TIMEOUT_SEC),
      );
    } catch (error) {
      return apiToolError(
        error,
        "the invocation may have started; do not retry automatically.",
      );
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      isError: result.status !== "completed",
    };
  });

  return server;
}
