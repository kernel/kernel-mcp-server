import { MCP_SESSION_HEADER } from "@posthog/mcp";
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
} from "@modelcontextprotocol/server";
import { verifyToken } from "@clerk/nextjs/server";
import { after, NextRequest } from "next/server";
import { isValidJwtFormat } from "@/lib/auth-utils";
import {
  authenticateNativeOAuth,
  isNativeOAuthCredential,
} from "@/lib/native-oauth";
import { oauthResourceMetadataUrl } from "@/lib/oauth-discovery";
import { bearerChallenge, mcpScopeChallenge } from "@/lib/scope-challenge";
import { returnScopeChallenges } from "@/lib/mcp/scope-challenge-results";
import {
  captureMcpConnectionScopeFailure,
  flushMcpAnalytics,
  instrumentMcpAnalytics,
  isMcpAnalyticsEnabled,
  type McpConnectionScopeFailureAnalytics,
} from "@/lib/mcp/analytics";
import {
  connectionAnalyticsFromContext,
  resolveMcpConnectionContext,
  type McpConnectionContextFailure,
  type McpCredentialType,
} from "@/lib/mcp/auth-context";
import { mcpAppsAuthSubject } from "@/lib/mcp-apps-marker";
import { requestUsesMcpApps } from "@/lib/mcp-apps-request";
import {
  createMcpTransportSession,
  verifyMcpTransportSession,
} from "@/lib/mcp-transport-session";
import { MCP_SERVER_INSTRUCTIONS } from "@/lib/mcp/instructions";
import {
  mcpToolsetEnabledByConfig,
  registerMcpCapabilities,
} from "@/lib/mcp/register";
import { resolveMcpEntitlements } from "@/lib/mcp/entitlements";
import { name, version } from "../../../server.json";

export async function OPTIONS(_req: NextRequest): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": `Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, ${MCP_SESSION_HEADER}`,
      "Access-Control-Expose-Headers": `${MCP_SESSION_HEADER}, WWW-Authenticate`,
    },
  });
}

const VAULT_TOOLS = new Set([
  "manage_vaults",
  "manage_vault_wallets",
  "manage_vault_cards",
  "manage_vault_payment_requests",
  "manage_vault_credentials",
  "manage_vault_items",
  "manage_vault_provider_configs",
]);

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

async function requestRequiresMcpEntitlements(
  req: Request,
  vaultsAvailable: boolean | undefined,
): Promise<boolean> {
  if (req.method !== "POST") return false;
  const payload = (await req
    .clone()
    .json()
    .catch(() => null)) as {
    method?: unknown;
    params?: { name?: unknown };
  } | null;
  if (payload?.method === "tools/list") return true;
  return (
    payload?.method === "tools/call" &&
    typeof payload.params?.name === "string" &&
    (payload.params.name === "web_search" ||
      (vaultsAvailable === undefined && VAULT_TOOLS.has(payload.params.name)))
  );
}

// Transport route credentials must arrive in the Authorization header. Query
// strings are recorded verbatim in platform request logs, so a credential sent
// as ?api_key= or ?token= lands in log drains in cleartext. Reject these
// requests before authentication so clients migrate to the header.
const CREDENTIAL_QUERY_PARAMS = new Set([
  "api_key",
  "apikey",
  "api-key",
  "token",
  "access_token",
]);

function credentialInQueryString(req: Request): string | null {
  for (const name of new URL(req.url).searchParams.keys()) {
    if (CREDENTIAL_QUERY_PARAMS.has(name.toLowerCase())) return name;
  }
  return null;
}

function credentialQueryErrorResponse(name: string): Response {
  return errorResponse(
    400,
    "credentials_in_query_string",
    `Found "${name}" in the URL query string. Query strings are recorded in request logs, so credentials must be sent in the Authorization header (Authorization: Bearer <token>) instead. The query parameter was rejected and never used.`,
  );
}

function errorResponse(
  status: number,
  error: string,
  description: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({ error, error_description: description }),
    { status, headers: { ...CORS_HEADERS, ...headers } },
  );
}

