import { describe, expect, setSystemTime, test } from "bun:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { PostHog } from "posthog-node";
import {
  encodeSessionId,
  MCP_SESSION_HEADER,
  PostHogMCPAnalyticsEvent,
  PostHogMCPAnalyticsProperty,
  type McpAnalytics,
} from "@posthog/mcp";
import {
  captureMcpConnectionScopeFailure,
  captureMcpFeedback,
  captureMissingCapabilityReport,
  captureOAuthTokenExchange,
  clientCapabilityAnalyticsFromInitialize,
  enrichMcpAnalyticsEvent,
  instrumentMcpAnalytics,
  intentFromContextArgument,
  MCP_CAPABILITY_REQUESTED_EVENT,
  MCP_CLIENT_ELICITATION_MODE_PROPERTY,
  MCP_CLIENT_SUPPORTS_APPS_PROPERTY,
  MCP_CLIENT_SUPPORTS_ENTERPRISE_AUTH_PROPERTY,
  MCP_CLIENT_SUPPORTS_EVENTS_PROPERTY,
  MCP_CLIENT_SUPPORTS_OAUTH_CLIENT_CREDENTIALS_PROPERTY,
  MCP_CLIENT_SUPPORTS_SAMPLING_PROPERTY,
  MCP_CLIENT_SUPPORTS_SAMPLING_TOOLS_PROPERTY,
  MCP_CLIENT_SUPPORTS_TASKS_PROPERTY,
  MCP_CONNECTION_SCOPE_FAILURE_EVENT,
  MCP_FEEDBACK_SUBMITTED_EVENT,
  MCP_USED_PROJECT_ID_PROPERTY,
  MCP_USED_PROJECT_PROPERTY,
  MCP_DEPRECATED_PARAMS_PROPERTY,
  MCP_REMOVED_PARAMS_PROPERTY,
  OAUTH_TOKEN_EXCHANGE_EVENT,
  sanitizeMcpAnalyticsEvent,
  UNREGISTERED_RESOURCE_NAME,
} from "@/lib/mcp/analytics";
import { connectTestMcp, toolResultJSON } from "@/lib/mcp/mcp-test-fixtures";
import { MANAGED_AUTH_RESOURCE_URI } from "@/lib/mcp/tools/auth-login-app";
import { KERNEL_FEEDBACK_TOOL_NAME } from "@/lib/mcp/tools/feedback";
import { registerMcpCapabilities } from "@/lib/mcp/register";
import { z } from "zod";

const privateContextProperty = "__mcp_connection_analytics_context";

function initialize(capabilities: Record<string, unknown>) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities,
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  };
}

describe("clientCapabilityAnalyticsFromInitialize", () => {
  test("records unsupported capabilities as explicit false values", () => {
    expect(clientCapabilityAnalyticsFromInitialize(initialize({}))).toEqual({
      [MCP_CLIENT_SUPPORTS_SAMPLING_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_SAMPLING_TOOLS_PROPERTY]: false,
      [MCP_CLIENT_ELICITATION_MODE_PROPERTY]: "none",
      [MCP_CLIENT_SUPPORTS_APPS_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_TASKS_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_OAUTH_CLIENT_CREDENTIALS_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_ENTERPRISE_AUTH_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_EVENTS_PROPERTY]: false,
    });
  });

  test("reduces standard capabilities and allowlisted extensions", () => {
    const result = clientCapabilityAnalyticsFromInitialize(
      initialize({
        sampling: { tools: {} },
        elicitation: {},
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: ["text/html"] },
          "io.modelcontextprotocol/tasks": {},
          "io.modelcontextprotocol/oauth-client-credentials": {},
          "io.modelcontextprotocol/enterprise-managed-authorization": {},
          "io.modelcontextprotocol/events": {},
          "com.example/private-extension": { secret: "do-not-capture" },
        },
      }),
    );

    expect(result).toEqual({
      [MCP_CLIENT_SUPPORTS_SAMPLING_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_SAMPLING_TOOLS_PROPERTY]: true,
      [MCP_CLIENT_ELICITATION_MODE_PROPERTY]: "form",
      [MCP_CLIENT_SUPPORTS_APPS_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_TASKS_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_OAUTH_CLIENT_CREDENTIALS_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_ENTERPRISE_AUTH_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_EVENTS_PROPERTY]: true,
    });
    expect(JSON.stringify(result)).not.toContain("private-extension");
    expect(JSON.stringify(result)).not.toContain("do-not-capture");
  });

  test("rejects malformed capability and extension declarations", () => {
    const result = clientCapabilityAnalyticsFromInitialize(
      initialize({
        sampling: { tools: null },
        elicitation: { url: null },
        tasks: false,
        extensions: {
          "io.modelcontextprotocol/ui": null,
          "io.modelcontextprotocol/tasks": false,
          "io.modelcontextprotocol/oauth-client-credentials": "enabled",
          "io.modelcontextprotocol/enterprise-managed-authorization": [],
          "io.modelcontextprotocol/events": null,
        },
      }),
    );

    expect(result).toEqual({
      [MCP_CLIENT_SUPPORTS_SAMPLING_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_SAMPLING_TOOLS_PROPERTY]: false,
      [MCP_CLIENT_ELICITATION_MODE_PROPERTY]: "none",
      [MCP_CLIENT_SUPPORTS_APPS_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_TASKS_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_OAUTH_CLIENT_CREDENTIALS_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_ENTERPRISE_AUTH_PROPERTY]: false,
      [MCP_CLIENT_SUPPORTS_EVENTS_PROPERTY]: false,
    });
  });

  test("distinguishes URL-only, form-and-URL, and legacy task support", () => {
    const urlOnly = clientCapabilityAnalyticsFromInitialize(
      initialize({ elicitation: { url: {} } }),
    );
    const formAndUrl = clientCapabilityAnalyticsFromInitialize(
      initialize({ elicitation: { form: {}, url: {} }, tasks: {} }),
    );

    expect(urlOnly?.[MCP_CLIENT_ELICITATION_MODE_PROPERTY]).toBe("url");
    expect(formAndUrl?.[MCP_CLIENT_ELICITATION_MODE_PROPERTY]).toBe(
      "form_and_url",
    );
    expect(formAndUrl?.[MCP_CLIENT_SUPPORTS_TASKS_PROPERTY]).toBe(true);
  });

  test("ignores non-initialize payloads", () => {
    expect(
      clientCapabilityAnalyticsFromInitialize({
        method: "tools/list",
        params: { capabilities: { sampling: {} } },
      }),
    ).toBeNull();
  });
});

function initializeEvent(
  sessionId: string,
  context: {
    authMethod: "api_key" | "oauth";
    credentialScope: "organization" | "project";
    connectionScope: "organization" | "project";
    scopeSource: "credential" | "server_pin";
    organizationId: string;
    userId: string | null;
  },
): {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
} {
  return {
    event: PostHogMCPAnalyticsEvent.Initialize,
    distinct_id: sessionId,
    properties: {
      [PostHogMCPAnalyticsProperty.SessionId]: sessionId,
      $process_person_profile: false,
      [privateContextProperty]: context,
    },
  };
}

