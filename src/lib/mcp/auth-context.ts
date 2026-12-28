import { APIConnectionError, APIUserAbortError } from "@onkernel/sdk";
import type { AuthContext as SdkAuthContext } from "@onkernel/sdk/resources/auth/context";
import { createHash } from "crypto";
import { z } from "zod";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import { scopeChallengeOf, type ScopeChallenge } from "@/lib/scope-challenge";

const policyConditionSchema = z.object({
  key: z.literal("source_ip"),
  operator: z.literal("in"),
  values: z.array(z.string()),
});

const effectivePolicySchema = z.object({
  statements: z.array(
    z.object({
      action: z.string(),
      resource: z.string(),
      condition: policyConditionSchema.optional(),
    }),
  ),
});

const authContextSchema = z.object({
  authentication: z.object({
    method: z.enum(["api_key", "jwt"]),
    source: z.enum(["api_key", "oauth", "dashboard", "vercel"]),
    credential_id: z.string().nullable(),
  }),
  principal: z.object({
    type: z.enum(["api_key", "user", "service_account"]),
    id: z.string().min(1),
  }),
  organization: z.object({
    id: z.string().min(1),
  }),
  authorization: z.object({
    credential_scope: z.object({ project_id: z.string().nullable() }),
    effective_scope: z.object({ project_id: z.string().nullable() }),
    effective_policy: effectivePolicySchema.optional(),
    vaults_available: z.boolean().optional(),
    search_available: z.boolean().optional(),
  }),
  workload_identity: z
    .object({
      issuer_id: z.string().min(1),
      federation_rule_id: z.string().min(1),
      external_subject_digest: z.string().min(1),
    })
    .optional(),
}) satisfies z.ZodType<SdkAuthContext>;

type AuthContext = z.infer<typeof authContextSchema>;

export type ConnectionScope =
  | {
      kind: "organization";
      organizationId: string;
      projectId: null;
      source: "credential";
    }
  | {
      kind: "project";
      organizationId: string;
      projectId: string;
      source: "credential" | "server_pin";
    };

export type McpConnectionContext = {
  authContext: AuthContext;
  scope: ConnectionScope;
};

// Which credential path authenticated the connection. "oauth" is a Clerk-issued
// token; "native_oauth" one issued by the Kernel authorization server.
export type McpCredentialType = "api_key" | "oauth" | "native_oauth";

export type McpConnectionAnalyticsContext = {
  authMethod: McpCredentialType;
  credentialScope: "organization" | "project";
  connectionScope: "organization" | "project";
  scopeSource: "credential" | "server_pin";
  organizationId: string;
  userId: string | null;
};

type AuthContextDependencies = Pick<McpDependencies, "createKernelClient">;

type ResolveAuthContextOptions = {
  token: string;
  signal?: AbortSignal;
  dependencies?: AuthContextDependencies;
  cacheIdentity?: string;
};

export type McpConnectionContextFailure =
  | { status: "rejected"; statusCode: 401 | 404; description?: string }
  | {
      status: "rejected";
      statusCode: 403;
      description: string;
      // Set when signing in again can grant what was refused.
      challenge: Pick<ScopeChallenge, "scope"> | null;
    }
  | { status: "unavailable"; statusCode?: number }
  | { status: "invalid" };

export type McpConnectionContextResult =
  | { status: "ok"; context: McpConnectionContext }
  | McpConnectionContextFailure;

type AuthContextResolution =
  | { context: AuthContext; failure: null }
  | { context: null; failure: McpConnectionContextFailure };

// The Kernel API answers about a credential with 401 (unauthenticated), 403
// (authenticated but not entitled to this project, or lacking a permission
// signing in again can grant, which carries a challenge) or 404 (project
// missing or inactive). Any other 4xx means we sent a request it could not
// understand, which is our bug rather than the caller's.
function classifyAuthContextError(error: unknown): McpConnectionContextFailure {
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;

  if (typeof status === "number") {
    if (status === 401 || status === 404) {
      return { status: "rejected", statusCode: status };
    }
    if (status === 403) {
      const challenge = scopeChallengeOf(error);
      if (!challenge) {
        return {
          status: "rejected",
          statusCode: status,
          description:
            "This credential is not scoped to the requested Kernel project",
          challenge: null,
        };
      }
      return {
        status: "rejected",
        statusCode: status,
        description:
          challenge.description ??
          "This credential lacks a permission this request needs",
        challenge: { scope: challenge.scope },
      };
    }
    if (status === 408 || status === 429 || status >= 500) {
      return { status: "unavailable", statusCode: status };
    }
    return { status: "invalid" };
  }

  // Only a failure to reach the API is worth retrying. Anything else thrown
  // without a status is a bug on our side and must keep surfacing as one.
  if (
    error instanceof APIConnectionError ||
    error instanceof APIUserAbortError
  ) {
    return { status: "unavailable" };
  }
  return { status: "invalid" };
}

async function resolveMcpAuthContext({
  token,
  signal,
  dependencies = defaultMcpDependencies,
}: ResolveAuthContextOptions): Promise<AuthContextResolution> {
  try {
    const context = await dependencies
      .createKernelClient(token)
      .auth.context.retrieve({ signal });
    const parsed = authContextSchema.safeParse(context);
    if (parsed.success) {
      return { context: parsed.data, failure: null };
    }
    console.warn("Received invalid MCP auth context", parsed.error.issues);
    return { context: null, failure: { status: "invalid" } };
  } catch (error) {
    console.warn(
      "Failed to resolve MCP auth context",
      error instanceof Error ? error.message : error,
    );
    return { context: null, failure: classifyAuthContextError(error) };
  }
}