// Helper function to create authentication error response
function createAuthErrorResponse(
  req: Request,
  error: string = "invalid_token",
  description: string = "Missing or invalid access token",
): Response {
  return errorResponse(401, error, description, {
    "WWW-Authenticate": bearerChallenge({
      error,
      description,
      resourceMetadataUrl: oauthResourceMetadataUrl(req),
    }),
  });
}

export function connectionScopeFailureResponse(
  req: Request,
  failure: McpConnectionContextFailure,
): Response {
  if (failure.status === "invalid") {
    return errorResponse(
      500,
      "server_error",
      "Unable to resolve Kernel connection scope",
    );
  }
  if (failure.status === "rejected") {
    switch (failure.statusCode) {
      case 403:
        // Only a refusal that signing in again can fix carries a challenge;
        // any other would send the client through consent in a loop.
        return errorResponse(
          403,
          "insufficient_scope",
          failure.description,
          failure.challenge
            ? {
                "WWW-Authenticate": mcpScopeChallenge(
                  {
                    scope: failure.challenge.scope,
                    description: failure.description,
                  },
                  oauthResourceMetadataUrl(req),
                ),
              }
            : {},
        );
      case 404:
        return errorResponse(
          404,
          "project_not_found",
          "The Kernel project for this connection was not found or is inactive",
        );
      case 401:
        return createAuthErrorResponse(
          req,
          "invalid_token",
          failure.description ?? "The Kernel API rejected this credential",
        );
    }
  }
  return errorResponse(
    503,
    "temporarily_unavailable",
    "Unable to resolve Kernel connection scope",
    { "Retry-After": "1" },
  );
}

const handler = createMcpHandler(({ authInfo }) => {
  const server = new McpServer(
    { name, version },
    { instructions: MCP_SERVER_INSTRUCTIONS },
  );
  returnScopeChallenges(server);
  instrumentMcpAnalytics(server);
  registerMcpCapabilities(server, {
    mcpApps: authInfo?.extra?.mcpApps === true,
    vaults: authInfo?.extra?.vaults === true,
    search: authInfo?.extra?.search === true,
    permissions: authInfo?.extra?.permissions as string[] | undefined,
  });
  return server;
});

type AuthInfoExtra = {
  userId: string | null;
  clerkToken: string | null;
  // The actions a Kernel-issued credential names and, when its grant is
  // limited to some, the projects it may use.
  permissions?: string[];
  projects?: string[];
};

// A refused connection never reaches the instrumented server, so this
// capture is its only analytics record.
function refuseConnection(
  req: Request,
  stage: McpConnectionScopeFailureAnalytics["stage"],
  credentialType: McpCredentialType,
  failure: McpConnectionContextFailure,
): Response {
  if (failure.status === "invalid") {
    console.error(`Unable to resolve Kernel connection scope at ${stage}`);
  }
  const response = connectionScopeFailureResponse(req, failure);
  captureMcpConnectionScopeFailure({
    stage,
    outcome: failure.status,
    credentialType,
    upstreamStatusCode:
      stage === "scope" && "statusCode" in failure
        ? failure.statusCode
        : undefined,
    responseStatusCode: response.status,
  });
  return response;
}