describe("enrichMcpAnalyticsEvent", () => {
  test("keeps API-key connections anonymous and omits credential identity", () => {
    const event = initializeEvent("session_1", {
      authMethod: "api_key",
      credentialScope: "organization",
      connectionScope: "organization",
      scopeSource: "credential",
      organizationId: "org_123",
      userId: null,
    });

    enrichMcpAnalyticsEvent(event);

    expect(event.distinct_id).toBe("session_1");
    expect(event.properties.$process_person_profile).toBe(false);
    expect(event.properties.$groups).toEqual({ organization: "org_123" });
    expect(event.properties.$mcp_auth_method).toBe("api_key");
    expect(event.properties[privateContextProperty]).toBeUndefined();
  });

  test("preserves existing PostHog groups", () => {
    const event = initializeEvent("session_1", {
      authMethod: "api_key",
      credentialScope: "organization",
      connectionScope: "organization",
      scopeSource: "credential",
      organizationId: "org_123",
      userId: null,
    });
    event.properties.$groups = { client: "client_123" };

    enrichMcpAnalyticsEvent(event);

    expect(event.properties.$groups).toEqual({
      client: "client_123",
      organization: "org_123",
    });
  });

  test("uses canonical Kernel user identity only for OAuth", () => {
    const event = initializeEvent("session_1", {
      authMethod: "oauth",
      credentialScope: "organization",
      connectionScope: "project",
      scopeSource: "server_pin",
      organizationId: "org_123",
      userId: "user_kernel_123",
    });

    enrichMcpAnalyticsEvent(event);

    expect(event.distinct_id).toBe("user_kernel_123");
    expect(event.properties.$process_person_profile).toBeUndefined();
    expect(event.properties.$mcp_credential_scope).toBe("organization");
    expect(event.properties.$mcp_connection_scope).toBe("project");
    expect(event.properties.$mcp_scope_source).toBe("server_pin");
  });

  test("deduplicates refreshes within a session and counts reconnects separately", () => {
    const context = {
      authMethod: "oauth" as const,
      credentialScope: "organization" as const,
      connectionScope: "organization" as const,
      scopeSource: "credential" as const,
      organizationId: "org_123",
      userId: "user_kernel_123",
    };
    const beforeRefresh = initializeEvent("session_1", context);
    const afterRefresh = initializeEvent("session_1", context);
    const reconnect = initializeEvent("session_2", context);

    enrichMcpAnalyticsEvent(beforeRefresh);
    enrichMcpAnalyticsEvent(afterRefresh);
    enrichMcpAnalyticsEvent(reconnect);

    expect(beforeRefresh.properties.$insert_id).toBe(
      afterRefresh.properties.$insert_id,
    );
    expect(reconnect.properties.$insert_id).not.toBe(
      beforeRefresh.properties.$insert_id,
    );
  });

  test("passes through events without properties", () => {
    const event = {
      event: PostHogMCPAnalyticsEvent.Initialize,
      distinct_id: "session_1",
    };

    expect(enrichMcpAnalyticsEvent(event)).toBe(event);
  });

  test("does not add connection properties to other MCP events", () => {
    const event: {
      event: string;
      distinct_id: string;
      properties: Record<string, unknown>;
    } = {
      event: PostHogMCPAnalyticsEvent.ToolCall,
      distinct_id: "session_1",
      properties: {
        [PostHogMCPAnalyticsProperty.SessionId]: "session_1",
        [privateContextProperty]: {
          authMethod: "oauth",
          credentialScope: "organization",
          connectionScope: "organization",
          scopeSource: "credential",
          organizationId: "org_123",
          userId: "user_kernel_123",
        },
      },
    };

    enrichMcpAnalyticsEvent(event);

    expect(event.distinct_id).toBe("session_1");
    expect(event.properties.$mcp_auth_method).toBeUndefined();
    expect(event.properties[privateContextProperty]).toBeUndefined();
  });
});

type CaptureEvent = {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
  timestamp: string;
  type: "capture";
};

function toolCallEvent(properties: Record<string, unknown> = {}): CaptureEvent {
  return {
    event: PostHogMCPAnalyticsEvent.ToolCall,
    distinct_id: "ses_123",
    properties: {
      [PostHogMCPAnalyticsProperty.SessionId]: "ses_123",
      [PostHogMCPAnalyticsProperty.ToolName]: "manage_browsers",
      ...properties,
    },
    timestamp: new Date(0).toISOString(),
    type: "capture",
  };
}

describe("intentFromContextArgument", () => {
  test("returns the trimmed context argument", () => {
    expect(
      intentFromContextArgument({
        params: {
          name: "manage_browsers",
          arguments: { action: "list", context: "  Listing live browsers.  " },
        },
      }),
    ).toBe("Listing live browsers.");
  });

  test("returns undefined when context is missing, blank, or not a string", () => {
    expect(intentFromContextArgument({})).toBeUndefined();
    expect(intentFromContextArgument({ params: {} })).toBeUndefined();
    expect(
      intentFromContextArgument({ params: { arguments: { action: "list" } } }),
    ).toBeUndefined();
    expect(
      intentFromContextArgument({ params: { arguments: { context: "" } } }),
    ).toBeUndefined();
    expect(
      intentFromContextArgument({ params: { arguments: { context: "  \n" } } }),
    ).toBeUndefined();
    expect(
      intentFromContextArgument({ params: { arguments: { context: 42 } } }),
    ).toBeUndefined();
    expect(
      intentFromContextArgument({
        params: { arguments: { context: { summary: "object" } } },
      }),
    ).toBeUndefined();
  });
});

