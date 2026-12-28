import { DPOP_ALG } from "@/lib/dpop";

// What a Kernel API insufficient_scope challenge asks for: the scopes to sign
// in again with (the actions the token holds and the missing ones), why, and
// the missing actions the error body names.
export type ScopeChallenge = {
  scope?: string;
  description?: string;
  missing?: string[];
};

const AUTH_PARAM = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g;

function bearerParams(header: string): Map<string, string> | null {
  const match = /^\s*Bearer\s+([\s\S]*)$/i.exec(header);
  if (!match) return null;
  const params = new Map<string, string>();
  for (const [, name, quoted, token] of match[1]!.matchAll(AUTH_PARAM)) {
    const key = name!.toLowerCase();
    if (!params.has(key))
      params.set(key, quoted?.replace(/\\(.)/g, "$1") ?? token ?? "");
  }
  return params;
}

// The insufficient_scope challenge of an error a Kernel API call threw, if
// any. The API sends one only when signing in again could grant what was
// denied; any other 403 carries none, and gets none from this server either.
export function scopeChallengeOf(error: unknown): ScopeChallenge | null {
  if (!error || typeof error !== "object") return null;
  const {
    status,
    headers,
    error: body,
  } = error as {
    status?: unknown;
    headers?: unknown;
    error?: { missing_scopes?: unknown };
  };
  if (status !== 403 || !(headers instanceof Headers)) return null;
  const header = headers.get("www-authenticate");
  const params = header ? bearerParams(header) : null;
  if (params?.get("error") !== "insufficient_scope") return null;
  const missing = body?.missing_scopes;
  return {
    scope: params.get("scope") || undefined,
    description: params.get("error_description") || undefined,
    missing: Array.isArray(missing)
      ? missing.filter((scope) => typeof scope === "string")
      : undefined,
  };
}

function quoted(value: string): string {
  return `"${value.replace(/["\\]/g, "")}"`;
}

export function authChallenge({
  scheme,
  error,
  scope,
  description,
  resourceMetadataUrl,
}: {
  scheme: "Bearer" | "DPoP";
  error?: string;
  scope?: string;
  description?: string;
  resourceMetadataUrl: string;
}): string {
  const params = ['realm="OAuth"'];
  if (scheme === "DPoP") params.push(`algs="${DPOP_ALG}"`);
  if (error) params.push(`error=${quoted(error)}`);
  if (scope) params.push(`scope=${quoted(scope)}`);
  params.push(`resource_metadata=${quoted(resourceMetadataUrl)}`);
  if (description) params.push(`error_description=${quoted(description)}`);
  return `${scheme} ${params.join(", ")}`;
}

// The challenge this server sends for an API insufficient_scope challenge:
// the same scopes, with this server's resource metadata rather than the
// API's, since the client signs in again for the MCP resource.
export function mcpScopeChallenges(
  challenge: Pick<ScopeChallenge, "scope" | "description">,
  resourceMetadataUrl: string,
  dpop: boolean,
): string[] {
  const params = {
    error: "insufficient_scope",
    scope: challenge.scope,
    description: challenge.description,
    resourceMetadataUrl,
  };
  const challenges = [authChallenge({ scheme: "Bearer", ...params })];
  if (dpop) challenges.push(authChallenge({ scheme: "DPoP", ...params }));
  return challenges;
}
