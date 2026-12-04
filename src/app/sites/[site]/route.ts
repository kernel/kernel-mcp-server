import { createMcpHandler } from "@modelcontextprotocol/server";
import { NextRequest } from "next/server";
import {
  createConsentedSiteServer,
  fetchConsentedGrant,
  type ConsentedGrant,
} from "@/lib/consented-access";
import { defaultMcpDependencies } from "@/lib/mcp/dependencies";
import type { KernelClient } from "@/lib/mcp/kernel-client";
import { authenticateNativeOAuth } from "@/lib/native-oauth";
import {
  isConsentedSite,
  oauthResourceMetadataUrl,
  siteResourcePath,
} from "@/lib/oauth-discovery";

// The consented-access endpoint for one site, such as /sites/purelymail.com.
// It is its own OAuth protected resource: only a token issued for this site
// is accepted, and it serves only the tools the end user approved.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

type RouteContext = { params: Promise<{ site: string }> };
type ConsentedSession = { grant: ConsentedGrant; client: KernelClient };

const handler = createMcpHandler(({ authInfo }) => {
  const { grant, client } = authInfo?.extra?.consentedSite as ConsentedSession;
  return createConsentedSiteServer(grant, client);
});

function errorResponse(
  status: number,
  error: string,
  description: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers: { ...CORS_HEADERS, ...headers } },
  );
}

// The challenge MCP clients follow to this site's resource metadata, which
// starts OAuth 2.1 for this site's resource.
function challenge(req: Request, site: string, description: string) {
  return errorResponse(401, "invalid_token", description, {
    "WWW-Authenticate": `Bearer realm="OAuth", error="invalid_token", error_description="${description}", resource_metadata="${oauthResourceMetadataUrl(req, siteResourcePath(site))}"`,
  });
}

const unavailable = () =>
  errorResponse(
    503,
    "temporarily_unavailable",
    "Unable to authorize this consented-access request",
    { "Retry-After": "1" },
  );

async function handle(req: NextRequest, context: RouteContext) {
  const { site } = await context.params;
  if (!isConsentedSite(site))
    return errorResponse(404, "not_found", "Unknown consented-access site");

  const authorization = req.headers.get("Authorization");
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice(7).trim()
    : "";
  if (!token) return challenge(req, site, "Missing or invalid access token");

  const native = await authenticateNativeOAuth(token, siteResourcePath(site));
  if (native.status === "unavailable") return unavailable();
  if (native.status === "rejected")
    return native.statusCode === 401
      ? challenge(req, site, native.description)
      : errorResponse(403, "insufficient_scope", native.description, {
          "WWW-Authenticate": `Bearer realm="OAuth", error="insufficient_scope"`,
        });
  const { credential } = native;

  const client = defaultMcpDependencies.createKernelClient(credential.token);
  const lookup = await fetchConsentedGrant(client, req.signal);
  if (lookup.status === "unavailable") return unavailable();
  if (lookup.status === "rejected")
    return lookup.statusCode === 401
      ? challenge(req, site, "The Kernel API rejected this credential")
      : errorResponse(
          403,
          "not_a_grant",
          "This credential is not a consented-access grant",
        );
  if (lookup.grant.site !== site)
    return errorResponse(
      403,
      "site_mismatch",
      `This grant is for ${lookup.grant.site}, not ${site}`,
    );

  // The request ends when the exchanged token does, streams included.
  const response = await handler.fetch(
    new NextRequest(req, {
      signal: AbortSignal.any([
        req.signal,
        AbortSignal.timeout(Math.max(1, credential.expiresAt - Date.now())),
      ]),
    }),
    {
      authInfo: {
        token: credential.token,
        scopes: credential.scopes,
        clientId: "mcp-server",
        extra: { consentedSite: { grant: lookup.grant, client } },
      },
    },
  );
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS))
    headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const GET = handle;
export const POST = handle;

export const OPTIONS = async (): Promise<Response> =>
  new Response(null, { status: 204, headers: CORS_HEADERS });