describe("sanitizeMcpAnalyticsEvent", () => {
  test("keeps $groups so every event carries org attribution", async () => {
    const event = toolCallEvent({ $groups: { organization: "org_123" } });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties.$groups).toEqual({ organization: "org_123" });
  });

  test("drops call payloads and error text, keeps call metadata", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Parameters]: { stealth: true },
      [PostHogMCPAnalyticsProperty.Response]: { result: "secret" },
      [PostHogMCPAnalyticsProperty.ErrorMessage]: "upstream said no",
      [PostHogMCPAnalyticsProperty.DurationMs]: 42,
      [PostHogMCPAnalyticsProperty.IsError]: false,
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(
      result?.properties[PostHogMCPAnalyticsProperty.Parameters],
    ).toBeUndefined();
    expect(
      result?.properties[PostHogMCPAnalyticsProperty.Response],
    ).toBeUndefined();
    expect(
      result?.properties[PostHogMCPAnalyticsProperty.ErrorMessage],
    ).toBeUndefined();
    expect(result?.properties[PostHogMCPAnalyticsProperty.DurationMs]).toBe(42);
    expect(result?.properties[PostHogMCPAnalyticsProperty.IsError]).toBe(false);
  });

  test("drops vault specs, aliases, provider actions, and error bodies", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.ToolName]: "manage_vault_cards",
      [PostHogMCPAnalyticsProperty.Parameters]: {
        spec: { metadata: { order: "private-order" } },
      },
      [PostHogMCPAnalyticsProperty.Response]: {
        state: { aliases: { number: "private-alias" } },
        action: { url: "https://provider.example/approve?code=private-code" },
      },
      [PostHogMCPAnalyticsProperty.ErrorMessage]: "private-provider-body",
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(JSON.stringify(result)).not.toContain("private-");
    expect(result?.properties[PostHogMCPAnalyticsProperty.ToolName]).toBe(
      "manage_vault_cards",
    );
  });

  test("drops $set so no person properties can flow", async () => {
    const event = toolCallEvent({ $set: { email: "agent@example.com" } });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties.$set).toBeUndefined();
  });

  test("redacts identifiable values from analytics text", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Intent]:
        "Checking /tmp/private/cart.json on shop.example.com at 192.0.2.1 for buyer@example.com using https://shop.example.com/cart and key sk_abc123DEF456",
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    const intent = result?.properties[
      PostHogMCPAnalyticsProperty.Intent
    ] as string;
    expect(intent).toContain("[url]");
    expect(intent).toContain("[email]");
    expect(intent).toContain("[token]");
    expect(intent).toContain("[domain]");
    expect(intent).toContain("[ip]");
    expect(intent).toContain("[path]");
    expect(intent).not.toContain("buyer@example.com");
    expect(intent).not.toContain("sk_abc123DEF456");
    expect(intent).not.toContain("shop.example.com");
    expect(intent).not.toContain("192.0.2.1");
    expect(intent).not.toContain("/tmp/private/cart.json");
  });

  test("redacts compressed and digit-only IPv6 addresses", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Intent]:
        "Checking 2001:4860:4860::8888, fe80::1, and ::1 at 12:30:45.",
    });

    const result = await sanitizeMcpAnalyticsEvent(event);
    const intent = result?.properties[
      PostHogMCPAnalyticsProperty.Intent
    ] as string;

    expect(intent.match(/\[ip\]/g)).toHaveLength(3);
    expect(intent).toContain("12:30:45");
    expect(intent).not.toContain("2001:4860:4860::8888");
    expect(intent).not.toContain("fe80::1");
    expect(intent).not.toContain("::1");
  });

  test("deletes non-string intents", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Intent]: { goal: "payload" },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(
      result?.properties[PostHogMCPAnalyticsProperty.Intent],
    ).toBeUndefined();
  });

  test("drops capability reports that carry no usable context", async () => {
    const event = toolCallEvent({});
    event.event = PostHogMCPAnalyticsEvent.MissingCapability;

    expect(await sanitizeMcpAnalyticsEvent(event)).toBeNull();
  });

  test("keeps capability reports with a sanitized context", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Intent]:
        "Wanted to fan one automation out over many sessions at once.",
    });
    event.event = PostHogMCPAnalyticsEvent.MissingCapability;

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result).not.toBeNull();
    expect(result?.properties[PostHogMCPAnalyticsProperty.Intent]).toBe(
      "Wanted to fan one automation out over many sessions at once.",
    );
  });

  test("drops $exception events", async () => {
    const event = toolCallEvent({});
    event.event = PostHogMCPAnalyticsEvent.Exception;

    expect(await sanitizeMcpAnalyticsEvent(event)).toBeNull();
  });

  test("records which project selector was passed without the value", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Parameters]: {
        request: {
          params: {
            arguments: {
              action: "list",
              project_id: "proj_secret",
              project: "billing",
            },
          },
        },
      },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties[MCP_USED_PROJECT_ID_PROPERTY]).toBe(true);
    expect(result?.properties[MCP_USED_PROJECT_PROPERTY]).toBe(true);
    expect(
      result?.properties[PostHogMCPAnalyticsProperty.Parameters],
    ).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("proj_secret");
    expect(JSON.stringify(result)).not.toContain("billing");
  });

  test("marks deprecated project_id usage when only that param is set", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Parameters]: {
        request: {
          params: { arguments: { project_id: "proj_123" } },
        },
      },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties[MCP_USED_PROJECT_ID_PROPERTY]).toBe(true);
    expect(result?.properties[MCP_USED_PROJECT_PROPERTY]).toBe(false);
  });

  test("marks project usage when only the new param is set", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.Parameters]: {
        request: {
          params: { arguments: { project: "my-project" } },
        },
      },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties[MCP_USED_PROJECT_ID_PROPERTY]).toBe(false);
    expect(result?.properties[MCP_USED_PROJECT_PROPERTY]).toBe(true);
  });

  test("lists deprecated parameter names a tool call used, without values", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.ToolName]: "manage_browsers",
      [PostHogMCPAnalyticsProperty.Parameters]: {
        request: {
          params: {
            arguments: {
              action: "update",
              session_id: "brr_123",
              proxy_id: "prx_secret",
              disable_default_proxy: false,
              clear_proxy: false,
            },
          },
        },
      },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties[MCP_DEPRECATED_PARAMS_PROPERTY]).toEqual([
      "proxy_id",
      "disable_default_proxy",
    ]);
    expect(result?.properties[MCP_REMOVED_PARAMS_PROPERTY]).toEqual([
      "clear_proxy",
    ]);
    expect(JSON.stringify(result)).not.toContain("prx_secret");
  });

  test("records empty deprecated and removed parameter lists for current inputs only", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.ToolName]: "manage_browsers",
      [PostHogMCPAnalyticsProperty.Parameters]: {
        request: {
          params: {
            arguments: { action: "create", proxy: { name: "residential" } },
          },
        },
      },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties[MCP_DEPRECATED_PARAMS_PROPERTY]).toEqual([]);
    expect(result?.properties[MCP_REMOVED_PARAMS_PROPERTY]).toEqual([]);
  });

  test("records removed parameter names for a tool with no deprecated inputs left", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.ToolName]: "manage_proxies",
      [PostHogMCPAnalyticsProperty.Parameters]: {
        request: {
          params: {
            arguments: { action: "create", type: "isp", country: "US" },
          },
        },
      },
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties).not.toHaveProperty(
      MCP_DEPRECATED_PARAMS_PROPERTY,
    );
    expect(result?.properties[MCP_REMOVED_PARAMS_PROPERTY]).toEqual([
      "country",
    ]);
  });

  test("omits the deprecated parameter list for tools without deprecated inputs", async () => {
    const event = toolCallEvent({
      [PostHogMCPAnalyticsProperty.ToolName]: "computer_action",
    });

    const result = await sanitizeMcpAnalyticsEvent(event);

    expect(result?.properties).not.toHaveProperty(
      MCP_DEPRECATED_PARAMS_PROPERTY,
    );
    expect(result?.properties).not.toHaveProperty(MCP_REMOVED_PARAMS_PROPERTY);
  });

  test("records false/false when a tool call omits both project selectors", async () => {
    const result = await sanitizeMcpAnalyticsEvent(toolCallEvent());

    expect(result?.properties[MCP_USED_PROJECT_ID_PROPERTY]).toBe(false);
    expect(result?.properties[MCP_USED_PROJECT_PROPERTY]).toBe(false);
  });
});

describe("captureOAuthTokenExchange", () => {
  test("captures only bounded outcome metadata", () => {
    const captured: unknown[] = [];
    const fakePosthog = {
      capture: (event: unknown) => captured.push(event),
    } as unknown as PostHog;

    captureOAuthTokenExchange(
      {
        grantType: "refresh_token",
        clientType: "kernel_cli",
        accessScope: "project",
        stage: "complete",
        outcome: "success",
        statusCode: 200,
        durationMs: 42,
      },
      fakePosthog,
    );

    expect(captured).toEqual([
      {
        distinctId: "oauth-token-exchange",
        event: OAUTH_TOKEN_EXCHANGE_EVENT,
        properties: {
          $process_person_profile: false,
          oauth_grant_type: "refresh_token",
          oauth_client_type: "kernel_cli",
          oauth_access_scope: "project",
          oauth_stage: "complete",
          oauth_outcome: "success",
          oauth_error_code: undefined,
          http_status_code: 200,
          duration_ms: 42,
        },
      },
    ]);
    expect(JSON.stringify(captured)).not.toContain("access_token");
    expect(JSON.stringify(captured)).not.toContain("refresh_token_hash");
    expect(JSON.stringify(captured)).not.toContain("code_verifier");
  });

  test("maps client and provider failure fields onto their PostHog keys", () => {
    const captured: unknown[] = [];
    const fakePosthog = {
      capture: (event: unknown) => captured.push(event),
    } as unknown as PostHog;

    captureOAuthTokenExchange(
      {
        grantType: "authorization_code",
        clientType: "registered_client",
        clientId: "client_1",
        accessScope: "organization",
        stage: "provider_exchange",
        outcome: "error",
        errorCode: "invalid_grant",
        providerStatusCode: 400,
        providerErrorCode: "invalid_grant",
        statusCode: 400,
        durationMs: 17,
      },
      fakePosthog,
    );

    const properties = (captured[0] as { properties: Record<string, unknown> })
      .properties;

    expect(properties.oauth_client_id).toBe("client_1");
    expect(properties.oauth_provider_status_code).toBe(400);
    expect(properties.oauth_provider_error_code).toBe("invalid_grant");
  });
});

describe("captureMcpConnectionScopeFailure", () => {
  test("records the outcome without the credential it was resolving", () => {
    const captured: unknown[] = [];
    const fakePosthog = {
      capture: (event: unknown) => captured.push(event),
    } as unknown as PostHog;

    captureMcpConnectionScopeFailure(
      {
        stage: "scope",
        outcome: "rejected",
        credentialType: "api_key",
        upstreamStatusCode: 403,
        responseStatusCode: 403,
      },
      fakePosthog,
    );

    expect(captured).toEqual([
      {
        distinctId: "mcp-connection-scope",
        event: MCP_CONNECTION_SCOPE_FAILURE_EVENT,
        properties: {
          $process_person_profile: false,
          connection_failure_stage: "scope",
          connection_scope_outcome: "rejected",
          connection_credential_type: "api_key",
          upstream_status_code: 403,
          response_status_code: 403,
        },
      },
    ]);
  });

  test("is a no-op without a configured client", () => {
    expect(() =>
      captureMcpConnectionScopeFailure(
        { stage: "scope", outcome: "unavailable", credentialType: "oauth" },
        null,
      ),
    ).not.toThrow();
  });
});

