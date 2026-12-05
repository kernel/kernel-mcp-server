import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { errorResponse, ToolCallError } from "@/lib/mcp/responses";
import {
  mcpServerOrigin,
  OAUTH_RESOURCE_METADATA_PATH,
  oauthResourceMetadataUrl,
} from "@/lib/oauth-discovery";
import {
  mcpScopeChallenge,
  scopeChallengeOf,
  type ScopeChallenge,
} from "@/lib/scope-challenge";

const WWW_AUTHENTICATE_META = "mcp/www_authenticate";

function reconnectNote(challenge: ScopeChallenge): string {
  const what = challenge.missing?.length
    ? challenge.missing.join(", ")
    : "this permission";
  return `Signing in again can grant ${what}: ask the user to reconnect the KERNEL MCP server and allow it.`;
}

type ToolCallback = (...params: unknown[]) => unknown;

// A tool call the Kernel API refuses for a permission that signing in again
// can grant has already started, so this server cannot answer it with an
// HTTP 403 challenge: a client retrying the call could repeat work it already
// did. It fails as a tool error instead, carrying the challenge in
// _meta["mcp/www_authenticate"] for clients that step up from tool results.
export function returnScopeChallenges(server: McpServer) {
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: ToolCallback,
  ) => unknown;
  server.registerTool = ((
    name: string,
    config: unknown,
    callback: ToolCallback,
  ) =>
    registerTool(name, config, async (...params: unknown[]) => {
      try {
        return await callback(...params);
      } catch (error) {
        const challenge =
          error instanceof ToolCallError
            ? error.scopeChallenge
            : scopeChallengeOf(error);
        if (!challenge) throw error;
        // Name the metadata of the host the client connected to, as the
        // transport's own challenges do.
        const req = (params.at(-1) as ServerContext | undefined)?.http?.req;
        const resourceMetadataUrl = req
          ? oauthResourceMetadataUrl(req)
          : `${mcpServerOrigin()}${OAUTH_RESOURCE_METADATA_PATH}`;
        const message = error instanceof Error ? error.message : String(error);
        return {
          ...errorResponse(`${message} ${reconnectNote(challenge)}`),
          _meta: {
            [WWW_AUTHENTICATE_META]: [
              mcpScopeChallenge(challenge, resourceMetadataUrl),
            ],
          },
        };
      }
    })) as McpServer["registerTool"];
}
