import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { randomBytes } from "node:crypto";
import { dpopClient } from "@/lib/dpop.test-fixtures";
import { GET as getResourceMetadata } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { decodeJwt } from "jose";
import { resetNativeOAuthForTests } from "@/lib/native-oauth";
import {
  memoryExchangeStore,
  nativeIssuer,
} from "@/lib/native-oauth.test-fixtures";
import { Kernel } from "@onkernel/sdk";
import type { McpConnectionScopeFailureAnalytics } from "@/lib/mcp/analytics";
import { defaultMcpDependencies } from "@/lib/mcp/dependencies";
import { clearMcpEntitlementsCacheForTests } from "@/lib/mcp/entitlements";
import { MCP_SESSION_HEADER } from "@posthog/mcp";
import { mcpAppsMarkerKey } from "@/lib/mcp-apps-marker";
import { oauthResourceMetadata } from "@/lib/oauth-discovery";

process.env.CLERK_SECRET_KEY ??= "test-clerk-secret";

// after() needs a Next request scope only the server provides. The route uses
// it to flush analytics, which these tests observe directly instead.
const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, after: () => {} }));

// Scope resolution runs before the instrumented McpServer exists, so this
// capture is the only record of it. Record the calls and delegate, so the
// module stays intact for anything else exercising it.
const captured: McpConnectionScopeFailureAnalytics[] = [];
const analytics = await import("@/lib/mcp/analytics");
const captureMcpConnectionScopeFailure =
  analytics.captureMcpConnectionScopeFailure;
const instrumentMcpAnalytics = analytics.instrumentMcpAnalytics;
const isMcpAnalyticsEnabled = analytics.isMcpAnalyticsEnabled;
let analyticsClient: unknown = null;
let forceAnalyticsEnabled = false;
mock.module("@/lib/mcp/analytics", () => ({
  ...analytics,
  instrumentMcpAnalytics: (
    ...[server, client]: Parameters<typeof instrumentMcpAnalytics>
  ) =>
    instrumentMcpAnalytics(
      server,
      (analyticsClient as typeof client) ?? client,
    ),
  isMcpAnalyticsEnabled: () => forceAnalyticsEnabled || isMcpAnalyticsEnabled(),
  captureMcpConnectionScopeFailure: (
    ...args: Parameters<typeof analytics.captureMcpConnectionScopeFailure>
  ) => {
    captured.push(args[0]);
    return captureMcpConnectionScopeFailure(...args);
  },
}));

// An in-memory MCP Apps marker store, keyed exactly as Redis keys it. The
// route records markers through mcp-apps-request's store and the App gate
// reads them through redis, so both are redirected while a test sets it.
let appMarkers: Set<string> | null = null;
type Marker = { authSubject: string; transportSessionId: string };
const markerKey = (marker: Marker) =>
  mcpAppsMarkerKey(marker.authSubject, marker.transportSessionId);
const memoryMarkers = {
  mark: async (marker: Marker) => void appMarkers!.add(markerKey(marker)),
  clear: async (marker: Marker) => void appMarkers!.delete(markerKey(marker)),
  has: async (marker: Marker) => appMarkers!.has(markerKey(marker)),
};
const redis = await import("@/lib/redis");
const { hasMcpAppsClient } = redis;
mock.module("@/lib/redis", () => ({
  ...redis,
  hasMcpAppsClient: (marker: Parameters<typeof hasMcpAppsClient>[0]) =>
    appMarkers ? memoryMarkers.has(marker) : hasMcpAppsClient(marker),
}));
const appsRequest = await import("@/lib/mcp-apps-request");
const { requestUsesMcpApps } = appsRequest;
mock.module("@/lib/mcp-apps-request", () => ({
  ...appsRequest,
  requestUsesMcpApps: (
    ...[req, identity, store]: Parameters<typeof requestUsesMcpApps>
  ) =>
    requestUsesMcpApps(
      req,
      identity,
      store ?? (appMarkers ? memoryMarkers : undefined),
    ),
}));

const originalCreateKernelClient = defaultMcpDependencies.createKernelClient;
const { GET, POST, OPTIONS, connectionScopeFailureResponse } = await import(
  "./route"
);