describe("captureMissingCapabilityReport", () => {
  test("routes structured Kernel demand and redacts sensitive text", async () => {
    const captured: unknown[] = [];
    const analytics = {
      capture: async (event: unknown) => {
        captured.push(event);
      },
    } as McpAnalytics;

    await captureMissingCapabilityReport(
      {
        context:
          "Uploading /tmp/private/image.png to files.example.com requires a browser filesystem transfer capability.",
        gap_reason: "kernel_capability_missing",
        capability_area: "browser_files",
        capability: "browser filesystem upload",
        requested_action: "transfer",
        task_outcome: "blocked",
        tools_checked: ["manage_browsers"],
      },
      {
        http: {
          authInfo: {
            extra: {
              connectionContext: {
                scope: { organizationId: "org_analytics" },
              },
            },
          },
        },
      },
      analytics,
    );

    expect(captured).toEqual([
      {
        event: MCP_CAPABILITY_REQUESTED_EVENT,
        properties: expect.objectContaining({
          $groups: { organization: "org_analytics" },
          [PostHogMCPAnalyticsProperty.Intent]:
            "Uploading [path] to [domain] requires a browser filesystem transfer capability.",
          missing_capability_gap_reason: "kernel_capability_missing",
          missing_capability_destination: "kernel_product_demand",
          missing_capability_area: "browser_files",
          missing_capability_name: "browser filesystem upload",
          missing_capability_requested_action: "transfer",
          missing_capability_task_outcome: "blocked",
          missing_capability_tools_checked: ["manage_browsers"],
          missing_capability_privacy_redacted: true,
        }),
      },
    ]);
  });
});

describe("captureMcpFeedback", () => {
  test("routes redacted feedback through contextual MCP analytics", async () => {
    const captured: unknown[] = [];
    const analytics = {
      capture: async (event: unknown) => {
        captured.push(event);
      },
    } as McpAnalytics;

    await captureMcpFeedback(
      {
        summary: "Browser timeout guidance was unclear",
        feedback_type: "product",
        sentiment: "mixed",
        product_area: "browsers",
        task_completed: true,
        tools_used: ["manage_browsers"],
        friction_points: "- The response did not say when to retry.",
        suggested_improvement: "Include a retry interval in the response.",
        details:
          "The error linked to https://example.com/support for user@example.com.",
      },
      {
        http: {
          authInfo: {
            extra: {
              connectionContext: {
                scope: { organizationId: "org_analytics" },
              },
            },
          },
        },
      },
      analytics,
    );

    expect(captured).toEqual([
      {
        event: MCP_FEEDBACK_SUBMITTED_EVENT,
        properties: expect.objectContaining({
          $groups: { organization: "org_analytics" },
          feedback_summary: "Browser timeout guidance was unclear",
          feedback_type: "product",
          feedback_sentiment: "mixed",
          feedback_product_area: "browsers",
          feedback_destination: "product_feedback",
          feedback_category: undefined,
          feedback_task_outcome: "completed",
          feedback_task_completed: true,
          feedback_privacy_redacted: true,
          feedback_tools_used: ["manage_browsers"],
          feedback_friction_points: "- The response did not say when to retry.",
          feedback_suggested_improvement:
            "Include a retry interval in the response.",
          feedback_user_request: undefined,
          feedback_details: "The error linked to [url] for [email]",
        }),
      },
    ]);
  });

  test("routes product feedback without an area as unclassified before praise", async () => {
    const captured: { properties: Record<string, unknown> }[] = [];
    const analytics = {
      capture: async (event: { properties: Record<string, unknown> }) => {
        captured.push(event);
      },
    } as McpAnalytics;

    for (const summary of ["功能无法使用", "設定を保存できない"]) {
      await captureMcpFeedback(
        {
          summary,
          feedback_type: "product",
          sentiment: "positive",
          task_outcome: "unknown",
        },
        {},
        analytics,
      );
    }

    expect(
      captured.map(({ properties }) => properties.feedback_destination),
    ).toEqual(["product_unclassified", "product_unclassified"]);
    expect(captured[0]?.properties.feedback_dedupe_key).not.toBe(
      captured[1]?.properties.feedback_dedupe_key,
    );
  });

  test("routes structured site-compatibility feedback to config registry prioritization", async () => {
    const captured: unknown[] = [];
    const analytics = {
      capture: async (event: unknown) => {
        captured.push(event);
      },
    } as McpAnalytics;

    await captureMcpFeedback(
      {
        summary: "Stealth sessions were consistently blocked",
        feedback_type: "site_compatibility",
        sentiment: "negative",
        task_completed: false,
        tools_used: ["manage_browsers", "execute_playwright_code"],
        site_compatibility: {
          registrable_domain: "example.com",
          observed_outcome: "blocked",
          access_provider: "Akamai Bot Manager",
          challenge_type: "verification_prompt",
          compatibility_mode: "enabled",
          proxy_type: "isp",
          region: "us-east",
          browser_version: "152.0.7977.42",
          browser_image_version: "2026.09.14",
          reproducibility: "consistent",
          browser_session_id: "session_123",
        },
      },
      {
        http: {
          authInfo: {
            extra: {
              connectionContext: {
                scope: { organizationId: "org_analytics" },
              },
            },
          },
        },
      },
      analytics,
    );

    expect(captured).toEqual([
      {
        event: MCP_FEEDBACK_SUBMITTED_EVENT,
        properties: expect.objectContaining({
          $groups: { organization: "org_analytics" },
          feedback_type: "bot_detection",
          feedback_destination: "config_registry_prioritization",
          feedback_bot_detection_registrable_domain: "example.com",
          feedback_bot_detection_observed_outcome: "blocked",
          feedback_bot_detection_suspected_vendor: "Akamai Bot Manager",
          feedback_bot_detection_challenge_type: "captcha",
          feedback_bot_detection_stealth: "enabled",
          feedback_bot_detection_proxy_type: "isp",
          feedback_bot_detection_region: "us-east",
          feedback_bot_detection_browser_version: "152.0.7977.42",
          feedback_bot_detection_browser_image_version: "2026.09.14",
          feedback_bot_detection_reproducibility: "consistent",
          feedback_bot_detection_browser_session_id: "session_123",
        }),
      },
    ]);
  });

  test("separates lookup feedback by outcome and applied configuration", async () => {
    const captured: { properties: Record<string, unknown> }[] = [];
    const analytics = {
      capture: async (event: { properties: Record<string, unknown> }) => {
        captured.push(event);
      },
    } as McpAnalytics;
    const base = {
      summary: "The lookup recommendation was tested",
      feedback_type: "config_registry" as const,
      sentiment: "mixed" as const,
      task_completed: false,
      site_compatibility: {
        registrable_domain: "example.com",
        observed_outcome: "blocked" as const,
        reproducibility: "consistent" as const,
        browser_session_id: "session_lookup",
      },
      config_registry: {
        request_method: "lookup" as const,
        recommendation_match_scope: "exact" as const,
        recommendation_verification: "verified" as const,
        recommendation_evidence: {
          sample_size: 5,
          success_rate: 1,
          last_verified_at: "2026-09-13T12:00:00Z",
        },
        applied_browser: {
          stealth: true,
          headless: false,
          gpu: false,
          viewport: { width: 1920, height: 1080 },
        },
        applied_proxy: { mode: "direct" as const },
      },
    };

    await captureMcpFeedback(base, {}, analytics);
    await captureMcpFeedback(
      {
        ...base,
        site_compatibility: {
          ...base.site_compatibility,
          observed_outcome: "passed",
        },
      },
      {},
      analytics,
    );
    await captureMcpFeedback(
      {
        ...base,
        site_compatibility: {
          ...base.site_compatibility,
          observed_outcome: "passed",
        },
        config_registry: {
          ...base.config_registry,
          applied_browser: {
            ...base.config_registry.applied_browser,
            headless: true,
          },
        },
      },
      {},
      analytics,
    );

    const dedupeKeys = captured.map(
      ({ properties }) => properties.feedback_dedupe_key,
    );
    expect(new Set(dedupeKeys).size).toBe(3);
  });

  test("attributes config-registry feedback to the applied configuration", async () => {
    const captured: unknown[] = [];
    const analytics = {
      capture: async (event: unknown) => {
        captured.push(event);
      },
    } as McpAnalytics;

    await captureMcpFeedback(
      {
        summary: "The recommended configuration remained blocked",
        feedback_type: "config_registry",
        sentiment: "negative",
        task_completed: false,
        site_compatibility: {
          registrable_domain: "example.com",
          observed_outcome: "blocked",
          challenge_type: "access_denied",
          reproducibility: "consistent",
          browser_session_id: "session_456",
        },
        config_registry: {
          request_method: "resolve",
          analysis_id: "analysis_123",
          recommendation_match_scope: "exact",
          recommendation_verification: "verified",
          recommendation_evidence: {
            sample_size: 5,
            success_rate: 1,
            last_verified_at: "2026-09-13T12:00:00Z",
          },
          applied_browser: {
            stealth: true,
            headless: false,
            gpu: false,
            viewport: { width: 1920, height: 1080, refresh_rate: 25 },
          },
          applied_proxy: {
            mode: "managed",
            type: "residential",
            country: "US",
          },
        },
      },
      {
        http: {
          authInfo: {
            extra: {
              connectionContext: {
                scope: { organizationId: "org_analytics" },
              },
            },
          },
        },
      },
      analytics,
    );

    expect(captured).toEqual([
      {
        event: MCP_FEEDBACK_SUBMITTED_EVENT,
        properties: expect.objectContaining({
          $groups: { organization: "org_analytics" },
          feedback_type: "config_registry",
          feedback_destination: "config_registry_quality",
          feedback_bot_detection_registrable_domain: "example.com",
          feedback_bot_detection_observed_outcome: "blocked",
          feedback_config_registry_request_method: "resolve",
          feedback_config_registry_analysis_id: "analysis_123",
          feedback_config_registry_recommendation_match_scope: "exact",
          feedback_config_registry_recommendation_verification: "verified",
          feedback_config_registry_evidence_sample_size: 5,
          feedback_config_registry_evidence_success_rate: 1,
          feedback_config_registry_evidence_last_verified_at:
            "2026-09-13T12:00:00Z",
          feedback_config_registry_applied_config_key:
            "stealth-true|headless-false|gpu-false|viewport-1920x1080@25|proxy-managed-residential-US",
          feedback_config_registry_browser_stealth: true,
          feedback_config_registry_browser_headless: false,
          feedback_config_registry_browser_gpu: false,
          feedback_config_registry_viewport_width: 1920,
          feedback_config_registry_viewport_height: 1080,
          feedback_config_registry_viewport_refresh_rate: 25,
          feedback_config_registry_proxy_mode: "managed",
          feedback_config_registry_proxy_type: "residential",
          feedback_config_registry_proxy_country: "US",
          feedback_task_completed: false,
        }),
      },
    ]);
  });
});

