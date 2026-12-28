# Kernel-issued (native) OAuth

The MCP server accepts access tokens issued by Kernel's own authorization
server alongside Clerk OAuth tokens and API keys. Clients discover it through
protected-resource metadata and authorize with `resource` set to the MCP
endpoint.

## Behavior

A bearer token is native when it is a compact JWT whose header `typ` is
`at+jwt` (or `application/at+jwt`). Clerk session tokens (`typ: JWT`) and
opaque API keys keep their existing paths. A native token never falls back to
Clerk or to API-key handling.

On every request the server:

1. Verifies the token locally: RS256, issuer, exactly one audience equal to
   the MCP resource (`https://mcp.onkernel.com/mcp`), `typ`, profile version,
   a lifetime of at most ten minutes with 30 s skew, and no `act` or
   `parent_jti` (exchanged tokens cannot be exchanged again). Keys come from
   the trusted issuer's `/.well-known/jwks.json`, never from a location named
   in the token. The key set is cached for ten minutes and refetched at most
   every 30 s when an unknown key id appears.
2. Reuses a cached exchanged token for this incoming token, or exchanges it
   at `<issuer>/token` (RFC 8693, `client_secret_basic`) for an API-audience
   token with `resource=<API origin>` and the same scope.
3. Verifies the exchanged token and its lineage: API audience, at most five
   minutes, same `sub`/`grant_id`/`org_id`/`project_id`, `client_id` and
   `act.sub` naming the exchange client, `parent_jti` equal to the incoming
   `jti`, expiry no later than the incoming token's, and no wider scope.
4. Calls the Kernel API, starting with `GET /auth/context`, with only the
   exchanged token. The MCP-audience token never reaches the API.

| Outcome                                                                                           | Response                               |
| ------------------------------------------------------------------------------------------------- | -------------------------------------- |
| native OAuth not configured on this server                                                        | 401 `invalid_token`                    |
| token fails local verification                                                                    | 401 `invalid_token`                    |
| issuer answers `invalid_grant` (revoked, expired)                                                 | 401 `invalid_token`                    |
| issuer answers `invalid_scope`                                                                    | 403 `insufficient_scope`, challenged   |
| `/auth/context` answers 403 with an `insufficient_scope` challenge                                | 403 `insufficient_scope`, challenged   |
| `/auth/context` answers any other 403                                                             | 403 `insufficient_scope`, no challenge |
| issuer keys or token endpoint unreachable, 5xx, `temporarily_unavailable`                         | 503 `temporarily_unavailable`          |
| issuer refuses this server (`invalid_target`, `invalid_client`, …) or returns an unexpected token | 503, logged as an error                |

"Challenged" means the response carries
`WWW-Authenticate: Bearer realm="OAuth", error="insufficient_scope", resource_metadata="<this server>/.well-known/oauth-protected-resource/mcp"`,
plus the API's `scope` when it names one, so clients sign in again (MCP
step-up authorization). The API challenges a sign-in only when the consent
page could grant what it lacks, and names the token's actions plus the
missing ones; this server forwards that scope with its own resource metadata.
A 403 without a challenge is one signing in again would not fix, such as a
credential scoped to another project, and gets none here either.

A tool call the API refuses with a challenge has already started, so it
cannot become this server's 403: a client retrying it could repeat work. The
call fails as a tool error (`isError`) whose text asks the user to reconnect,
with the challenge in `_meta["mcp/www_authenticate"]`
(`src/lib/mcp/scope-challenge-results.ts`).

### Optional DPoP (RFC 9449)

Set `DPOP_NONCE_SECRET` to 32 random bytes in standard base64 (for example,
`openssl rand -base64 32`). Share it across replicas of this MCP resource,
not with the issuer or another deployment. Native OAuth then advertises
`ES256` in protected resource metadata and adds DPoP challenges, including
scope step-up. Bearer tokens and API keys still work. A token with `cnf.jkt`
is never accepted as Bearer, even when DPoP is off.

Send `Authorization: DPoP <access token>` and a fresh `DPoP` proof for the
public `/mcp` URI on each request. On `401 use_dpop_nonce`, retry with a
new proof containing the `DPoP-Nonce` response value. Nonces are valid for
five minutes and renewed on success. Before using any cached exchange, the
server verifies the signature, key binding, method, URI, access token hash,
nonce and `iat` (60 seconds behind to 30 seconds ahead). All replicas must
share Redis 7 or newer: it records each key's proof `jti` for 180 seconds.
If the write fails after a reconnect, the request returns 503. The proof is
not forwarded; the issuer must exchange a bound MCP token for an unbound
API Bearer token.