function initializeRequest(token = "sk_opaque_key", path = "/sse") {
  return new Request(`https://mcp.example.test${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "route-test", version: "0" },
      },
    }),
  }) as never;
}

function failingAuthContext(error: unknown) {
  defaultMcpDependencies.createKernelClient = () =>
    ({
      auth: {
        context: {
          retrieve: async () => {
            throw error;
          },
        },
      },
    }) as never;
}

beforeEach(() => {
  captured.length = 0;
  clearMcpEntitlementsCacheForTests();
});

afterEach(() => {
  defaultMcpDependencies.createKernelClient = originalCreateKernelClient;
});

const nativeEnvKeys = Object.keys((await nativeIssuer()).env());

describe("native OAuth credentials", () => {
  const envKeys = [...nativeEnvKeys, "DPOP_NONCE_SECRET"];
  const savedEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  let issuer: Awaited<ReturnType<typeof nativeIssuer>>;
  let kernelTokens: string[];
  let kernelPaths: string[];
  let browsersRequested: () => void;
  let credentialProjectId: string | null;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

  beforeEach(async () => {
    issuer = await nativeIssuer();
    delete process.env.DPOP_NONCE_SECRET;
    Object.assign(process.env, issuer.env());
    resetNativeOAuthForTests(memoryExchangeStore().store);
    kernelTokens = [];
    kernelPaths = [];
    browsersRequested = () => {};
    credentialProjectId = "proj_123";
    defaultMcpDependencies.createKernelClient = (token) => {
      kernelTokens.push(token);
      return new Kernel({
        apiKey: token,
        baseURL: "https://api.example.test",
        maxRetries: 0,
        fetch: async (input) => {
          const path = new URL(String(input)).pathname;
          kernelPaths.push(path);
          if (path === "/org/entitlements")
            return Response.json({ features: { vaults: { enabled: true } } });
          // A call that outlives the request it belongs to.
          if (path === "/browsers") {
            browsersRequested();
            return new Promise<Response>(() => {});
          }
          if (path !== "/auth/context")
            throw new Error(`Unexpected API request: ${path}`);
          // GET /auth/context as the API answers an exchanged user token.
          return Response.json({
            authentication: {
              method: "jwt",
              source: "oauth",
              credential_id: null,
            },
            principal: { type: "user", id: "user_123" },
            organization: { id: "org_123" },
            authorization: {
              credential_scope: { project_id: credentialProjectId },
              effective_scope: { project_id: "proj_123" },
            },
          });
        },
      });
    };
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => issuer.request(String(input), init ?? {})) as typeof fetch);
  });

  afterEach(() => {
    appMarkers = null;
    analyticsClient = null;
    forceAnalyticsEnabled = false;
    fetchSpy.mockRestore();
    for (const key of envKeys)
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    resetNativeOAuthForTests();
  });

  function mcpRequest(
    token: string,
    method = "tools/list",
    params?: object,
    headers: Record<string, string> = {},
  ) {
    return new nextServer.NextRequest("https://mcp.example.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }

  describe("DPoP", () => {
    const metadataUrl =
      "https://mcp.example.test/.well-known/oauth-protected-resource/mcp";
    let client: Awaited<ReturnType<typeof dpopClient>>;
    let token: string;
    let cache: ReturnType<typeof memoryExchangeStore>;
    const accepted = new Set<string>();
    const claim = mock(async (resource: string, jkt: string, jti: string) => {
      const id = JSON.stringify([resource, jkt, jti]);
      if (accepted.has(id)) return false;
      accepted.add(id);
      return true;
    });

    beforeEach(async () => {
      process.env.DPOP_NONCE_SECRET = randomBytes(32).toString("base64");
      client = await dpopClient();
      accepted.clear();
      claim.mockClear();
      cache = memoryExchangeStore();
      resetNativeOAuthForTests(cache.store, claim);
      token = await issuer.parent({ cnf: { jkt: client.jkt } });
    });

    function send(proof?: string, accessToken = token) {
      return POST(
        mcpRequest(accessToken, "ping", undefined, {
          Authorization: `DPoP ${accessToken}`,
          ...(proof ? { DPoP: proof } : {}),
        }),
      );
    }

    async function challenge() {
      const response = await send(await client.sign(token));
      expect(response.status).toBe(401);
      const header = response.headers.get("WWW-Authenticate");
      expect(header).toStartWith("DPoP ");
      expect(header).toContain('algs="ES256"');
      expect(header).toContain('error="use_dpop_nonce"');
      expect(header).toContain(`resource_metadata="${metadataUrl}"`);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
        "DPoP-Nonce",
      );
      const nonce = response.headers.get("DPoP-Nonce");
      if (!nonce) throw new Error("Expected a nonce challenge");
      return nonce;
    }

    test("advertises optional ES256 in discovery, challenges and CORS", async () => {
      const metadata = await (
        await getResourceMetadata(
          new nextServer.NextRequest(
            "http://internal:3002/.well-known/oauth-protected-resource/mcp",
          ),
        )
      ).json();
      expect(metadata).toMatchObject({
        resource: issuer.config.audience,
        authorization_servers: [issuer.config.issuer],
        authorization_endpoint: `${issuer.config.issuer}/authorize`,
        token_endpoint: `${issuer.config.issuer}/token`,
        registration_endpoint: `${issuer.config.issuer}/register`,
        dpop_signing_alg_values_supported: ["ES256"],
      });
      expect(metadata.dpop_bound_access_tokens_required).toBe(false);
      const preflight = await OPTIONS(
        new nextServer.NextRequest(issuer.config.audience),
      );
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
        "DPoP",
      );
      const response = await GET(
        new nextServer.NextRequest(issuer.config.audience),
      );
      const header = response.headers.get("WWW-Authenticate")!;
      expect(response.status).toBe(401);
      expect(header).toStartWith("Bearer ");
      expect(header).toContain(", DPoP ");
      expect(header).toContain('algs="ES256"');
      expect(header).not.toContain("error=");
      expect(header.split(`resource_metadata="${metadataUrl}"`)).toHaveLength(
        3,
      );
    });

    test("checks GET proofs against the trusted URI behind a proxy", async () => {
      const get = (proof: string) =>
        GET(
          new nextServer.NextRequest("http://localhost:3002/mcp?stream=1", {
            headers: {
              Host: "untrusted.example.test",
              "X-Forwarded-Host": "untrusted.example.test",
              Authorization: `dpop ${token}`,
              DPoP: proof,
            },
          }),
        );
      const response = await get(await client.sign(token, { htm: "GET" }));
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain(
        `resource_metadata="${metadataUrl}"`,
      );
      expect(response.headers.has("DPoP-Nonce")).toBe(true);
      const wrongMethod = await get(await client.sign(token));
      expect(wrongMethod.status).toBe(401);
      expect((await wrongMethod.json()).error).toBe("invalid_dpop_proof");
      expect(issuer.requests).toHaveLength(0);
    });

    test("explains clock skew without changing the RFC error code", async () => {
      const iat = Math.floor(Date.now() / 1000) - 90;
      const response = await send(await client.sign(token, { iat }));
      expect(response.status).toBe(401);
      const header = response.headers.get("WWW-Authenticate");
      expect(header).toContain('error="invalid_dpop_proof"');
      expect(header).toContain("iat");
      expect(claim).not.toHaveBeenCalled();
    });

    test("checks proofs and claims each jti before using a cached exchange", async () => {
      const nonce = await challenge();
      expect(issuer.requests).toHaveLength(0);
      expect(claim).not.toHaveBeenCalled();
      const jti = crypto.randomUUID();
      const proof = await client.sign(token, { nonce, jti });
      const first = await send(proof);
      expect(first.status).toBe(200);
      expect(claim).toHaveBeenCalledWith(
        issuer.config.audience,
        client.jkt,
        jti,
      );
      const renewed = first.headers.get("DPoP-Nonce");
      expect(renewed).toBeTruthy();
      expect(renewed).not.toBe(nonce);
      expect(first.headers.get("Cache-Control")).toBe("no-store, no-transform");
      expect(first.headers.get("Access-Control-Expose-Headers")).toContain(
        "DPoP-Nonce",
      );
      await first.text();

      resetNativeOAuthForTests(cache.store, claim);
      const reads = spyOn(cache.store, "get");
      for (const invalid of [
        undefined,
        proof,
        `${proof}, ${proof}`,
        await client.sign(token, { nonce: renewed, jti }),
        await client.sign("other-token", { nonce }),
      ]) {
        const response = await send(invalid);
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toContain(
          'error="invalid_dpop_proof"',
        );
        expect(response.headers.has("DPoP-Nonce")).toBe(false);
      }
      expect(reads).not.toHaveBeenCalled();
      expect(kernelPaths).toEqual(["/auth/context"]);
      const second = await send(await client.sign(token, { nonce: renewed }));
      expect(second.status).toBe(200);
      await second.text();
      expect(reads).toHaveBeenCalledTimes(1);
      expect(issuer.requests).toHaveLength(1);
      expect(new Headers(issuer.requests[0].init.headers).has("DPoP")).toBe(
        false,
      );
      expect(kernelPaths).toEqual(["/auth/context", "/auth/context"]);
      expect(new Set(kernelTokens).size).toBe(1);
      expect(decodeJwt(kernelTokens[0]).cnf).toBeUndefined();
      expect(decodeJwt(kernelTokens[0]).aud).toEqual([
        issuer.config.apiAudience,
      ]);
    });

    test("admits one concurrent use and fails closed on replay store errors", async () => {
      const nonce = await challenge();
      const proof = await client.sign(token, { nonce });
      const responses = await Promise.all([send(proof), send(proof)]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
      await Promise.all(responses.map((r) => r.text()));
      const reads = spyOn(cache.store, "get");
      resetNativeOAuthForTests(cache.store, async () => {
        throw new Error("redis down");
      });
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const failed = await send(await client.sign(token, { nonce }));
        expect(failed.status).toBe(503);
        expect(failed.headers.get("Retry-After")).toBe("1");
        expect(await failed.text()).not.toContain("redis down");
        expect(warn).toHaveBeenCalledWith(
          "DPoP replay store unavailable: redis down",
        );
      } finally {
        warn.mockRestore();
      }
      expect(reads).not.toHaveBeenCalled();
      expect(issuer.requests).toHaveLength(1);
      expect(kernelPaths).toEqual(["/auth/context"]);
    });

    test("rejects scheme mismatches, never falling back to bearer or API keys", async () => {
      const proof = await client.sign(token);
      const unbound = await issuer.parent();
      const apiBound = await issuer.parent({
        aud: [issuer.config.apiAudience],
        cnf: { jkt: client.jkt },
      });
      for (const response of [
        await POST(mcpRequest(token)),
        await POST(mcpRequest(token, "ping", undefined, { DPoP: proof })),
        await POST(mcpRequest(apiBound)),
        await POST(mcpRequest(await issuer.parent({ cnf: {} }))),
        await send(proof, unbound),
        await send(proof, "sk_opaque_key"),
      ]) {
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toContain(
          'error="invalid_token"',
        );
      }
      expect(issuer.requests).toHaveLength(0);
      expect(kernelTokens).toHaveLength(0);
      for (const credential of [unbound, "sk_opaque_key"]) {
        const response = await POST(mcpRequest(credential, "ping"));
        expect(response.status).toBe(200);
        expect(response.headers.has("DPoP-Nonce")).toBe(false);
        await response.text();
      }
      expect(claim).not.toHaveBeenCalled();
    });

    test("does not advertise or accept bound tokens without a nonce secret", async () => {
      delete process.env.DPOP_NONCE_SECRET;
      resetNativeOAuthForTests(cache.store, claim);
      const metadata = await (
        await getResourceMetadata(new nextServer.NextRequest(metadataUrl))
      ).json();
      expect(metadata.authorization_servers).toEqual([issuer.config.origin]);
      expect(metadata.dpop_signing_alg_values_supported).toBeUndefined();
      for (const response of [
        await send(await client.sign(token)),
        await POST(mcpRequest(token)),
      ]) {
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).not.toContain("DPoP");
      }
      expect(issuer.requests).toHaveLength(0);
    });

    test("repeats the scope and metadata on the DPoP step-up challenge", async () => {
      const nonce = await challenge();
      failingAuthContext({
        status: 403,
        headers: new Headers({
          "WWW-Authenticate":
            'Bearer error="insufficient_scope", scope="browsers:use"',
        }),
      });
      const response = await send(await client.sign(token, { nonce }));
      expect(response.status).toBe(403);
      const header = response.headers.get("WWW-Authenticate")!;
      expect(header).toStartWith("Bearer ");
      expect(header).toContain(", DPoP ");
      for (const challenge of header.split(", DPoP ")) {
        expect(challenge).toContain('error="insufficient_scope"');
        expect(challenge).toContain('scope="browsers:use"');
        expect(challenge).toContain(`resource_metadata="${metadataUrl}"`);
      }
    });
  });

  // Each refresh yields a new MCP token, so every exchanged token differs.
  const refreshed = () => issuer.parent();

  test("keep MCP Apps capability from initialize across rotated tokens", async () => {
    appMarkers = new Set();
    const initialized = await POST(
      mcpRequest(await refreshed(), "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
        clientInfo: { name: "apps-host", version: "1" },
      }),
    );
    expect(initialized.status).toBe(200);
    const session = initialized.headers.get(MCP_SESSION_HEADER)!;
    expect(session).toBeTruthy();
    await initialized.text();

    const call = await POST(
      mcpRequest(
        await refreshed(),
        "tools/call",
        {
          name: "begin_auth_login",
          arguments: { mode: "reauth", connection_id: "conn_1" },
        },
        { [MCP_SESSION_HEADER]: session },
      ),
    );
    expect(call.status).toBe(200);
    const text = await call.text();
    expect(text).toContain('"result"');
    expect(text).not.toContain("only available to the secure KERNEL login app");
    expect(issuer.requests).toHaveLength(2);
  });

  // The JSON a get_connection_context call returned.
  async function connectionContext(response: Response) {
    expect(response.status).toBe(200);
    const text = await response.text();
    const event = text.split("\n").find((line) => line.startsWith("data: "));
    const message = JSON.parse(event ? event.slice(6) : text);
    return JSON.parse(message.result.content[0].text);
  }

  test("list only the toolsets the token's actions can use", async () => {
    issuer.respondWith({ projects: ["proj_a", "proj_b"] });
    const limited = await issuer.parent({
      scope: "openid browsers:use profiles:read",
    });
    let response = await POST(mcpRequest(limited));
    expect(response.status).toBe(200);
    const listed = await response.text();
    for (const tool of [
      "manage_browsers",
      "computer_action",
      "manage_profiles",
    ])
      expect(listed).toContain(`"name":"${tool}"`);
    for (const tool of ["manage_proxies", "manage_api_keys", "manage_apps"])
      expect(listed).not.toContain(`"name":"${tool}"`);

    response = await POST(
      mcpRequest(limited, "tools/call", {
        name: "get_connection_context",
        arguments: {},
      }),
    );
    expect((await connectionContext(response)).granted).toEqual({
      permissions: ["browsers:use", "profiles:read"],
      projects: ["proj_a", "proj_b"],
    });

    // A token that names no action holds its whole grant; nothing is hidden.
    issuer.respondWith({});
    response = await POST(mcpRequest(await refreshed()));
    const everything = await response.text();
    expect(everything).toContain('"name":"manage_proxies"');
    expect(everything).toContain('"name":"manage_api_keys"');
  });

  test("report granted projects for a token that names no action", async () => {
    issuer.respondWith({ projects: ["proj_a"] });
    const response = await POST(
      mcpRequest(await refreshed(), "tools/call", {
        name: "get_connection_context",
        arguments: {},
      }),
    );
    expect((await connectionContext(response)).granted).toEqual({
      projects: ["proj_a"],
    });
  });

  test("reuse the entitlements snapshot across rotated tokens", async () => {
    for (let n = 0; n < 2; n++) {
      const response = await POST(mcpRequest(await refreshed()));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("manage_vaults");
    }
    expect(new Set(kernelTokens).size).toBe(2);
    expect(kernelPaths.filter((path) => path === "/org/entitlements")).toEqual([
      "/org/entitlements",
    ]);
  });

  test("keep one analytics session across rotated tokens", async () => {
    const events: { properties: Record<string, unknown> }[] = [];
    analyticsClient = {
      capture: (event: { properties: Record<string, unknown> }) =>
        events.push(event),
    };
    for (let n = 0; n < 2; n++) {
      const response = await POST(mcpRequest(await refreshed()));
      expect(response.status).toBe(200);
      await response.text();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(
      new Set(events.map((event) => event.properties.$session_id)).size,
    ).toBe(1);
  });

  test("report connections as native OAuth in analytics", async () => {
    forceAnalyticsEnabled = true;
    const events: { event: string; properties: Record<string, unknown> }[] = [];
    analyticsClient = {
      capture: (event: {
        event: string;
        properties: Record<string, unknown>;
      }) => events.push(event),
    };
    const response = await POST(
      mcpRequest(await issuer.parent(), "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      }),
    );
    expect(response.status).toBe(200);
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const initialize = events.find(
      (event) => event.event === "$mcp_initialize",
    );
    expect(initialize?.properties.$mcp_auth_method).toBe("native_oauth");
  });

  test("reuse one exchange per MCP token and re-resolve auth context each request", async () => {
    const parent = await issuer.parent();
    for (let n = 0; n < 3; n++) {
      const response = await POST(mcpRequest(parent, "ping"));
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(issuer.requests).toHaveLength(1);
    expect(kernelPaths.filter((path) => path === "/auth/context")).toHaveLength(
      3,
    );
  });

  test("are rejected like any untrusted token when native OAuth is off", async () => {
    for (const key of envKeys)
      if (key !== "API_BASE_URL") delete process.env[key];
    process.env.MANAGED_AUTH_APP_ORIGIN = "http://localhost:3002";
    resetNativeOAuthForTests(memoryExchangeStore().store);
    const response = await POST(mcpRequest(await issuer.parent()));
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("invalid_token");
    expect(response.headers.get("WWW-Authenticate")).toContain(
      "resource_metadata=",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(kernelTokens).toEqual([]);
  });

  test("reach the API only as the exchanged API-audience token", async () => {
    const parent = await issuer.parent();
    const response = await POST(mcpRequest(parent));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("manage_browsers");
    expect(issuer.requests).toHaveLength(1);
    expect(kernelTokens.length).toBeGreaterThan(0);
    for (const token of kernelTokens) {
      expect(token).not.toBe(parent);
      expect(decodeJwt(token).aud).toEqual([issuer.config.apiAudience]);
      expect(decodeJwt(token).parent_jti).toBe(decodeJwt(parent).jti);
    }
  });

  test("leave API keys on their existing path", async () => {
    const response = await POST(mcpRequest("sk_opaque_key"));
    expect(response.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(kernelTokens.length).toBeGreaterThan(0);
    expect(kernelTokens.every((token) => token === "sk_opaque_key")).toBe(true);
  });

  test("revocation is 401 and scope rejection 403, never a fallback", async () => {
    const revokedParent = await issuer.parent();
    issuer.revoked.add(String(decodeJwt(revokedParent).jti));
    let response = await POST(mcpRequest(revokedParent));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: "invalid_token",
      error_description: "Invalid or expired access token",
    });
    expect(captured).toEqual([
      {
        stage: "authentication",
        outcome: "rejected",
        credentialType: "native_oauth",
        upstreamStatusCode: undefined,
        responseStatusCode: 401,
      },
    ]);
    captured.length = 0;

    fetchSpy.mockImplementation((async (input: string | URL | Request) =>
      String(input).endsWith("/token")
        ? Response.json({ error: "invalid_scope" }, { status: 400 })
        : issuer.request(String(input), {})) as never);
    response = await POST(mcpRequest(await issuer.parent()));
    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="OAuth", error="insufficient_scope", resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", error_description="This credential's scope does not cover this request"`,
    );
    expect((await response.json()).error_description).toBe(
      "This credential's scope does not cover this request",
    );
    expect(kernelTokens).toEqual([]);
    expect(captured).toEqual([
      {
        stage: "authentication",
        outcome: "rejected",
        credentialType: "native_oauth",
        upstreamStatusCode: undefined,
        responseStatusCode: 403,
      },
    ]);
  });

  test("issuer outages are retryable 503s", async () => {
    fetchSpy.mockImplementation(
      (async () => new Response(null, { status: 503 })) as never,
    );
    const response = await POST(mcpRequest(await issuer.parent()));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(kernelTokens).toEqual([]);
    expect(captured).toEqual([
      {
        stage: "authentication",
        outcome: "unavailable",
        credentialType: "native_oauth",
        upstreamStatusCode: undefined,
        responseStatusCode: 503,
      },
    ]);
  });

  // A grant limited to one non-default project names no credential project;
  // the API runs its requests in that project.
  test("fix a grant's implicit project as the connection scope", async () => {
    credentialProjectId = null;
    const response = await POST(
      mcpRequest(await issuer.parent(), "tools/call", {
        name: "get_connection_context",
        arguments: {},
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const event = text.split("\n").find((line) => line.startsWith("data: "));
    const result = JSON.parse(event ? event.slice(6) : text).result;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text).connection_scope).toEqual({
      kind: "project",
      organization_id: "org_123",
      project_id: "proj_123",
      source: "credential",
      project_id_required: false,
    });
  });

  test("answer post-authentication bugs with a JSON server error", async () => {
    failingAuthContext(new Error("unaccountable"));
    const response = await POST(mcpRequest(await issuer.parent()));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "server_error",
      error_description: "Unable to resolve Kernel connection scope",
    });
  });

  describe("end with the exchanged token", () => {
    let signedExpiry: number;
    const shortLived = () => {
      const exp = Math.floor(Date.now() / 1000) + 2;
      signedExpiry = exp * 1000;
      return issuer.parent({ exp });
    };

    // The stream stays open until, and not past, the exchanged token's
    // signed expiry (bounded by the incoming token's exp).
    async function closesAt(response: Response, started: number) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain(
        "text/event-stream",
      );
      await response.text();
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(Date.now()).toBeGreaterThanOrEqual(signedExpiry - 100);
      expect(Date.now()).toBeLessThanOrEqual(signedExpiry + 250);
    }

    test("a legacy response stream", async () => {
      const token = await shortLived();
      const started = Date.now();
      let requested = false;
      browsersRequested = () => (requested = true);
      await closesAt(
        await POST(
          mcpRequest(token, "tools/call", {
            name: "manage_browsers",
            arguments: { action: "list" },
          }),
        ),
        started,
      );
      expect(requested).toBe(true);
    });

    test("a modern subscription stream", async () => {
      const token = await shortLived();
      const started = Date.now();
      await closesAt(
        await POST(
          new nextServer.NextRequest("https://mcp.example.test/mcp", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "MCP-Protocol-Version": "2026-07-28",
              "Mcp-Method": "subscriptions/listen",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "subscriptions/listen",
              params: {
                notifications: { toolsListChanged: true },
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientInfo": {
                    name: "modern-client",
                    version: "1",
                  },
                  "io.modelcontextprotocol/clientCapabilities": {},
                },
              },
            }),
          }),
        ),
        started,
      );
    });
  });
});