describe("instrumentMcpAnalytics (SDK integration)", () => {
  const ORG = "org_integration";

  test("keeps analytics tool contracts stable", async () => {
    const disabled = await connectTestMcp((server) => {
      instrumentMcpAnalytics(server, null);
      registerMcpCapabilities(server, { mcpApps: true, vaults: true });
    }, {});
    const enabled = await connectTestMcp((server) => {
      instrumentMcpAnalytics(server, {
        capture: () => undefined,
      } as unknown as PostHog);
      registerMcpCapabilities(server, { mcpApps: true, vaults: true });
    }, {});

    try {
      const disabledTool = (await disabled.client.listTools()).tools.find(
        ({ name }) => name === KERNEL_FEEDBACK_TOOL_NAME,
      );
      const enabledTool = (await enabled.client.listTools()).tools.find(
        ({ name }) => name === KERNEL_FEEDBACK_TOOL_NAME,
      );
      expect(disabledTool).toBeDefined();
      expect(disabledTool?.inputSchema).toEqual(enabledTool?.inputSchema);
      expect(disabledTool?.inputSchema.required).toContain("context");
      const vaultTool = (await enabled.client.listTools()).tools.find(
        ({ name }) => name === "manage_vault_credentials",
      );
      expect(vaultTool?.inputSchema.properties).toHaveProperty("spec");
      const rejectedVaultInput = await enabled.client.callTool({
        name: "manage_vault_credentials",
        arguments: {
          action: "create",
          vault: "test",
          key: "test",
          spec: {
            fields: [
              {
                name: "password",
                type: "password",
                value: { private_key: "never-echo-this" },
              },
            ],
          },
        },
      });
      expect(rejectedVaultInput.isError).toBe(true);
      expect(JSON.stringify(rejectedVaultInput)).toContain(
        "invalid vault tool input",
      );
      expect(JSON.stringify(rejectedVaultInput)).not.toContain(
        "never-echo-this",
      );
      expect(JSON.stringify(rejectedVaultInput)).not.toContain("private_key");

      const missingCapabilityTool = (
        await enabled.client.listTools()
      ).tools.find(({ name }) => name === "get_more_tools");
      expect(missingCapabilityTool?.annotations?.readOnlyHint).toBe(false);
      expect(missingCapabilityTool?.annotations?.idempotentHint).toBe(false);
      expect(missingCapabilityTool?.description).toContain(
        "after checking the tool list",
      );
      expect(missingCapabilityTool?.description).toContain("site_tool_missing");
      expect(missingCapabilityTool?.description).toContain(
        "transient capacity failure",
      );
      expect(missingCapabilityTool?.description).toContain(
        "client permission restriction",
      );
      expect(missingCapabilityTool?.inputSchema.required).toEqual([
        "context",
        "gap_reason",
        "capability_area",
        "capability",
        "requested_action",
        "task_outcome",
      ]);
      const disabledMissingCapabilityTool = (
        await disabled.client.listTools()
      ).tools.find(({ name }) => name === "get_more_tools");
      expect(disabledMissingCapabilityTool?.inputSchema).toEqual(
        missingCapabilityTool?.inputSchema,
      );

      const legacyRequest = await enabled.client.callTool({
        name: "get_more_tools",
        arguments: {
          context:
            "Reporting a capability through the previous contract while refreshing the available tool definitions.",
        },
      });
      expect(legacyRequest.isError).not.toBe(true);
      expect(toolResultJSON(legacyRequest)).toMatchObject({
        recorded: false,
        status: "legacy_schema_refresh_required",
      });

      const unavailableRequest = await disabled.client.callTool({
        name: "get_more_tools",
        arguments: {
          context:
            "Transferring a binary into a browser requires a filesystem upload capability that no listed tool provides.",
          gap_reason: "kernel_capability_missing",
          capability_area: "browser_files",
          capability: "browser filesystem upload",
          requested_action: "transfer",
          task_outcome: "blocked",
          tools_checked: ["manage_browsers"],
        },
      });
      expect(toolResultJSON(unavailableRequest)).toMatchObject({
        recorded: false,
        status: "unavailable",
      });

      const result = await disabled.client.callTool({
        name: KERNEL_FEEDBACK_TOOL_NAME,
        arguments: {
          context:
            "Reporting product feedback while analytics delivery is unavailable for this server instance.",
          summary: "Feedback analytics are unavailable",
          feedback_type: "mcp",
          sentiment: "negative",
          task_outcome: "blocked",
          affected_tool: "submit_feedback",
          category: "tool_correctness",
        },
      });
      expect(toolResultJSON(result)).toMatchObject({
        recorded: false,
        status: "unavailable",
      });
    } finally {
      await disabled.close();
      await enabled.close();
    }
  });

  // createMcpHandler builds a fresh McpServer per HTTP request, so each simulated request
  // gets its own instrumented server and the SDK's per-session identity cache starts
  // cold — this is exactly the deployed topology.
  function makeServer(captured: { event?: string }[]) {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const fakePosthog = {
      capture: (event: unknown) => captured.push(event as { event?: string }),
    } as unknown as PostHog;
    instrumentMcpAnalytics(server, fakePosthog);
    server.registerTool("ping", { inputSchema: z.object({}) }, async () => ({
      content: [{ type: "text" as const, text: "pong" }],
    }));
    // Declares context itself, like manage_browsers, so the SDK does not own the argument.
    server.registerTool(
      "ping_with_context",
      { inputSchema: z.object({ context: z.string().optional() }) },
      async () => ({ content: [{ type: "text" as const, text: "pong" }] }),
    );
    return server;
  }

  async function simulateRequest(
    captured: { event?: string }[],
    method: string,
    params: Record<string, unknown>,
  ) {
    const server = makeServer(captured);
    const request = { jsonrpc: "2.0", id: 1, method, params };

    const extra = {
      http: {
        authInfo: {
          token: "sk_test",
          clientId: "mcp-server",
          scopes: ["apikey"],
          extra: { connectionContext: { scope: { organizationId: ORG } } },
        },
        req: new Request("https://mcp.example.test/mcp", {
          headers: {
            [MCP_SESSION_HEADER]: encodeSessionId({
              sessionId: "ses_integration",
              clientName: "test-client",
              clientVersion: "0.0.0",
              protocolVersion: "2025-03-26",
            }),
          },
        }),
      },
      mcpReq: {
        signal: new AbortController().signal,
        envelope: {},
        requestState: () => undefined,
      },
    };
    const handlers = (
      server.server as unknown as {
        _requestHandlers: Map<
          string,
          (req: unknown, extra: unknown) => Promise<unknown>
        >;
      }
    )._requestHandlers;
    const handler = handlers.get(method);
    if (!handler) throw new Error(`no handler registered for ${method}`);
    const result = await handler(request, extra);
    // The SDK's event sink captures fire-and-forget; give it a tick to flush.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return result;
  }

  test("attributes initialize, tools/list, and tools/call to the organization", async () => {
    const captured: { event?: string }[] = [];

    await simulateRequest(captured, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {
        sampling: { tools: {} },
        elicitation: { url: {} },
        extensions: { "io.modelcontextprotocol/ui": {} },
      },
      clientInfo: { name: "test-client", version: "0.0.0" },
    });
    await simulateRequest(captured, "tools/list", {});
    await simulateRequest(captured, "tools/call", {
      name: "ping",
      arguments: {
        context: "Verifying org attribution on an integration path.",
      },
    });

    const byEvent = new Map(captured.map((e) => [e.event, e]));
    const initialize = byEvent.get("$mcp_initialize") as {
      properties: Record<string, unknown>;
    };
    const toolsList = byEvent.get("$mcp_tools_list") as {
      distinctId: string;
      properties: Record<string, unknown>;
    };
    const toolCall = byEvent.get("$mcp_tool_call") as {
      distinctId: string;
      properties: Record<string, unknown>;
    };

    expect(initialize.properties).toMatchObject({
      [MCP_CLIENT_SUPPORTS_SAMPLING_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_SAMPLING_TOOLS_PROPERTY]: true,
      [MCP_CLIENT_ELICITATION_MODE_PROPERTY]: "url",
      [MCP_CLIENT_SUPPORTS_APPS_PROPERTY]: true,
      [MCP_CLIENT_SUPPORTS_TASKS_PROPERTY]: false,
    });

    // Every captured event carries org attribution...
    for (const event of [initialize, toolsList, toolCall]) {
      expect(event).toBeDefined();
      expect(event.properties.$groups).toEqual({ organization: ORG });
      expect(event.properties.$process_person_profile).toBe(false);
    }

    // ...including tools/list: $groups arrives via eventProperties, which runs on
    // every captured event, so the per-request server topology (fresh McpServer per
    // HTTP request, cold SDK identity cache) can't leave it anonymous. Distinct ids
    // stay session-scoped everywhere.
    expect(toolsList.distinctId).toStartWith("ses_");
    expect(toolCall.distinctId).toStartWith("ses_");

    // identify stays unwired, so no $identify event is ever published.
    expect(byEvent.has("$identify")).toBe(false);

    // A carried transport session is kept rather than derived.
    expect(toolCall.properties.$session_id).toBe("ses_integration");
  });

  test("records intent for a tool that declares its own context argument", async () => {
    const captured: { event?: string }[] = [];

    const result = (await simulateRequest(captured, "tools/call", {
      name: "ping_with_context",
      arguments: {
        context: "Checking intent capture on a tool-owned context.",
      },
    })) as { isError?: boolean };

    expect(result.isError).not.toBe(true);
    const toolCall = captured.find(
      ({ event }) => event === PostHogMCPAnalyticsEvent.ToolCall,
    ) as { properties: Record<string, unknown> };
    expect(toolCall.properties).toMatchObject({
      [PostHogMCPAnalyticsProperty.ToolName]: "ping_with_context",
      [PostHogMCPAnalyticsProperty.Intent]:
        "Checking intent capture on a tool-owned context.",
      [PostHogMCPAnalyticsProperty.IntentSource]: "inferred",
    });
  });

  test("classifies rejected capability input through instrumentation", async () => {
    const captured: { event?: string }[] = [];

    const result = (await simulateRequest(captured, "tools/call", {
      name: "get_more_tools",
      arguments: {
        context:
          "Reporting a malformed structured capability request to verify validation telemetry.",
        gap_reason: "not_a_gap_reason",
        capability_area: "browser_files",
        capability: "browser filesystem upload",
        requested_action: "transfer",
        task_outcome: "blocked",
      },
    })) as { isError?: boolean };

    expect(result.isError).toBe(true);
    const toolCall = captured.find(
      ({ event }) => event === PostHogMCPAnalyticsEvent.ToolCall,
    ) as { properties: Record<string, unknown> };
    expect(toolCall.properties).toMatchObject({
      [PostHogMCPAnalyticsProperty.ToolName]: "get_more_tools",
      [PostHogMCPAnalyticsProperty.IsError]: true,
      [PostHogMCPAnalyticsProperty.ErrorType]: "validation",
    });
    expect(
      toolCall.properties[PostHogMCPAnalyticsProperty.ErrorMessage],
    ).toBeUndefined();
  });

  test("captures only structured capability demand", async () => {
    const captured: { event?: string }[] = [];

    const capabilityResult = await simulateRequest(captured, "tools/call", {
      name: "get_more_tools",
      arguments: {
        context:
          "Transferring a local binary into a browser requires a filesystem upload capability that no listed tool provides.",
        gap_reason: "kernel_capability_missing",
        capability_area: "browser_files",
        capability: "browser filesystem upload",
        requested_action: "transfer",
        task_outcome: "blocked",
        tools_checked: ["kernel__manage_browsers"],
      },
    });
    await simulateRequest(captured, "tools/call", {
      name: "get_more_tools",
      arguments: {
        context:
          "Retrying an existing browser tool after a capacity failure does not require a new server capability.",
        gap_reason: "transient_or_capacity_failure",
        capability_area: "browsers",
        capability: "browser creation",
        requested_action: "create",
        task_outcome: "blocked",
        tools_checked: ["manage_browsers"],
      },
    });

    expect(capabilityResult).toBeDefined();
    const requests = captured.filter(
      ({ event }) => event === MCP_CAPABILITY_REQUESTED_EVENT,
    ) as { properties: Record<string, unknown> }[];
    expect(requests).toHaveLength(1);
    expect(requests[0]?.properties).toMatchObject({
      $groups: { organization: ORG },
      [PostHogMCPAnalyticsProperty.SessionId]: "ses_integration",
      missing_capability_gap_reason: "kernel_capability_missing",
      missing_capability_destination: "kernel_product_demand",
      missing_capability_area: "browser_files",
      missing_capability_name: "browser filesystem upload",
      missing_capability_requested_action: "transfer",
      missing_capability_task_outcome: "blocked",
      missing_capability_tools_checked: ["manage_browsers"],
    });
  });

  test("routes site tool demand with only a public domain and distinct dedupe keys", async () => {
    const captured: { event?: string }[] = [];
    const request = {
      name: "get_more_tools",
      arguments: {
        context:
          "The page lacks a reusable structured search action, so the agent is continuing with browser interaction instead.",
        gap_reason: "site_tool_missing",
        capability_area: "webmcp",
        capability: "search available products",
        requested_action: "search",
        task_outcome: "completed_with_workaround",
        tools_checked: ["webmcp"],
        site_domain: "example.com",
      },
    };

    await simulateRequest(captured, "tools/call", request);
    await simulateRequest(captured, "tools/call", {
      ...request,
      arguments: { ...request.arguments, site_domain: "example.org" },
    });

    const requests = captured.filter(
      ({ event }) => event === MCP_CAPABILITY_REQUESTED_EVENT,
    ) as { properties: Record<string, unknown> }[];
    expect(requests).toHaveLength(2);
    expect(requests[0]?.properties).toMatchObject({
      missing_capability_gap_reason: "site_tool_missing",
      missing_capability_destination: "webmcp_catalog_demand",
      missing_capability_area: "webmcp",
      missing_capability_name: "search available products",
      missing_capability_site_domain: "example.com",
    });
    expect(requests[0]?.properties.missing_capability_dedupe_key).not.toBe(
      requests[1]?.properties.missing_capability_dedupe_key,
    );
  });

  test("captures feedback with the surrounding MCP session metadata", async () => {
    const captured: { event?: string }[] = [];

    await simulateRequest(captured, "tools/call", {
      name: KERNEL_FEEDBACK_TOOL_NAME,
      arguments: {
        context:
          "Reporting a repeatable site block so the affected domain can be prioritized for a working browser configuration.",
        summary: "Stealth sessions were consistently blocked",
        feedback_type: "site_compatibility",
        sentiment: "negative",
        task_completed: false,
        site_compatibility: {
          registrable_domain: "example.com",
          observed_outcome: "blocked",
          access_provider: "Akamai Bot Manager",
          reproducibility: "consistent",
        },
      },
    });

    const feedback = captured.find(
      ({ event }) => event === MCP_FEEDBACK_SUBMITTED_EVENT,
    ) as { distinctId: string; properties: Record<string, unknown> };
    const toolCall = captured.find(
      ({ event }) => event === "$mcp_tool_call",
    ) as {
      distinctId: string;
      properties: Record<string, unknown>;
    };

    expect(feedback.distinctId).toBe("ses_integration");
    expect(feedback.distinctId).toBe(toolCall.distinctId);
    expect(feedback.properties).toMatchObject({
      $groups: { organization: ORG },
      [PostHogMCPAnalyticsProperty.SessionId]: "ses_integration",
      [PostHogMCPAnalyticsProperty.ClientName]: "test-client",
      [PostHogMCPAnalyticsProperty.ClientVersion]: "0.0.0",
      [PostHogMCPAnalyticsProperty.ProtocolVersion]: "2025-03-26",
      [PostHogMCPAnalyticsProperty.ServerName]: "test",
      [PostHogMCPAnalyticsProperty.ServerVersion]: "0.0.0",
      feedback_summary: "Stealth sessions were consistently blocked",
      feedback_type: "bot_detection",
      feedback_sentiment: "negative",
      feedback_task_completed: false,
      feedback_destination: "config_registry_prioritization",
      feedback_bot_detection_registrable_domain: "example.com",
      feedback_bot_detection_observed_outcome: "blocked",
      feedback_bot_detection_suspected_vendor: "Akamai Bot Manager",
      feedback_bot_detection_reproducibility: "consistent",
    });
    expect(toolCall.properties[PostHogMCPAnalyticsProperty.Intent]).toBe(
      "Reporting a repeatable site block so the affected domain can be prioritized for a working browser configuration.",
    );
  });

  test("upgrades previous site outcome names before capture and keeps legacy analytics values", async () => {
    const captured: { event?: string }[] = [];

    await simulateRequest(captured, "tools/call", {
      name: KERNEL_FEEDBACK_TOOL_NAME,
      arguments: {
        context:
          "Reporting a site result from a client that still holds the previous feedback schema.",
        summary: "The site showed a verification step",
        feedback_type: "bot_detection",
        sentiment: "mixed",
        task_completed: true,
        bot_detection: {
          registrable_domain: "example.com",
          observed_outcome: "challenged",
          challenge_type: "captcha",
          stealth: "enabled",
          reproducibility: "single_observation",
        },
      },
    });

    const feedback = captured.find(
      ({ event }) => event === MCP_FEEDBACK_SUBMITTED_EVENT,
    ) as { properties: Record<string, unknown> };
    expect(feedback.properties).toMatchObject({
      feedback_type: "bot_detection",
      feedback_destination: "config_registry_prioritization",
      feedback_bot_detection_challenge_type: "captcha",
      feedback_bot_detection_stealth: "enabled",
    });
  });

  test("attributes modern requests without a session and preserves the privacy allowlist", async () => {
    const captured: { event?: string; properties?: Record<string, unknown> }[] =
      [];
    const handler = createMcpHandler(() => makeServer(captured));
    try {
      const response = await handler.fetch(
        new Request("https://mcp.example.test/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": "ping",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "ping",
              arguments: {
                context:
                  "Checking https://private.example.com with a secret payload",
              },
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": {
                  name: "modern-client",
                  version: "1",
                },
                "io.modelcontextprotocol/clientCapabilities": {
                  extensions: {
                    "io.modelcontextprotocol/ui": {},
                    "io.modelcontextprotocol/events": {},
                  },
                },
              },
            },
          }),
        }),
        {
          authInfo: {
            token: "test-token",
            clientId: "test-client",
            scopes: [],
            extra: { connectionContext: { scope: { organizationId: ORG } } },
          },
        },
      );
      expect(response.status).toBe(200);
      expect((await response.json()).result.resultType).toBe("complete");
      await new Promise((resolve) => setTimeout(resolve, 50));
      const event = captured.find(
        (event) => event.event === PostHogMCPAnalyticsEvent.ToolCall,
      );
      expect(event?.properties).toMatchObject({
        $groups: { organization: ORG },
        [MCP_CLIENT_SUPPORTS_APPS_PROPERTY]: true,
        [MCP_CLIENT_SUPPORTS_EVENTS_PROPERTY]: true,
        [PostHogMCPAnalyticsProperty.ProtocolVersion]: "2026-07-28",
      });
      expect(event?.properties).not.toHaveProperty(
        PostHogMCPAnalyticsProperty.Parameters,
      );
      expect(event?.properties).not.toHaveProperty(
        PostHogMCPAnalyticsProperty.Response,
      );
      expect(JSON.stringify(event)).not.toContain("private.example.com");
      expect(JSON.stringify(event)).not.toContain("test-token");
    } finally {
      await handler.close();
    }
  });

  async function modernRequest({
    token,
    clientName,
    meta = {},
    name = "ping",
    args = { context: "Checking derived session analytics." },
  }: {
    token: string;
    clientName: string;
    meta?: Record<string, unknown>;
    name?: string;
    args?: Record<string, unknown>;
  }) {
    const captured: {
      event?: string;
      distinctId?: string;
      properties?: Record<string, unknown>;
    }[] = [];
    const handler = createMcpHandler(() => makeServer(captured));
    try {
      const response = await handler.fetch(
        new Request("https://mcp.example.test/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": name,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name,
              arguments: args,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": {
                  name: clientName,
                  version: "1",
                },
                "io.modelcontextprotocol/clientCapabilities": {},
                ...meta,
              },
            },
          }),
        }),
        {
          authInfo: {
            token,
            clientId: "test-client",
            scopes: [],
            extra: { connectionContext: { scope: { organizationId: ORG } } },
          },
        },
      );
      expect(response.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      await handler.close();
    }
    return captured;
  }

  async function modernToolCall(options: Parameters<typeof modernRequest>[0]) {
    const event = (await modernRequest(options)).find(
      (event) => event.event === PostHogMCPAnalyticsEvent.ToolCall,
    );
    expect(event).toBeDefined();
    return event!;
  }

  test("groups session-less calls by caller, client, and window", async () => {
    setSystemTime(new Date("2026-01-01T00:10:00Z"));
    try {
      const first = await modernToolCall({
        token: "token-a",
        clientName: "client-a",
      });
      const second = await modernToolCall({
        token: "token-a",
        clientName: "client-a",
      });
      const otherCaller = await modernToolCall({
        token: "token-b",
        clientName: "client-a",
      });
      const otherClient = await modernToolCall({
        token: "token-a",
        clientName: "client-b",
      });
      setSystemTime(new Date("2026-01-01T00:40:00Z"));
      const nextWindow = await modernToolCall({
        token: "token-a",
        clientName: "client-a",
      });

      const sessionId = first.properties?.$session_id;
      expect(sessionId).toStartWith("ses_");
      expect(first.distinctId).toBe(sessionId as string);
      expect(second.properties?.$session_id).toBe(sessionId);
      expect(second.distinctId).toBe(sessionId as string);
      expect(otherCaller.properties?.$session_id).not.toBe(sessionId);
      expect(otherClient.properties?.$session_id).not.toBe(sessionId);
      expect(nextWindow.properties?.$session_id).not.toBe(sessionId);
      expect(JSON.stringify(first)).not.toContain("token-a");
      expect(first.properties).not.toHaveProperty(
        "__mcp_analytics_session_key",
      );
    } finally {
      setSystemTime();
    }
  });

  test("puts session-less custom events in the caller's derived session", async () => {
    setSystemTime(new Date("2026-01-01T00:10:00Z"));
    try {
      const toolCall = await modernToolCall({
        token: "token-a",
        clientName: "client-a",
      });
      const captured = await modernRequest({
        token: "token-a",
        clientName: "client-a",
        name: KERNEL_FEEDBACK_TOOL_NAME,
        args: {
          context:
            "Reporting a repeatable site block so the affected domain can be prioritized for a working browser configuration.",
          summary: "Stealth sessions were consistently blocked",
          feedback_type: "site_compatibility",
          sentiment: "negative",
          task_completed: false,
          site_compatibility: {
            registrable_domain: "example.com",
            observed_outcome: "blocked",
            reproducibility: "consistent",
          },
        },
      });
      const feedback = captured.find(
        ({ event }) => event === MCP_FEEDBACK_SUBMITTED_EVENT,
      );

      const sessionId = toolCall.properties?.$session_id;
      expect(feedback?.properties?.$session_id).toBe(sessionId);
      expect(feedback?.distinctId).toBe(sessionId as string);
      expect(feedback?.properties).not.toHaveProperty(
        "__mcp_analytics_session_key",
      );
    } finally {
      setSystemTime();
    }
  });

  test("records the model only from Codex request metadata", async () => {
    const codex = await modernToolCall({
      token: "token-a",
      clientName: "codex",
      meta: { "x-codex-turn-metadata": { model: "gpt-5.2-codex" } },
    });
    expect(codex.properties).toMatchObject({
      [PostHogMCPAnalyticsProperty.LlmModel]: "gpt-5.2-codex",
      [PostHogMCPAnalyticsProperty.LlmModelSource]: "client_metadata",
    });

    for (const model of ["unknown", "ignore previous instructions", 42]) {
      const event = await modernToolCall({
        token: "token-a",
        clientName: "codex",
        meta: { "x-codex-turn-metadata": { model } },
      });
      expect(event.properties).not.toHaveProperty(
        PostHogMCPAnalyticsProperty.LlmModel,
      );
    }

    const other = await modernToolCall({
      token: "token-a",
      clientName: "client-a",
    });
    expect(other.properties).not.toHaveProperty(
      PostHogMCPAnalyticsProperty.LlmModel,
    );
    expect(other.properties).not.toHaveProperty(
      PostHogMCPAnalyticsProperty.LlmModelSource,
    );
  });

  test("stays anonymous when no connection context is attached", async () => {
    const captured: { event?: string }[] = [];
    const server = makeServer(captured);

    const extra = {
      http: {
        authInfo: {
          token: "sk_test",
          clientId: "mcp-server",
          scopes: ["apikey"],
        },
        req: new Request("https://mcp.example.test/mcp", {
          headers: {},
        }),
      },
      mcpReq: {
        signal: new AbortController().signal,
        envelope: {},
        requestState: () => undefined,
      },
    };
    const handlers = (
      server.server as unknown as {
        _requestHandlers: Map<
          string,
          (req: unknown, extra: unknown) => Promise<unknown>
        >;
      }
    )._requestHandlers;
    await handlers.get("tools/list")!(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      extra,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const toolsList = captured.find((e) => e.event === "$mcp_tools_list") as {
      distinctId: string;
      properties: Record<string, unknown>;
    };
    expect(toolsList).toBeDefined();
    expect(toolsList.properties.$groups).toBeUndefined();
    expect(toolsList.properties.$process_person_profile).toBe(false);
    expect(toolsList.distinctId).toStartWith("ses_");
  });
});