async function handleMcpRequestWithIdentity({
  req,
  token,
  authSubject,
  scopes,
  authInfoExtra,
  credentialType,
  transportSessionId,
  connectionContextCacheIdentity,
  entitlementsCacheCredential = token,
  observeConnection,
}: {
  req: NextRequest;
  token: string;
  authSubject: string;
  scopes: string[];
  authInfoExtra: AuthInfoExtra;
  credentialType: McpCredentialType;
  transportSessionId: string | null;
  connectionContextCacheIdentity?: string;
  entitlementsCacheCredential?: string;
  observeConnection: boolean;
}) {
  const [mcpApps, connection] = await Promise.all([
    requestUsesMcpApps(req, {
      authSubject,
      transportSessionId,
      ttlSeconds: 24 * 60 * 60,
    }),
    resolveMcpConnectionContext({
      token,
      signal: req.signal,
      cacheIdentity: connectionContextCacheIdentity,
    }),
  ]);
  if (connection.status !== "ok")
    return refuseConnection(req, "scope", credentialType, connection);
  // Older APIs report only the organization feature, not credential access.
  const vaultsAvailable =
    connection.context.authContext.authorization.vaults_available;
  const entitlements = (await requestRequiresMcpEntitlements(
    req,
    vaultsAvailable,
  ))
    ? await resolveMcpEntitlements({
        token,
        signal: req.signal,
        cacheIdentity: [
          authSubject,
          connection.context.authContext.organization.id,
          transportSessionId ?? "stateless",
          entitlementsCacheCredential,
        ].join("\0"),
      })
    : { vaults: false, search: false };
  const vaults = vaultsAvailable ?? entitlements.vaults;
  const search = mcpToolsetEnabledByConfig("search") && entitlements.search;
  const connectionContext = connection.context;
  const connectionAnalytics =
    observeConnection && isMcpAnalyticsEnabled()
      ? connectionAnalyticsFromContext(connectionContext, credentialType)
      : null;
  return handler.fetch(req, {
    authInfo: {
      token,
      scopes,
      clientId: "mcp-server",
      extra: {
        ...authInfoExtra,
        mcpApps,
        vaults,
        search,
        connectionContext,
        connectionAnalytics,
      },
    },
  });
}

async function handleKernelCredentialRequest({
  req,
  token,
  transportSessionId,
  observeConnection,
}: {
  req: NextRequest;
  token: string;
  transportSessionId: string | null;
  observeConnection: boolean;
}): Promise<Response> {
  // Kernel-native credentials (API keys and workload-identity access tokens)
  // are authenticated by /auth/context rather than Clerk. Do not cache their
  // context: every request must revalidate revocation, expiry, and policy.
  return await handleMcpRequestWithIdentity({
    req,
    token,
    authSubject: mcpAppsAuthSubject({ token }),
    scopes: ["apikey"],
    authInfoExtra: { userId: null, clerkToken: null },
    credentialType: "api_key",
    transportSessionId,
    observeConnection,
  });
}