describe("workload-identity credentials", () => {
  test(
    "sends an API-audience JWT to the Kernel API instead of Clerk",
    async () => {
      const kernelTokens: string[] = [];
      defaultMcpDependencies.createKernelClient = (token) => {
        kernelTokens.push(token);
        return {
          auth: {
            context: {
              retrieve: async () => ({
                authentication: {
                  method: "jwt",
                  source: "api_key",
                  credential_id: null,
                },
                principal: { type: "service_account", id: "svc_123" },
                organization: { id: "org_123" },
                authorization: {
                  credential_scope: { project_id: "proj_123" },
                  effective_scope: { project_id: "proj_123" },
                  effective_policy: {
                    statements: [
                      {
                        action: "browsers:use",
                        resource: "projects/proj_123/browsers/*",
                      },
                    ],
                  },
                },
                workload_identity: {
                  issuer_id: "wii_123",
                  federation_rule_id: "wifr_123",
                  external_subject_digest: "sha256:subject-digest",
                },
              }),
            },
          },
        } as never;
      };
      const token = [
        Buffer.from(JSON.stringify({ alg: "HS256", typ: "at+jwt" })).toString(
          "base64url",
        ),
        Buffer.from(
          JSON.stringify({
            sub: "svc_123",
            aud: ["https://api.onkernel.com"],
          }),
        ).toString("base64url"),
        Buffer.from("not-a-real-signature").toString("base64url"),
      ].join(".");

      const response = await POST(initializeRequest(token, "/mcp"));

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"result"');
      expect(kernelTokens).toEqual([token]);
    },
    10_000,
  );
});