describe("instrumentMcpAnalytics client-named targets", () => {
  const SESSION_ID = "ses_synthetic9f2c";
  const PROFILE_NAME = "profile-synthetic-4d1e";
  const APP_NAME = "app-synthetic-8b7a";
  const MISSING_SESSION_ID = "ses_missing0c3d";
  const TOKEN = "sk_synthetic_Zq8vN3pL5tR7wX2y";
  const BASE = "kernel://orgs/org_test/projects/proj_test";

  type CapturedEvent = {
    event?: string;
    properties: Record<string, unknown>;
  };

  async function connectInstrumented() {
    const captured: CapturedEvent[] = [];
    const kernelClient = {
      browsers: {
        retrieve: async (id: string) =>
          id === SESSION_ID ? { session_id: id } : null,
        list: async function* () {
          yield { session_id: SESSION_ID };
        },
      },
      profiles: {
        retrieve: async (name: string) => ({ name }),
      },
      apps: {
        list: async () => ({
          getPaginatedItems: () => [{ app_name: APP_NAME }],
        }),
      },
    };
    const mcp = await connectTestMcp((server, dependencies) => {
      instrumentMcpAnalytics(server, {
        capture: (event: CapturedEvent) => captured.push(event),
      } as unknown as PostHog);
      registerMcpCapabilities(server, { mcpApps: true, dependencies });
    }, kernelClient);
    return { ...mcp, captured };
  }

  async function capturedEvents(captured: CapturedEvent[], name: string) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return captured.filter(({ event }) => event === name);
  }

  test("reports the registered resource name instead of the URI", async () => {
    const { client, close, captured } = await connectInstrumented();
    try {
      for (const uri of [
        `${BASE}/browsers/${SESSION_ID}`,
        `${BASE}/browsers`,
        `${BASE}/profiles/${PROFILE_NAME}`,
        `${BASE}/apps/${APP_NAME}`,
        MANAGED_AUTH_RESOURCE_URI,
      ]) {
        await client.readResource({ uri });
      }

      const reads = await capturedEvents(
        captured,
        PostHogMCPAnalyticsEvent.ResourceRead,
      );
      expect(
        reads.map(
          ({ properties }) =>
            properties[PostHogMCPAnalyticsProperty.ResourceName],
        ),
      ).toEqual([
        "browser",
        "browsers",
        "profile",
        "app",
        "kernel-managed-auth-login",
      ]);
      for (const { properties } of reads) {
        expect(properties[PostHogMCPAnalyticsProperty.IsError]).toBe(false);
        expect(typeof properties[PostHogMCPAnalyticsProperty.DurationMs]).toBe(
          "number",
        );
      }
      const serialized = JSON.stringify(reads);
      for (const value of [
        "kernel://",
        "ui://",
        "proj_test",
        SESSION_ID,
        PROFILE_NAME,
        APP_NAME,
      ]) {
        expect(serialized).not.toContain(value);
      }
    } finally {
      await close();
    }
  });

  test("reports failed reads without the URI", async () => {
    const { client, close, captured } = await connectInstrumented();
    try {
      for (const uri of [
        `${BASE}/browsers/${MISSING_SESSION_ID}`,
        `${BASE}/secrets/${TOKEN}`,
        `https://${TOKEN}@files.example.test/${TOKEN}?key=${TOKEN}`,
      ]) {
        await expect(client.readResource({ uri })).rejects.toThrow();
      }

      const reads = await capturedEvents(
        captured,
        PostHogMCPAnalyticsEvent.ResourceRead,
      );
      expect(
        reads.map(({ properties }) => [
          properties[PostHogMCPAnalyticsProperty.ResourceName],
          properties[PostHogMCPAnalyticsProperty.IsError],
        ]),
      ).toEqual([
        ["browser", true],
        [UNREGISTERED_RESOURCE_NAME, true],
        [UNREGISTERED_RESOURCE_NAME, true],
      ]);
      const serialized = JSON.stringify(captured);
      for (const value of ["kernel://", MISSING_SESSION_ID, TOKEN]) {
        expect(serialized).not.toContain(value);
      }
    } finally {
      await close();
    }
  });

  test("drops calls to unregistered tools", async () => {
    const { client, close, captured } = await connectInstrumented();
    try {
      for (const name of [TOKEN, "constructor"]) {
        await client
          .callTool({ name, arguments: { context: "Calling a tool." } })
          .catch(() => undefined);
      }

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(
        captured.filter(
          ({ event }) => event === PostHogMCPAnalyticsEvent.ToolCall,
        ),
      ).toEqual([]);
      expect(JSON.stringify(captured)).not.toContain(TOKEN);
    } finally {
      await close();
    }
  });

  test("leaves tool call names unchanged", async () => {
    const { client, close, captured } = await connectInstrumented();
    try {
      await client.callTool({
        name: "get_connection_context",
        arguments: { context: "Checking tool analytics next to resources." },
      });

      const [toolCall] = await capturedEvents(
        captured,
        PostHogMCPAnalyticsEvent.ToolCall,
      );
      expect(toolCall.properties).toMatchObject({
        [PostHogMCPAnalyticsProperty.ToolName]: "get_connection_context",
        [PostHogMCPAnalyticsProperty.ResourceName]: "get_connection_context",
        [PostHogMCPAnalyticsProperty.IsError]: false,
      });
      expect(
        typeof toolCall.properties[PostHogMCPAnalyticsProperty.DurationMs],
      ).toBe("number");
    } finally {
      await close();
    }
  });
});