export function connectionScopeFromAuthContext(
  context: AuthContext,
  serverProjectId = process.env.KERNEL_PROJECT,
): ConnectionScope | null {
  const organizationId = context.organization.id;
  const credentialProjectId = context.authorization.credential_scope.project_id;
  const effectiveProjectId = context.authorization.effective_scope.project_id;

  if (credentialProjectId) {
    if (effectiveProjectId !== credentialProjectId) return null;
    if (serverProjectId && serverProjectId !== credentialProjectId) return null;
    return {
      kind: "project",
      organizationId,
      projectId: credentialProjectId,
      source: "credential",
    };
  }

  if (serverProjectId) {
    if (effectiveProjectId !== serverProjectId) return null;
    return {
      kind: "project",
      organizationId,
      projectId: serverProjectId,
      source: "server_pin",
    };
  }

  // A credential whose grant is limited to one project runs requests that
  // name none in that project, so the API reports it as the effective scope.
  if (effectiveProjectId) {
    return {
      kind: "project",
      organizationId,
      projectId: effectiveProjectId,
      source: "credential",
    };
  }
  return {
    kind: "organization",
    organizationId,
    projectId: null,
    source: "credential",
  };
}

const CONNECTION_CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;
const CONNECTION_CONTEXT_STALE_TTL_MS = 30 * 60 * 1000;
const MAX_CONNECTION_CONTEXT_CACHE_ENTRIES = 1_000;
const connectionContextCache = new Map<
  string,
  { context: McpConnectionContext; expiresAt: number; staleUntil: number }
>();

function connectionContextCacheKey(identity: string) {
  return createHash("sha256").update(identity).digest("hex");
}

function readConnectionContextCache(identity: string, allowExpired = false) {
  const cached = connectionContextCache.get(
    connectionContextCacheKey(identity),
  );
  if (!cached) return null;
  const now = Date.now();
  if (allowExpired ? cached.staleUntil <= now : cached.expiresAt <= now) {
    return null;
  }
  return cached.context;
}

function writeConnectionContextCache(
  identity: string,
  context: McpConnectionContext,
) {
  const key = connectionContextCacheKey(identity);
  connectionContextCache.delete(key);
  if (connectionContextCache.size >= MAX_CONNECTION_CONTEXT_CACHE_ENTRIES) {
    const oldest = connectionContextCache.keys().next().value;
    if (oldest) connectionContextCache.delete(oldest);
  }
  const now = Date.now();
  connectionContextCache.set(key, {
    context,
    expiresAt: now + CONNECTION_CONTEXT_CACHE_TTL_MS,
    staleUntil: now + CONNECTION_CONTEXT_STALE_TTL_MS,
  });
}

export async function resolveMcpConnectionContext({
  token,
  signal,
  dependencies,
  cacheIdentity,
}: ResolveAuthContextOptions): Promise<McpConnectionContextResult> {
  if (cacheIdentity) {
    const cached = readConnectionContextCache(cacheIdentity);
    if (cached) return { status: "ok", context: cached };
  }
  const stale = cacheIdentity
    ? readConnectionContextCache(cacheIdentity, true)
    : null;

  const resolution = await resolveMcpAuthContext({
    token,
    signal,
    dependencies,
  });
  if (!resolution.context) {
    const { failure } = resolution;
    if (cacheIdentity && failure.status !== "unavailable") {
      connectionContextCache.delete(connectionContextCacheKey(cacheIdentity));
    }
    if (failure.status === "unavailable" && stale) {
      return { status: "ok", context: stale };
    }
    return failure;
  }

  const scope = connectionScopeFromAuthContext(resolution.context);
  if (!scope) {
    console.warn("Received inconsistent MCP connection scope");
    if (cacheIdentity) {
      connectionContextCache.delete(connectionContextCacheKey(cacheIdentity));
    }
    return { status: "invalid" };
  }

  const context = { authContext: resolution.context, scope };
  if (cacheIdentity) writeConnectionContextCache(cacheIdentity, context);
  return { status: "ok", context };
}

export function clearMcpConnectionContextCacheForTests() {
  connectionContextCache.clear();
}

export function expireMcpConnectionContextCacheForTests() {
  for (const entry of connectionContextCache.values()) entry.expiresAt = 0;
}

export function connectionAnalyticsFromContext(
  { authContext, scope }: McpConnectionContext,
  credentialType: McpCredentialType,
): McpConnectionAnalyticsContext | null {
  const isWorkloadIdentity =
    authContext.authentication.method === "jwt" &&
    authContext.authentication.source === "api_key" &&
    authContext.principal.type === "service_account" &&
    authContext.workload_identity !== undefined;
  const isApiKey =
    (authContext.authentication.method === "api_key" &&
      authContext.authentication.source === "api_key" &&
      (authContext.principal.type === "api_key" ||
        authContext.principal.type === "service_account")) ||
    isWorkloadIdentity;
  const isOAuth =
    authContext.authentication.method === "jwt" &&
    authContext.authentication.source === "oauth" &&
    authContext.principal.type === "user";
  // The route decides the credential type; the context must agree with it.
  if (!(credentialType === "api_key" ? isApiKey : isOAuth)) return null;

  return {
    authMethod: credentialType,
    credentialScope: authContext.authorization.credential_scope.project_id
      ? "project"
      : "organization",
    connectionScope: scope.kind,
    scopeSource: scope.source,
    organizationId: scope.organizationId,
    userId: isOAuth ? authContext.principal.id : null,
  };
}