describe("unauthenticated discovery", () => {
  for (const method of ["GET", "POST"]) {
    test.each([
      [
        "https://mcp.onkernel.com",
        "mcp.onkernel.com",
        "https://mcp.onkernel.com",
      ],
      ["http://localhost:3002", "mcp.onkernel.com", "https://mcp.onkernel.com"],
      ["http://localhost:3002", "localhost:3002", "http://localhost:3002"],
      [
        "https://localhost:3000",
        "mcp-staging.onkernel.com",
        "https://mcp-staging.onkernel.com",
      ],
    ])(
      `${method} challenges point to path-specific discovery at %s (Host: %s)`,
      async (origin, host, publicOrigin) => {
        const req = new nextServer.NextRequest(`${origin}/mcp`, {
          method,
          headers: { Host: host, "X-Forwarded-Host": "ignored.example" },
        });
        const response = await (method === "GET" ? GET : POST)(req);
        expect(response.status).toBe(401);
        const challenge = response.headers.get("WWW-Authenticate");
        expect(challenge).toContain('Bearer realm="OAuth"');
        expect(challenge).toContain('error="invalid_token"');
        const metadataUrl = challenge?.match(
          /resource_metadata="([^"]+)"/,
        )?.[1];
        expect(metadataUrl).toBe(
          `${publicOrigin}/.well-known/oauth-protected-resource/mcp`,
        );
        const metadata = oauthResourceMetadata(new Request(metadataUrl!));
        expect(metadata.resource).toBe(`${publicOrigin}/mcp`);
      },
    );
  }
});

