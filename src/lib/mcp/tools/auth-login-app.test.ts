import { afterEach, describe, expect, mock, test } from "bun:test";
import { APIError } from "@onkernel/sdk";
import { encodeSessionId } from "@posthog/mcp";
import type { McpServer } from "@modelcontextprotocol/server";
import { MANAGED_AUTH_APP_HTML } from "@/lib/mcp/apps/generated/managed-auth-app";
import { projectScopedExtra } from "@/lib/mcp/auth-context.test-fixtures";
import {
  kernelClientMock,
  resetKernelClientFactory,
} from "@/lib/mcp/kernel-client.test-fixtures";
import { verifyAuthFlowCheckpoint } from "@/lib/mcp/tools/managed-auth-checkpoint";
import { registerAuthConnectionTools } from "@/lib/mcp/tools/auth-connections";
import {
  initializeDeclaresMcpApps,
  MANAGED_AUTH_MIME_TYPE,
  MANAGED_AUTH_RESOURCE_URI,
  managedAuthResourceMeta,
  registerAuthLoginApp,
} from "@/lib/mcp/tools/auth-login-app";

process.env.CLERK_SECRET_KEY ??= "test-clerk-secret";

// The capability gate falls back to a Redis marker (recorded by the route
// layer at initialize) on stateless transports. Tests control it directly.
let redisMarkerPresent = false;
const loginFailures = new Map<string, string>();
let loginFailureStoreDown = false;
const loginFailureStore = () => {
  if (loginFailureStoreDown) throw new Error("redis unavailable");
  return loginFailures;
};
mock.module("@/lib/redis", () => ({
  hasMcpAppsClient: async () => redisMarkerPresent,
  markMcpAppsClient: async () => {},
  setAuthLoginFailure: async (attempt: string, reason: string) =>
    void loginFailureStore().set(attempt, reason),
  getAuthLoginFailure: async (attempt: string) =>
    loginFailureStore().get(attempt) ?? null,
  clearAuthLoginFailure: async (attempt: string) =>
    void loginFailureStore().delete(attempt),
}));
type ToolRegistration = {
  config: Record<string, any>;
  handler: (params: any, extra: any) => Promise<any>;
};

function captureRegistration({ appsSupport = true, connections = false } = {}) {
  const tools = new Map<string, ToolRegistration>();
  let resource:
    | {
        uri: string;
        config: Record<string, any>;
        handler: (uri: URL) => Promise<any>;
      }
    | undefined;
  const clientCapabilities = appsSupport
    ? {
        extensions: {
          "io.modelcontextprotocol/ui": {
            mimeTypes: [MANAGED_AUTH_MIME_TYPE],
          },
        },
      }
    : {};
  const registrationHandle = () => ({
    enable() {},
    disable() {},
  });
  const server = {
    server: {
      getClientCapabilities: () => clientCapabilities,
    },
    registerResource(
      _name: string,
      uri: string,
      config: Record<string, any>,
      handler: (uri: URL) => Promise<any>,
    ) {
      resource = { uri, config, handler };
      return registrationHandle();
    },
    registerTool(
      name: string,
      config: Record<string, any>,
      handler: ToolRegistration["handler"],
    ) {
      tools.set(name, { config, handler });
      return registrationHandle();
    },
  } as unknown as McpServer;
  registerAuthLoginApp(server);
  if (connections) registerAuthConnectionTools(server);
  return {
    tools,
    get resource() {
      return resource;
    },
  };
}