### DPoP rollout and rollback

1. Deploy the verifier to every MCP replica with `DPOP_NONCE_SECRET` unset.
   Verify that a bound token presented as Bearer is rejected.
2. Deploy issuer and API support with bound-token issuance off.
3. Configure the nonce secret on every MCP replica and check discovery,
   nonce challenges and replay protection before enabling issuance.
4. Enable bound-token issuance.

To roll back, stop issuing bound tokens (including on refresh) and wait for
outstanding bound access tokens to expire (ten minutes plus clock tolerance)
before reverting MCP. Older replicas ignore `cnf` and would accept the
remaining tokens as Bearer. Never downgrade bound refresh tokens to Bearer.

### Caching and freshness

- **Exchanged tokens** are cached in Redis so every instance can reuse them.
  The key is an HMAC of the issuer, MCP audience and incoming token. The value
  is encrypted with AES-256-GCM under a key derived (HKDF-SHA256) from the
  incoming token, so the cache contents are useless without the incoming
  bearer. An entry expires a minute before the exchanged token does, and a
  cached token is used only after it decrypts and verifies again against the
  incoming token. A miss, a Redis error or a read slower than 500 ms falls back
  to a fresh exchange. Concurrent requests on one instance share an exchange.
- **Revocation** is unaffected: the incoming token is verified on every
  request, and the API checks the exchanged token's status on every call.
- **`/auth/context`** is resolved on every native request; nothing derived
  from it is reused across requests.
- **Identity** for MCP Apps markers, analytics sessions and the entitlements
  snapshot is the verified `sub` (and `grant_id` for entitlements), not the
  rotating exchanged token. The entitlements snapshot keeps its usual
  30-minute lifetime and only selects which tools are listed; every tool call
  is still authorized by the API.
- **Requests and streams** end when the exchanged token expires (at most five
  minutes); clients reconnect with a fresh request.
- **Permissions** are chosen by the person who connects, on the authorization
  server's consent page. The protected-resource metadata lists no
  `scopes_supported`, so clients request no scopes and that page decides.
  When the exchanged token names actions, toolsets none of them can use are
  left out of the tool list and `get_connection_context` reports them under
  `granted`. A token that names no action skips this scope filter. Either way the
  API authorizes each call.
  - API key and workload identity tools are never listed for a token that
    names actions: a sign-in cannot hold those permissions.
  - Vault tools and `web_search` use `authorization.vaults_available` and
    `authorization.search_available` from `GET /auth/context`. Each field
    reflects the credential's permissions and the organization's feature flag.
    Neither check requires `organizations:read`. An explicit `false` hides
    that toolset, even if the cached organization entitlement is enabled.
  - If a field is absent (older API or unknown flag), MCP checks the matching
    feature in `GET /org/entitlements` with the connection's own token.
    Only this fallback requires `organizations:read`. If the lookup fails,
    only toolsets that needed the fallback are hidden.

## Configuration

Native configuration is resolved once at startup from this server's public
origin, `MANAGED_AUTH_APP_ORIGIN` (default `https://mcp.onkernel.com`).

| MCP origin                     | Issuer                          | API                            |
| ------------------------------ | ------------------------------- | ------------------------------ |
| `https://mcp.onkernel.com`     | `https://auth.onkernel.com`     | `https://api.onkernel.com`     |
| `https://mcp.dev.onkernel.com` | `https://auth.dev.onkernel.com` | `https://api.dev.onkernel.com` |

| Variable                                  | Purpose                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `MANAGED_AUTH_APP_ORIGIN`                 | this server's public origin; selects the row above                        |
| `NATIVE_OAUTH_MCP_EXCHANGE_CLIENT_ID`     | the token-exchange client configured on the authorization server          |
| `NATIVE_OAUTH_MCP_EXCHANGE_CLIENT_SECRET` | its secret                                                                |
| `API_BASE_URL`                            | the API origin; exchanged tokens are only valid at their own API          |
| `NATIVE_OAUTH_ISSUER`                     | issuer for any other origin, such as local development; HTTPS or loopback |

- **The two origins above** always accept native tokens. Both exchange
  variables are required, `API_BASE_URL` must be that row's API, and
  `NATIVE_OAUTH_ISSUER` must not be set.
- **Any other origin** sets all of `NATIVE_OAUTH_ISSUER` and both exchange
  variables, or none of them. With none, native OAuth is off and native tokens
  are rejected like any untrusted token. The API is `API_BASE_URL`.

Missing or inconsistent settings stop the server at startup: Next.js runs the
check in `src/instrumentation.ts` before serving, and an instance whose check
fails serves no requests. `next build` does not run the check.