describe("credentials in the query string", () => {
  for (const method of ["GET", "POST"]) {
    for (const param of ["api_key", "token"]) {
      test(`${method} rejects a credential passed as ?${param}=`, async () => {
        const req = new nextServer.NextRequest(
          `https://mcp.example.test/mcp?${param}=sk_leaked_key`,
          { method, headers: { Authorization: "Bearer sk_leaked_key" } },
        );
        const response = await (method === "GET" ? GET : POST)(req);
        expect(response.status).toBe(400);
        const body = (await response.json()) as {
          error: string;
          error_description: string;
        };
        expect(body.error).toBe("credentials_in_query_string");
        expect(body.error_description).toContain("Authorization header");
        expect(body.error_description).not.toContain("sk_leaked_key");
      });
    }
  }

  test("ignores non-credential query params", async () => {
    const req = new nextServer.NextRequest(
      "https://mcp.example.test/mcp?foo=bar",
      { method: "GET" },
    );
    const response = await GET(req);
    expect(response.status).toBe(401);
  });
});

describe("connection scope failures through the handler", () => {
  test("answers a refused credential with 401 rather than a server error", async () => {
    failingAuthContext(Object.assign(new Error("revoked"), { status: 401 }));

    const response = await POST(initializeRequest());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: "invalid_token",
      error_description: "The Kernel API rejected this credential",
    });
    expect(captured).toEqual([
      {
        stage: "scope",
        outcome: "rejected",
        credentialType: "api_key",
        upstreamStatusCode: 401,
        responseStatusCode: 401,
      },
    ]);
  });

  test("keeps a credential scoped to another project usable", async () => {
    failingAuthContext(
      Object.assign(new Error("other project"), { status: 403 }),
    );

    const response = await POST(initializeRequest());

    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect((await response.json()).error).toBe("insufficient_scope");
    expect(captured[0]?.upstreamStatusCode).toBe(403);
    expect(captured[0]?.responseStatusCode).toBe(403);
  });

  test("forwards an API challenge with this server's resource metadata", async () => {
    failingAuthContext(
      Object.assign(new Error("missing permission"), {
        status: 403,
        headers: new Headers({
          "WWW-Authenticate":
            'Bearer realm="OAuth", error="insufficient_scope", scope="browsers:use profiles:create", resource_metadata="https://api.example.test/.well-known/oauth-protected-resource", error_description="Sign in again and grant profiles:create"',
        }),
      }),
    );

    const response = await POST(initializeRequest());

    expect(response.status).toBe(403);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="OAuth", error="insufficient_scope", scope="browsers:use profiles:create", resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp", error_description="Sign in again and grant profiles:create"',
    );
    expect(await response.json()).toEqual({
      error: "insufficient_scope",
      error_description: "Sign in again and grant profiles:create",
    });
    expect(captured).toEqual([
      {
        stage: "scope",
        outcome: "rejected",
        credentialType: "api_key",
        upstreamStatusCode: 403,
        responseStatusCode: 403,
      },
    ]);
  });

  test("answers an upstream outage with a retryable 503", async () => {
    failingAuthContext(
      Object.assign(new Error("unavailable"), { status: 502 }),
    );

    const response = await POST(initializeRequest());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(captured).toEqual([
      {
        stage: "scope",
        outcome: "unavailable",
        credentialType: "api_key",
        upstreamStatusCode: 502,
        responseStatusCode: 503,
      },
    ]);
  });

  test("still surfaces an unaccountable failure as a server error", async () => {
    failingAuthContext(new TypeError("cannot read properties of undefined"));

    const response = await POST(initializeRequest());

    expect(response.status).toBe(500);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.json()).toEqual({
      error: "server_error",
      error_description: "Unable to resolve Kernel connection scope",
    });
    expect(captured).toEqual([
      {
        stage: "scope",
        outcome: "invalid",
        credentialType: "api_key",
        upstreamStatusCode: undefined,
        responseStatusCode: 500,
      },
    ]);
  });

  test("answers an inconsistent connection scope with a server error", async () => {
    defaultMcpDependencies.createKernelClient = () =>
      ({
        auth: {
          context: {
            retrieve: async () => ({
              authentication: {
                method: "api_key",
                source: "api_key",
                credential_id: "key_123",
              },
              principal: { type: "api_key", id: "key_123" },
              organization: { id: "org_123" },
              authorization: {
                credential_scope: { project_id: "proj_1" },
                effective_scope: { project_id: "proj_2" },
              },
            }),
          },
        },
      }) as never;

    const response = await POST(initializeRequest());

    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("server_error");
    expect(captured[0]).toMatchObject({
      stage: "scope",
      outcome: "invalid",
      responseStatusCode: 500,
    });
  });
});

