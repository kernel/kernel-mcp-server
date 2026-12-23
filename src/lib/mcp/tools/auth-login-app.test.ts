import { describe, expect, mock, test } from "bun:test";
import { encodeSessionId } from "@posthog/mcp";
import type { McpServer } from "@modelcontextprotocol/server";
import { MANAGED_AUTH_APP_HTML } from "@/lib/mcp/apps/generated/managed-auth-app";
import { projectScopedExtra } from "@/lib/mcp/auth-context.test-fixtures";
import {
  kernelClientMock,
  resetKernelClientFactory,
} from "@/lib/mcp/kernel-client.test-fixtures";
import { verifyAuthFlowCheckpoint } from "@/lib/mcp/tools/managed-auth-checkpoint";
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
mock.module("@/lib/redis", () => ({
  hasMcpAppsClient: async () => redisMarkerPresent,
  markMcpAppsClient: async () => {},
}));
type ToolRegistration = {
  config: Record<string, any>;
  handler: (params: any, extra: any) => Promise<any>;
};

function captureRegistration({ appsSupport = true } = {}) {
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