describe("managed-auth MCP App registration", () => {
  test("uses exact resource MIME, URI, and CSP on registration and read", async () => {
    process.env.MANAGED_AUTH_APP_ORIGIN = "http://localhost:3002";
    const captured = captureRegistration();
    expect(captured.resource?.uri).toBe(MANAGED_AUTH_RESOURCE_URI);
    expect(captured.resource?.config.mimeType).toBe(MANAGED_AUTH_MIME_TYPE);
    expect(captured.resource?.config._meta).toEqual(managedAuthResourceMeta());
    const read = await captured.resource!.handler(
      new URL(MANAGED_AUTH_RESOURCE_URI),
    );
    expect(read.contents[0].mimeType).toBe(MANAGED_AUTH_MIME_TYPE);
    expect(read.contents[0]._meta).toEqual(captured.resource?.config._meta);
    expect(read.contents[0]._meta.ui.csp.connectDomains).toEqual([
      "http://localhost:3002",
    ]);
    expect(read.contents[0]._meta.ui.csp.frameDomains).toBeUndefined();
    expect(read.contents[0]._meta.ui.csp.resourceDomains).toBeUndefined();
  });

  test("links only the public launcher and hides helpers from the model", () => {
    const { tools } = captureRegistration();
    expect(tools.get("open_auth_login")?.config._meta.ui).toEqual({
      resourceUri: MANAGED_AUTH_RESOURCE_URI,
      visibility: ["model", "app"],
    });
    expect(tools.get("open_auth_login")?.config._meta["ui/resourceUri"]).toBe(
      MANAGED_AUTH_RESOURCE_URI,
    );
    expect(tools.get("begin_auth_login")?.config._meta.ui.visibility).toEqual([
      "app",
    ]);
    // The App forwards the signed server-checkpointed wait action; there is no
    // duplicate app-only status tool.
    expect(tools.has("get_auth_login_status")).toBe(false);
    expect(tools.has("delete_auth_login_connection")).toBe(false);
    expect([...tools.keys()].sort()).toEqual([
      "begin_auth_login",
      "open_auth_login",
    ]);
    expect(
      tools.get("open_auth_login")!.config.inputSchema.shape.text_only,
    ).toBeUndefined();
  });

  test("app-only tool schema rejects an empty connection identifier", () => {
    const { tools } = captureRegistration();
    const beginSchema = tools.get("begin_auth_login")!.config.inputSchema;
    expect(
      beginSchema.safeParse({ mode: "reauth", connection_id: "" }).success,
    ).toBe(false);
  });

  test("login schemas reject the removed proxy identifiers", () => {
    const { tools } = captureRegistration();
    const base = {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
    };
    for (const name of ["open_auth_login", "begin_auth_login"]) {
      const schema = tools.get(name)!.config.inputSchema;
      expect(schema.safeParse({ ...base, proxy_id: "proxy_1" }).success).toBe(
        false,
      );
      expect(
        schema.safeParse({ ...base, proxy_name: "residential" }).success,
      ).toBe(false);
      expect(schema.safeParse({ ...base, region: "eu-west" }).success).toBe(
        true,
      );
      expect(schema.safeParse({ ...base, region: "us-west" }).success).toBe(
        true,
      );
      expect(schema.safeParse({ ...base, region: "emea" }).success).toBe(false);
      const browser = {
        challenge_handling: { enabled: false },
        proxy: { mode: "auto" },
      };
      expect(schema.parse({ ...base, browser }).browser).toEqual(browser);
      expect(
        schema.safeParse({ ...base, browser: { challenge_handling: {} } })
          .success,
      ).toBe(false);
      const defaults = schema.parse(base);
      expect(defaults.record_session).toBe(true);
      expect(defaults.browser_telemetry).toBeUndefined();
      expect(
        schema.safeParse({
          ...base,
          browser_telemetry: {
            enabled: false,
            browser: { page: { enabled: true } },
          },
        }).success,
      ).toBe(false);
      expect(
        schema.parse({
          ...base,
          browser_telemetry: {
            enabled: true,
            future_option: true,
            browser: { page: { enabled: true, future_option: true } },
          },
        }).browser_telemetry,
      ).toEqual({
        enabled: true,
        browser: { page: { enabled: true } },
      });
    }
  });

  test("normal launcher creates no backend flow or managed-auth handoff", async () => {
    const { tools } = captureRegistration();
    const result = await tools.get("open_auth_login")!.handler(
      {
        mode: "new_login",
        domain: "example.com",
        profile_name: "work",
      },
      projectScopedExtra("proj_test", "unused-api-key"),
    );
    expect(result.structuredContent).toEqual({
      kind: "kernel.managed_auth.launcher",
      version: 1,
      mode: "new_login",
      connection: { domain: "example.com", profile_name: "work" },
      next_action: {
        tool: "manage_auth_connections",
        arguments: {
          action: "wait",
          domain_filter: "example.com",
          profile_name: "work",
          wait_seconds: 25,
          project: "proj_test",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("?code=");
    expect(JSON.stringify(result)).not.toContain("handoff_code");
    expect(JSON.stringify(result)).not.toContain("hosted_url");
    expect(result._meta).toBeUndefined();
  });

  test("launcher validates the nested browser object before any flow starts", async () => {
    const { tools } = captureRegistration();
    const base = {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
    };
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { ...base, browser: { region: "eu-west" }, region: "us-east" },
        "browser cannot be combined with region",
      ],
      [
        { ...base, browser: { proxy: { id: "proxy_1", name: "residential" } } },
        "browser.proxy requires exactly one of id, name, or mode",
      ],
      [
        {
          ...base,
          browser: { stealth: true, challenge_handling: { enabled: false } },
        },
        "browser.stealth=true cannot be combined with browser.challenge_handling.enabled=false",
      ],
    ];
    for (const [params, message] of cases) {
      const result = await tools
        .get("open_auth_login")!
        .handler(params, projectScopedExtra("proj_test", "unused-api-key"));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(message);
    }
    const ok = await tools.get("open_auth_login")!.handler(
      {
        ...base,
        browser: {
          proxy: { mode: "direct" },
          region: "eu-west",
          stealth: false,
        },
      },
      projectScopedExtra("proj_test", "unused-api-key"),
    );
    expect(ok.isError).toBeUndefined();
  });

  test.each([
    [{ managed_auth_create: { enabled: false } }, true],
    [{ managed_auth_create: { enabled: true } }, undefined],
    [{}, undefined],
    [null, undefined],
  ])(
    "open_auth_login sends a blocked organization to vault credentials (%j)",
    async (features, isError) => {
      const paths: string[] = [];
      kernelClientMock.factory = () => ({
        get: async (path: string) => {
          paths.push(path);
          if (!features) throw new Error("unavailable");
          return { features };
        },
      });
      try {
        const { tools } = captureRegistration();
        const result = await tools
          .get("open_auth_login")!
          .handler(
            { mode: "new_login", domain: "example.com", profile_name: "work" },
            projectScopedExtra("proj_test", "unused-api-key"),
          );
        expect(paths).toEqual(["/org/entitlements"]);
        expect(result.isError).toBe(isError);
        if (isError) {
          expect(result.content[0].text).toContain("manage_vault_credentials");
          expect(result.structuredContent).toBeUndefined();
        } else {
          expect(result.structuredContent.next_action.arguments.action).toBe(
            "wait",
          );
        }
      } finally {
        resetKernelClientFactory();
      }
    },
  );

  describe("a new login rejected after the panel opened", () => {
    const login = {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
    };
    const forbidden = (code: string) =>
      APIError.generate(403, { code }, undefined, new Headers());
    // Same signed-in person, with the token rotating between calls.
    const as = (token: string, userId = "user_1") => {
      const ctx = projectScopedExtra("proj_test", token);
      ctx.http.authInfo.extra!.userId = userId;
      return ctx;
    };

    const unauthenticated = {
      id: "conn_1",
      domain: "example.com",
      profile_name: "work",
      status: "NEEDS_AUTH",
    };

    function setUp({
      entitlementsError,
      createError,
      loginError,
    }: {
      entitlementsError: Error;
      createError?: Error;
      loginError?: Error;
    }) {
      const calls = { entitlements: 0, create: 0 };
      kernelClientMock.factory = () => ({
        get: async () => {
          calls.entitlements++;
          throw entitlementsError;
        },
        auth: {
          connections: {
            create: async () => {
              calls.create++;
              if (createError) throw createError;
              return unauthenticated;
            },
            login: async () => {
              throw loginError;
            },
            timeline: async () => ({ getPaginatedItems: () => [] }),
            list: async () => ({
              getPaginatedItems: () =>
                calls.create && !createError ? [unauthenticated] : [],
              hasNextPage: () => false,
            }),
          },
        },
      });
      return { calls, tools: captureRegistration({ connections: true }).tools };
    }

    afterEach(() => {
      loginFailures.clear();
      loginFailureStoreDown = false;
      resetKernelClientFactory();
    });

    test.each([
      {
        name: "the lookup fails once and the organization is blocked",
        entitlementsError: new Error("unavailable"),
        createError: forbidden("managed_auth_create_not_enabled"),
        code: "managed_auth_create_not_enabled",
      },
      {
        name: "the token can never read entitlements and the organization is blocked",
        entitlementsError: forbidden("insufficient_scope"),
        createError: forbidden("managed_auth_create_not_enabled"),
        code: "managed_auth_create_not_enabled",
      },
      {
        name: "the token can neither read entitlements nor create connections",
        entitlementsError: forbidden("insufficient_scope"),
        createError: forbidden("insufficient_scope"),
        code: "insufficient_scope",
      },
    ])(
      "ends the agent's wait with the reason when $name",
      async ({ entitlementsError, createError, code }) => {
        const { tools, calls } = setUp({ entitlementsError, createError });

        const opened = await tools
          .get("open_auth_login")!
          .handler(login, as("token_1"));
        expect(opened.isError).toBeUndefined();
        expect(calls.entitlements).toBe(1);
        const { tool, arguments: waitArguments } =
          opened.structuredContent.next_action;
        const wait = (ctx = as("token_3")) =>
          tools.get(tool)!.handler({ ...waitArguments, wait_seconds: 0 }, ctx);
        expect((await wait()).structuredContent.state).toBe("pending");

        const begun = await tools
          .get("begin_auth_login")!
          .handler(login, as("token_2"));
        expect(begun.isError).toBe(true);
        expect(begun.content[0].text).toContain("credential from your vault");
        expect(calls.create).toBe(1);

        const ended = (await wait()).structuredContent;
        expect(ended.state).toBe("failed");
        expect(ended.start_failure.code).toBe(code);
        expect(ended.instruction).toContain("don't retry");
        expect(ended.instruction).toContain("manage_vault_credentials");

        // Another person's wait for the same site is unaffected.
        const other = await wait(as("token_3", "user_2"));
        expect(other.structuredContent.state).toBe("pending");

        // Opening the panel again starts clean.
        await tools.get("open_auth_login")!.handler(login, as("token_4"));
        expect((await wait()).structuredContent.state).toBe("pending");
      },
    );

    test.each([
      {
        name: "a permission the user can grant",
        createError: APIError.generate(
          403,
          { code: "insufficient_scope" },
          undefined,
          new Headers({
            "WWW-Authenticate":
              'Bearer error="insufficient_scope", scope="auth_connections:create"',
          }),
        ),
        message: "reconnecting this mcp server",
      },
      {
        name: "a temporary error",
        createError: new Error("upstream detail"),
        message: "could not start",
      },
    ])(
      "lets the agent offer another try after $name",
      async ({ createError, message }) => {
        const { tools } = setUp({
          entitlementsError: new Error("unavailable"),
          createError,
        });
        const opened = await tools
          .get("open_auth_login")!
          .handler(login, as("token_1"));
        await tools
          .get("begin_auth_login")!
          .handler(login, as("token_1"))
          .catch(() => {});
        const { tool, arguments: waitArguments } =
          opened.structuredContent.next_action;
        const ended = await tools
          .get(tool)!
          .handler({ ...waitArguments, wait_seconds: 0 }, as("token_1"));
        expect(ended.structuredContent.state).toBe("failed");
        expect(ended.structuredContent.start_failure.message).toContain(
          message,
        );
        expect(ended.structuredContent.start_failure.code).toBeUndefined();
        expect(ended.structuredContent.instruction).toContain("try again");
        expect(JSON.stringify(ended)).not.toContain("upstream detail");
      },
    );

    test("does not offer another try when login is denied after create", async () => {
      const { tools } = setUp({
        entitlementsError: forbidden("insufficient_scope"),
        loginError: forbidden("insufficient_scope"),
      });
      const opened = await tools
        .get("open_auth_login")!
        .handler(login, as("token_1"));
      await tools.get("begin_auth_login")!.handler(login, as("token_1"));
      const { tool, arguments: waitArguments } =
        opened.structuredContent.next_action;
      const ended = await tools
        .get(tool)!
        .handler({ ...waitArguments, wait_seconds: 0 }, as("token_1"));
      expect(ended.structuredContent.state).toBe("failed");
      expect(ended.structuredContent.start_failure.code).toBe(
        "insufficient_scope",
      );
      expect(ended.structuredContent.instruction).toContain("don't retry");
    });

    test("ends a wait that is already polling", async () => {
      const { tools } = setUp({
        entitlementsError: new Error("unavailable"),
        createError: forbidden("managed_auth_create_not_enabled"),
      });
      const opened = await tools
        .get("open_auth_login")!
        .handler(login, as("token_1"));
      const { tool, arguments: waitArguments } =
        opened.structuredContent.next_action;
      const waiting = tools.get(tool)!.handler(waitArguments, as("token_1"));
      await tools.get("begin_auth_login")!.handler(login, as("token_1"));
      expect((await waiting).structuredContent.state).toBe("failed");
    });

    test("keeps the panel and wait working when the store is down", async () => {
      loginFailureStoreDown = true;
      const { tools } = setUp({
        entitlementsError: new Error("unavailable"),
        createError: forbidden("managed_auth_create_not_enabled"),
      });
      const opened = await tools
        .get("open_auth_login")!
        .handler(login, as("token_1"));
      expect(opened.isError).toBeUndefined();
      const begun = await tools
        .get("begin_auth_login")!
        .handler(login, as("token_1"));
      expect(begun.content[0].text).toContain("credential from your vault");
      const { tool, arguments: waitArguments } =
        opened.structuredContent.next_action;
      const waited = await tools
        .get(tool)!
        .handler({ ...waitArguments, wait_seconds: 0 }, as("token_1"));
      expect(waited.structuredContent.state).toBe("pending");
    });
  });

  test("app-only tools fail closed on hosts without MCP Apps support", async () => {
    const { tools } = captureRegistration({ appsSupport: false });
    const result = await tools
      .get("begin_auth_login")!
      .handler(
        { mode: "reauth", connection_id: "conn_1" },
        projectScopedExtra("proj_test", "unused-api-key"),
      );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("mcp apps-capable hosts");
    expect(JSON.stringify(result)).not.toContain("handoff_code");
    expect(JSON.stringify(result)).not.toContain("hosted_url");
  });

  test.each(["legacy", "modern"])(
    "%s stateless requests pass the App gate",
    async (era) => {
      redisMarkerPresent = era === "legacy";
      let loginBody: unknown;
      kernelClientMock.factory = () => ({
        auth: {
          connections: {
            retrieve: async () => ({
              id: "conn_1",
              domain: "example.com",
              profile_name: "work",
              status: "AUTHENTICATED",
              flow_expires_at: "2026-01-01T00:00:00Z",
            }),
            login: async (_id: string, body: unknown) => {
              loginBody = body;
              return {
                id: "conn_1",
                flow_type: "REAUTH",
                flow_expires_at: "2099-01-01T00:00:00Z",
                hosted_url:
                  "https://managed-auth.onkernel.com/login/conn_1?code=handoff-secret",
                handoff_code: "handoff-secret",
              };
            },
            timeline: async () => ({ getPaginatedItems: () => [] }),
          },
        },
      });
      try {
        const { tools } = captureRegistration({ appsSupport: false });
        const browser = {
          challenge_handling: { enabled: false },
          proxy: { mode: "auto" },
        };
        const result = await tools.get("begin_auth_login")!.handler(
          { mode: "reauth", connection_id: "conn_1", browser },
          {
            ...projectScopedExtra("proj_test", "unused-api-key"),
            mcpReq: {
              signal: new AbortController().signal,
              envelope:
                era === "modern"
                  ? {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {
                        extensions: { "io.modelcontextprotocol/ui": {} },
                      },
                    }
                  : {},
            },
            http: {
              ...projectScopedExtra("proj_test", "unused-api-key").http,
              req: new Request("https://mcp.example.test/mcp", {
                headers:
                  era === "legacy"
                    ? {
                        "mcp-session-id": encodeSessionId({
                          sessionId: "mcp_session_apps",
                        }),
                      }
                    : {},
              }),
            },
          },
        );
        expect(result.isError).toBeUndefined();
        expect(loginBody).toMatchObject({ browser });
        expect(result.structuredContent.kind).toBe("kernel.managed_auth.begin");
        expect(result.structuredContent.next_action).toMatchObject({
          tool: "manage_auth_connections",
          arguments: {
            action: "wait",
            id: "conn_1",
            flow_checkpoint: expect.any(String),
            wait_seconds: 5,
          },
        });
        // Capability-bearing material stays in App-private channels only.
        expect(JSON.stringify(result.content)).not.toContain("handoff-secret");
      } finally {
        redisMarkerPresent = false;
        resetKernelClientFactory();
      }
    },
  );

  test("modern App execution cannot fall back to a legacy capability marker", async () => {
    redisMarkerPresent = true;
    try {
      const { tools } = captureRegistration({ appsSupport: true });
      const ctx = projectScopedExtra();
      const result = await tools.get("begin_auth_login")!.handler(
        { mode: "reauth", connection_id: "conn_1" },
        {
          ...ctx,
          http: {
            ...ctx.http,
            req: new Request("https://mcp.example.test/mcp", {
              headers: {
                "mcp-session-id": encodeSessionId({
                  sessionId: "mcp_session_apps",
                }),
              },
            }),
          },
          mcpReq: {
            ...ctx.mcpReq,
            envelope: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        },
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("mcp apps-capable hosts");
    } finally {
      redisMarkerPresent = false;
    }
  });

  test("detects MCP Apps declarations in initialize payloads", () => {
    expect(
      initializeDeclaresMcpApps({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: [MANAGED_AUTH_MIME_TYPE],
              },
            },
          },
          clientInfo: { name: "qa", version: "1" },
        },
      }),
    ).toBe(true);
    expect(
      initializeDeclaresMcpApps({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          capabilities: {
            extensions: { "io.modelcontextprotocol/ui": null },
          },
        },
      }),
    ).toBe(false);
    expect(
      initializeDeclaresMcpApps([
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            capabilities: {
              extensions: { "io.modelcontextprotocol/ui": {} },
            },
          },
        },
      ]),
    ).toBe(false);
    expect(
      initializeDeclaresMcpApps({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { capabilities: {} },
      }),
    ).toBe(false);
    expect(
      initializeDeclaresMcpApps({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "begin_auth_login",
          arguments: {
            capabilities: {
              extensions: { "io.modelcontextprotocol/ui": {} },
            },
          },
        },
      }),
    ).toBe(false);
    expect(initializeDeclaresMcpApps(null)).toBe(false);
    expect(initializeDeclaresMcpApps("not json")).toBe(false);
  });

  test("reauth launcher issues a signed server checkpoint, never a guessed flow type", async () => {
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          retrieve: async () => ({
            id: "conn_1",
            domain: "example.com",
            profile_name: "work",
            status: "AUTHENTICATED",
            flow_status: "SUCCESS",
            flow_type: "LOGIN",
            flow_expires_at: "2026-01-01T00:00:00Z",
          }),
          timeline: async () => ({
            getPaginatedItems: () => [
              {
                id: "flow_old",
                type: "login",
                status: "SUCCESS",
                timestamp: "2026-01-01T00:00:00Z",
              },
            ],
          }),
        },
      },
    });
    try {
      const { tools } = captureRegistration();
      const result = await tools
        .get("open_auth_login")!
        .handler(
          { mode: "reauth", connection_id: "conn_1" },
          projectScopedExtra("proj_test", "unused-api-key"),
        );
      const args = result.structuredContent.next_action.arguments;
      expect(args).toMatchObject({
        action: "wait",
        id: "conn_1",
        wait_seconds: 25,
      });
      expect(args.flow_checkpoint).toEqual(expect.any(String));
      expect(verifyAuthFlowCheckpoint(args.flow_checkpoint)).toEqual({
        version: 1,
        connectionId: "conn_1",
        kind: "after",
        eventId: "flow_old",
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain(
        "required_flow_type",
      );
    } finally {
      resetKernelClientFactory();
    }
  });

  test("reauth launcher preserves an explicitly empty timeline baseline", async () => {
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          retrieve: async () => ({
            id: "conn_1",
            domain: "example.com",
            profile_name: "work",
            status: "AUTHENTICATED",
            flow_status: "SUCCESS",
            flow_type: "LOGIN",
            flow_expires_at: null,
          }),
          timeline: async () => ({ getPaginatedItems: () => [] }),
        },
      },
    });
    try {
      const { tools } = captureRegistration();
      const result = await tools
        .get("open_auth_login")!
        .handler(
          { mode: "reauth", connection_id: "conn_1" },
          projectScopedExtra("proj_test", "unused-api-key"),
        );
      const token =
        result.structuredContent.next_action.arguments.flow_checkpoint;
      expect(verifyAuthFlowCheckpoint(token)).toEqual({
        version: 1,
        connectionId: "conn_1",
        kind: "after",
        eventId: null,
      });
    } finally {
      resetKernelClientFactory();
    }
  });

  test("reauth launcher identifies an already-live flow", async () => {
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          retrieve: async () => ({
            id: "conn_1",
            domain: "example.com",
            profile_name: "work",
            status: "AUTHENTICATED",
            flow_status: "IN_PROGRESS",
            flow_type: "REAUTH",
            flow_expires_at: "2099-01-01T00:00:00Z",
          }),
          timeline: async () => ({
            getPaginatedItems: () => [
              {
                id: "flow_live",
                type: "reauth",
                status: "IN_PROGRESS",
                timestamp: "2026-01-01T00:00:00Z",
              },
            ],
          }),
        },
      },
    });
    try {
      const { tools } = captureRegistration();
      const result = await tools
        .get("open_auth_login")!
        .handler(
          { mode: "reauth", connection_id: "conn_1" },
          projectScopedExtra("proj_test", "unused-api-key"),
        );
      const token =
        result.structuredContent.next_action.arguments.flow_checkpoint;
      expect(verifyAuthFlowCheckpoint(token)).toEqual({
        version: 1,
        connectionId: "conn_1",
        kind: "event",
        eventId: "flow_live",
      });
    } finally {
      resetKernelClientFactory();
    }
  });

  test("bundle is self-contained and has no hosted iframe", () => {
    expect(MANAGED_AUTH_APP_HTML.length).toBeGreaterThan(100_000);
    expect(MANAGED_AUTH_APP_HTML).not.toContain("<iframe");
    expect(MANAGED_AUTH_APP_HTML).not.toContain(
      "managed-auth.onkernel.com/login",
    );
    expect(MANAGED_AUTH_APP_HTML).not.toContain("Preparing secure login");
    expect(MANAGED_AUTH_APP_HTML).not.toContain("kernel-app-loading");
    expect(MANAGED_AUTH_APP_HTML).toContain("MutationObserver");
    expect(MANAGED_AUTH_APP_HTML).toContain("preventScroll");
    expect(MANAGED_AUTH_APP_HTML).toContain("interaction_id");
    expect(MANAGED_AUTH_APP_HTML).toContain("field_values");
    expect(MANAGED_AUTH_APP_HTML).toContain("selected_choice_id");
    expect(MANAGED_AUTH_APP_HTML).toContain(
      'input:not([type="hidden"]):not([type="submit"])',
    );
  });

  test("terminal model context excludes internal identifiers and never writes the prompt", () => {
    expect(MANAGED_AUTH_APP_HTML).toContain("profile_name");
    expect(MANAGED_AUTH_APP_HTML).toContain("record_session");
    expect(MANAGED_AUTH_APP_HTML).toContain("browser_telemetry");
    expect(MANAGED_AUTH_APP_HTML).toContain("region");
    expect(MANAGED_AUTH_APP_HTML).toContain("manage_auth_connections");
    expect(MANAGED_AUTH_APP_HTML).not.toContain("flow_wait_started_at");
    expect(MANAGED_AUTH_APP_HTML).toContain(
      "Connection status saved for Claude",
    );
    expect(MANAGED_AUTH_APP_HTML).toContain("Close panel");
    // The App polls the shared wait action; the deleted duplicate status tool
    // is gone from the bundle.
    expect(MANAGED_AUTH_APP_HTML).not.toContain("get_auth_login_status");
    expect(MANAGED_AUTH_APP_HTML).not.toContain('sendRequest("ui/message"');
    expect(MANAGED_AUTH_APP_HTML).not.toContain("Agent notified");
    expect(MANAGED_AUTH_APP_HTML).not.toContain("Continue agent");
    expect(MANAGED_AUTH_APP_HTML).not.toContain("connectionId");
    expect(MANAGED_AUTH_APP_HTML).not.toContain("claimedOutcome");
    expect(MANAGED_AUTH_APP_HTML).not.toContain("resumeId");
  });
});