describe("capability routing", () => {
  function installKernelResponses(
    entitlements: (token: string) => Response,
    availability?: (token: string) => {
      vaults_available?: boolean;
      search_available?: boolean;
    },
  ) {
    const paths: string[] = [];
    defaultMcpDependencies.createKernelClient = (token) =>
      new Kernel({
        apiKey: token,
        baseURL: "https://api.example.test",
        maxRetries: 0,
        fetch: async (input) => {
          const path = new URL(String(input)).pathname;
          paths.push(path);
          if (path === "/auth/context")
            return Response.json({
              authentication: {
                method: "api_key",
                source: "api_key",
                credential_id: "key_test",
              },
              principal: { type: "api_key", id: "key_test" },
              organization: { id: token === "sk_allowed" ? "org_a" : "org_b" },
              authorization: {
                ...availability?.(token),
                credential_scope: { project_id: "proj_123" },
                effective_scope: { project_id: "proj_123" },
              },
            });
          if (path === "/org/entitlements") return entitlements(token);
          if (path === "/search/providers") return Response.json([]);
          if (path === "/vaults")
            return Response.json([], {
              headers: { "x-has-more": "false", "x-next-offset": "0" },
            });
          throw new Error(`Unexpected API request: ${path}`);
        },
      });
    return paths;
  }

  async function call(method: string, token = "sk_allowed", params?: object) {
    const response = await POST(
      new nextServer.NextRequest("https://mcp.example.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const event = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(event ? event.slice(6) : text);
  }

  async function toolNames(token: string): Promise<string[]> {
    const listed = await call("tools/list", token);
    return listed.result.tools.map((tool: { name: string }) => tool.name);
  }

  test("discovers and calls scoped tools without reading organization entitlements", async () => {
    const paths = installKernelResponses(
      () => Response.json({}, { status: 403 }),
      (token) => ({
        vaults_available: token === "sk_vault",
        search_available: token === "sk_search",
      }),
    );
    const vault = await toolNames("sk_vault");
    const search = await toolNames("sk_search");
    const isVault = (name: string) => name.startsWith("manage_vault");
    expect(vault.filter(isVault)).toHaveLength(7);
    expect(vault).not.toContain("web_search");
    expect(search.filter(isVault)).toHaveLength(0);
    expect(search).toContain("web_search");

    const list = await call("tools/call", "sk_vault", {
      name: "manage_vaults",
      arguments: { action: "list" },
    });
    const providers = await call("tools/call", "sk_search", {
      name: "web_search",
      arguments: { action: "providers" },
    });
    expect(list.result.isError).not.toBe(true);
    expect(providers.result.isError).not.toBe(true);
    expect(paths).toContain("/vaults");
    expect(paths).toContain("/search/providers");
    expect(paths).not.toContain("/org/entitlements");
  });

  test("falls back only for missing fields, never overriding an explicit denial", async () => {
    const paths = installKernelResponses(
      () =>
        Response.json({
          features: { vaults: { enabled: true }, search: { enabled: true } },
        }),
      (token) =>
        token === "sk_no_search"
          ? { search_available: false }
          : { vaults_available: false },
    );
    const vault = await toolNames("sk_no_search");
    const search = await toolNames("sk_no_vaults");
    expect(vault).toContain("manage_vaults");
    expect(vault).not.toContain("web_search");
    expect(search).toContain("web_search");
    expect(search).not.toContain("manage_vaults");
    expect(paths.filter((path) => path === "/org/entitlements")).toHaveLength(
      2,
    );
  });

  test("a failed fallback does not hide a tool the credential can use", async () => {
    const paths = installKernelResponses(
      () => Response.json({}, { status: 403 }),
      () => ({ search_available: true }),
    );
    const names = await toolNames("sk_search");
    expect(names).toContain("web_search");
    expect(names).not.toContain("manage_vaults");
    const providers = await call("tools/call", "sk_search", {
      name: "web_search",
      arguments: { action: "providers" },
    });
    expect(providers.result.isError).not.toBe(true);
    expect(paths).toEqual([
      "/auth/context",
      "/org/entitlements",
      "/auth/context",
      "/search/providers",
    ]);
  });

  test("caches entitlement-gated tools per credential and MCP connection", async () => {
    let enabled = true;
    const paths = installKernelResponses((token) =>
      Response.json({
        features: {
          vaults: { enabled: token === "sk_allowed" && enabled },
          search: { enabled: false },
        },
      }),
    );
    const unrelated = await call("tools/call", "sk_allowed", {
      name: "get_connection_context",
      arguments: {},
    });
    expect(unrelated.result.isError).not.toBe(true);
    expect(paths).toEqual(["/auth/context"]);

    const allowed = await call("tools/list");
    expect(
      allowed.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("manage_vaults");
    const denied = await call("tools/list", "sk_denied");
    expect(
      denied.result.tools.filter((tool: { name: string }) =>
        tool.name.startsWith("manage_vault"),
      ),
    ).toHaveLength(0);
    expect(
      denied.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("manage_browsers");
    enabled = false;
    const stillExposed = await call("tools/call", "sk_allowed", {
      name: "manage_vaults",
      arguments: { action: "list" },
    });
    expect(stillExposed.result.isError).not.toBe(true);
    expect(paths).toEqual([
      "/auth/context",
      "/auth/context",
      "/org/entitlements",
      "/auth/context",
      "/org/entitlements",
      "/auth/context",
      "/vaults",
    ]);
  });

  test("gates Search per connection and keeps other callers isolated", async () => {
    let enabled = true;
    const paths = installKernelResponses((token) =>
      Response.json({
        features: {
          vaults: { enabled: true },
          search: { enabled: token === "sk_allowed" && enabled },
        },
      }),
    );
    const allowed = await call("tools/list");
    expect(
      allowed.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("web_search");
    const permittedCall = await call("tools/call", "sk_allowed", {
      name: "web_search",
      arguments: { action: "providers" },
    });
    expect(permittedCall.result.isError).not.toBe(true);
    expect(JSON.parse(permittedCall.result.content[0].text)).toEqual([]);
    const denied = await call("tools/list", "sk_denied");
    expect(
      denied.result.tools.map((tool: { name: string }) => tool.name),
    ).not.toContain("web_search");
    expect(
      denied.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("manage_vaults");
    const deniedCall = await call("tools/call", "sk_denied", {
      name: "web_search",
      arguments: { action: "create", request: { query: "test" } },
    });
    expect(JSON.stringify(deniedCall)).toContain("not found");
    enabled = false;
    const sameConnection = await call("tools/list", "sk_allowed");
    expect(
      sameConnection.result.tools.map((tool: { name: string }) => tool.name),
    ).toContain("web_search");
    expect(paths.filter((path) => path === "/org/entitlements")).toHaveLength(
      2,
    );
    expect(paths.filter((path) => path === "/search/providers")).toHaveLength(
      1,
    );
    expect(paths).not.toContain("/search");
  });

  test.each([200, 401, 403, 404, 429, 500, 503])(
    "search fails closed without hiding unrelated tools (HTTP %s)",
    async (status) => {
      installKernelResponses(() =>
        status === 200
          ? Response.json({ features: {} })
          : Response.json({}, { status }),
      );
      const result = await call("tools/list");
      const names = result.result.tools.map(
        (tool: { name: string }) => tool.name,
      );
      expect(names).not.toContain("web_search");
      expect(names).toContain("manage_browsers");
    },
  );

  test.each([200, 404, 503])(
    "keeps other tools available when entitlements are absent or fail (HTTP %s)",
    async (status) => {
      installKernelResponses(() =>
        Response.json({ features: { search: { enabled: true } } }, { status }),
      );
      const result = await call("tools/list");
      expect(
        result.result.tools.filter((tool: { name: string }) =>
          tool.name.startsWith("manage_vault"),
        ),
      ).toHaveLength(0);
      expect(
        result.result.tools.map((tool: { name: string }) => tool.name),
      ).toContain("manage_browsers");
    },
  );
});

describe("connectionScopeFailureResponse", () => {
  test("names an inactive project instead of blaming the credential", async () => {
    const response = connectionScopeFailureResponse(
      new Request("https://mcp.example.test/mcp"),
      {
        status: "rejected",
        statusCode: 404,
      },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(await response.json()).toEqual({
      error: "project_not_found",
      error_description:
        "The Kernel project for this connection was not found or is inactive",
    });
  });

  test("challenges a refused credential so clients re-authenticate", () => {
    const response = connectionScopeFailureResponse(
      new Request("https://mcp.example.test/mcp"),
      {
        status: "rejected",
        statusCode: 401,
      },
    );
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
    );

    expect(response.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );
  });
});