async function handleAuthenticatedRequest(
  req: NextRequest,
  transportSessionId: string | null = null,
  observeConnection = false,
): Promise<Response> {
  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ")
    ? authHeader.substring(7).trim()
    : null;
  if (!token) {
    return createAuthErrorResponse(
      req,
      "invalid_token",
      "Missing or invalid access token",
    );
  }

  if (isNativeOAuthCredential(token)) {
    const native = await authenticateNativeOAuth(token);
    if (native.status !== "ok")
      return refuseConnection(req, "authentication", "native_oauth", native);
    const { credential } = native;
    // Action scopes name a resource kind and a verb; identity scopes do not.
    // A token that names no action holds its whole grant, which it does not
    // list, so nothing is known about what it may do.
    const actions = credential.scopes.filter((scope) => scope.includes(":"));
    // The exchanged token rotates; identity is the verified subject, and the
    // request ends when the exchanged token does, streams included.
    return await handleMcpRequestWithIdentity({
      req: new NextRequest(req, {
        signal: AbortSignal.any([
          req.signal,
          AbortSignal.timeout(Math.max(1, credential.expiresAt - Date.now())),
        ]),
      }),
      token: credential.token,
      authSubject: mcpAppsAuthSubject({
        token: credential.token,
        userId: credential.subject,
      }),
      scopes: credential.scopes,
      authInfoExtra: {
        userId: credential.subject,
        clerkToken: null,
        permissions: actions.length > 0 ? actions : undefined,
        projects: credential.projects,
      },
      credentialType: "native_oauth",
      transportSessionId,
      entitlementsCacheCredential: credential.grantId,
      observeConnection,
    });
  }

  if (!isValidJwtFormat(token)) {
    return await handleKernelCredentialRequest({
      req,
      token,
      transportSessionId,
      observeConnection,
    });
  }

  let userId: string;
  try {
    const payload = await verifyToken(token, {
      secretKey: process.env.CLERK_SECRET_KEY,
    });
    if (!payload.sub) {
      return createAuthErrorResponse(
        req,
        "invalid_token",
        "Invalid token: No user ID found in token payload",
      );
    }
    userId = payload.sub;
  } catch {
    // Workload-identity federation can issue compact JWT access tokens. They
    // are not Clerk sessions, so let the Kernel API authenticate them. A
    // foreign or malformed JWT is still rejected by /auth/context.
    return await handleKernelCredentialRequest({
      req,
      token,
      transportSessionId,
      observeConnection,
    });
  }

  // Capability state is keyed only after Clerk verifies the JWT, and uses
  // the verified user plus this signed MCP transport session.
  const authSubject = mcpAppsAuthSubject({ token, userId });
  return await handleMcpRequestWithIdentity({
    req,
    token,
    authSubject,
    scopes: ["openid"],
    authInfoExtra: { userId, clerkToken: token },
    credentialType: "oauth",
    transportSessionId,
    connectionContextCacheIdentity: transportSessionId
      ? `${authSubject}\0${transportSessionId}`
      : undefined,
    observeConnection,
  });
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set(
    "Access-Control-Expose-Headers",
    `${MCP_SESSION_HEADER}, WWW-Authenticate`,
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(req: NextRequest): Promise<Response> {
  after(flushMcpAnalytics);
  const credentialParam = credentialInQueryString(req);
  if (credentialParam) return credentialQueryErrorResponse(credentialParam);
  return withCors(await handleAuthenticatedRequest(req));
}

export async function POST(req: NextRequest): Promise<Response> {
  after(flushMcpAnalytics);

  const credentialParam = credentialInQueryString(req);
  if (credentialParam) return credentialQueryErrorResponse(credentialParam);

  // Modern requests carry capabilities per call and must never acquire a session.
  if (!(await isLegacyRequest(req))) {
    return withCors(await handleAuthenticatedRequest(req));
  }

  const body = await req.text();
  type InitializeRequest = {
    method?: unknown;
    params?: {
      clientInfo?: { name?: string; version?: string };
      protocolVersion?: string;
    };
  };
  let parsed: InitializeRequest | null = null;
  try {
    const value = JSON.parse(body) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as InitializeRequest;
    }
  } catch {
    // Let the MCP transport return its normal parse error.
  }
  const isInitialize = parsed?.method === "initialize";
  const initializeParams = isInitialize ? parsed?.params : undefined;
  const isStreamableInitialize =
    new URL(req.url).pathname.endsWith("/mcp") && isInitialize;
  const session = isStreamableInitialize
    ? createMcpTransportSession({
        clientName: initializeParams?.clientInfo?.name,
        clientVersion: initializeParams?.clientInfo?.version,
        protocolVersion: initializeParams?.protocolVersion,
      })
    : verifyMcpTransportSession(req.headers.get(MCP_SESSION_HEADER));

  // Only the verified inner token reaches PostHog's instrumentation. Clients
  // receive and replay the signed outer token, which capability storage trusts.
  const requestHeaders = new Headers(req.headers);
  if (session) requestHeaders.set(MCP_SESSION_HEADER, session.analyticsToken);
  else requestHeaders.delete(MCP_SESSION_HEADER);
  const response = await handleAuthenticatedRequest(
    new NextRequest(req.url, {
      method: req.method,
      headers: requestHeaders,
      body,
      signal: req.signal,
    }),
    session?.id ?? null,
    isInitialize,
  );

  if (!session) return withCors(response);
  const headers = new Headers(response.headers);
  if (isStreamableInitialize || headers.has(MCP_SESSION_HEADER)) {
    headers.set(MCP_SESSION_HEADER, session.token);
  }
  return withCors(
    new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  );
}
