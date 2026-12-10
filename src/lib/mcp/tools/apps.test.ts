/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test";
import { Kernel } from "@onkernel/sdk";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerAppCapabilities } from "@/lib/mcp/tools/apps";
import type {
  InvocationCreateParams,
  InvocationCreateResponse,
  InvocationListBrowsersResponse,
} from "@onkernel/sdk/resources/invocations";

type InvocationClient = {
  invocations: {
    create: (
      input: InvocationCreateParams,
    ) => Promise<InvocationCreateResponse>;
    follow: (invocationId: string) => never;
    listBrowsers: (
      invocationId: string,
    ) => Promise<InvocationListBrowsersResponse>;
  };
};

describe("manage_apps invocation contract", () => {
  test("returns the invocation ID immediately without following the run", async () => {
    let createInput: unknown;
    let followCalls = 0;
    const kernelClient: InvocationClient = {
      invocations: {
        create: async (input) => {
          createInput = input;
          return {
            id: "inv_123",
            action_name: "cua-task",
            status: "queued",
          };
        },
        follow: () => {
          followCalls += 1;
          throw new Error("invoke must not wait for completion");
        },
        listBrowsers: async () => ({ browsers: [] }),
      },
    };
    const { client, tokens, close } = await connectTestMcp(
      registerAppCapabilities,
      kernelClient,
    );

    try {
      const tools = await client.listTools();
      const appTool = tools.tools.find((tool) => tool.name === "manage_apps");
      expect(appTool).toBeDefined();
      expect(appTool?.description).toContain("queues one and returns its id");

      const result = await client.callTool({
        name: "manage_apps",
        arguments: {
          action: "invoke",
          app_name: "ts-cua",
          action_name: "cua-task",
          payload: '{"query":"open example.com"}',
        },
      });

      expect(tokens).toEqual(["test-token"]);
      expect(createInput).toEqual({
        app_name: "ts-cua",
        action_name: "cua-task",
        payload: '{"query":"open example.com"}',
        version: "latest",
        async: true,
      });
      expect(followCalls).toBe(0);
      expect(toolResultJSON(result)).toEqual({
        id: "inv_123",
        action_name: "cua-task",
        status: "queued",
        invocation_id: "inv_123",
      });
    } finally {
      await close();
    }
  });

  test("returns browsers created by an invocation", async () => {
    let requestedInvocationId = "";
    const kernelClient: InvocationClient = {
      invocations: {
        create: async () => ({
          id: "unused",
          action_name: "unused",
          status: "queued",
        }),
        follow: () => {
          throw new Error("unused");
        },
        listBrowsers: async (invocationId) => {
          requestedInvocationId = invocationId;
          return {
            browsers: [
              {
                session_id: "brr_123",
                browser_live_view_url:
                  "https://api.onkernel.com/browser/live/signed",
                cdp_ws_url: "wss://api.onkernel.com/cdp",
                webdriver_ws_url: "wss://api.onkernel.com/webdriver",
                created_at: "2026-08-08T00:00:00Z",
                leased_at: "2026-08-08T00:05:00Z",
                headless: false,
                captcha_solver: { enabled: true },
                challenge_handling: { enabled: true },
                stealth: true,
                fingerprint: { os: "linux" },
                platform: { os: "linux" },
                memory: "2GiB",
                timeout_seconds: 600,
                standby_idle_timeout_seconds: 20,
                region: "us-east",
                location: {
                  timezone: "America/New_York",
                  timezone_source: "default",
                  locale: "en-US",
                  locale_source: "override",
                },
                replay: {
                  replay_id: "rpl_123",
                  replay_view_url: "https://replay.example/view/rpl_123",
                  started_at: "2026-08-08T00:00:01Z",
                  finished_at: null,
                },
              },
            ],
          };
        },
      },
    };
    const { client, tokens, close } = await connectTestMcp(
      registerAppCapabilities,
      kernelClient,
    );

    try {
      const result = await client.callTool({
        name: "manage_apps",
        arguments: {
          action: "list_invocation_browsers",
          invocation_id: "inv_123",
        },
      });

      expect(tokens).toEqual(["test-token"]);
      expect(requestedInvocationId).toBe("inv_123");
      expect(toolResultJSON(result)).toEqual({
        browsers: [
          {
            session_id: "brr_123",
            browser_live_view_url:
              "https://api.onkernel.com/browser/live/signed",
            captcha_solver: { enabled: true },
            challenge_handling: { enabled: true },
            fingerprint: { os: "linux" },
            platform: { os: "linux" },
            standby_idle_timeout_seconds: 20,
            leased_at: "2026-08-08T00:05:00Z",
            location: {
              timezone: "America/New_York",
              timezone_source: "default",
              locale: "en-US",
              locale_source: "override",
            },
            replay: {
              replay_id: "rpl_123",
              replay_view_url: "https://replay.example/view/rpl_123",
              started_at: "2026-08-08T00:00:01Z",
              finished_at: null,
            },
          },
        ],
        note: expect.stringContaining(
          "leased_at is when a pooled session was last leased",
        ),
      });
    } finally {
      await close();
    }
  });

  test("forwards async timeout, invocation list pagination, and browser cleanup", async () => {
    const calls: unknown[] = [];
    const kernelClient = {
      deployments: {
        list: async (params: unknown) => {
          calls.push(["listDeployments", params]);
          return {
            getPaginatedItems: () => [],
            has_more: false,
            next_offset: null,
          };
        },
      },
      invocations: {
        create: async (params: unknown) => {
          calls.push(["create", params]);
          return { id: "inv_123", action_name: "run", status: "queued" };
        },
        list: async (params: unknown) => {
          calls.push(["list", params]);
          return {
            getPaginatedItems: () => [],
            has_more: false,
            next_offset: null,
          };
        },
        deleteBrowsers: async (id: string) => {
          calls.push(["deleteBrowsers", id]);
        },
      },
    };
    const { client, close } = await connectTestMcp(
      registerAppCapabilities,
      kernelClient,
    );

    try {
      await client.callTool({
        name: "manage_apps",
        arguments: {
          action: "invoke",
          app_name: "my-app",
          action_name: "run",
          async_timeout_seconds: 10,
        },
      });
      await client.callTool({
        name: "manage_apps",
        arguments: {
          action: "list_deployments",
          query: "billing",
          limit: 5,
          offset: 0,
        },
      });
      await client.callTool({
        name: "manage_apps",
        arguments: {
          action: "list_invocations",
          app_name: "my-app",
          action_name: "run",
          deployment_id: "dep_1",
          query: "inv_",
          since: "5m",
          invocation_status: "running",
          version: "v1",
          limit: 5,
          offset: 0,
        },
      });
      await client.callTool({
        name: "manage_apps",
        arguments: {
          action: "delete_invocation_browsers",
          invocation_id: "inv_123",
        },
      });

      expect(calls).toEqual([
        [
          "create",
          {
            app_name: "my-app",
            action_name: "run",
            version: "latest",
            async: true,
            async_timeout_seconds: 10,
          },
        ],
        [
          "listDeployments",
          {
            query: "billing",
            limit: 5,
            offset: 0,
          },
        ],
        [
          "list",
          {
            action_name: "run",
            app_name: "my-app",
            deployment_id: "dep_1",
            query: "inv_",
            since: "5m",
            status: "running",
            version: "v1",
            limit: 5,
            offset: 0,
          },
        ],
        ["deleteBrowsers", "inv_123"],
      ]);
    } finally {
      await close();
    }
  });
});

describe("manage_apps deployments and cancellation", () => {
  test("sends public GitHub source and exact runtime policy as multipart JSON", async () => {
    const calls: unknown[] = [];
    const kernel = new Kernel({
      apiKey: "test-token",
      project: "proj_test",
      baseURL: "https://kernel.example",
      fetch: async (input, init) => {
        if (input === "data:,") return new Response("");
        const request = new Request(input, init);
        expect(request.url).toBe("https://kernel.example/deployments");
        expect(request.method).toBe("POST");
        expect(request.headers.get("authorization")).toBe("Bearer test-token");
        calls.push(Object.fromEntries(await request.formData()));
        return Response.json({
          id: "dep_123",
          status: "queued",
          env_vars: { SHOULD_NOT_APPEAR: "do-not-return" },
        });
      },
    });
    const projects: unknown[] = [];
    const { client, close } = await connectTestMcp((server) => {
      registerAppCapabilities(server, {
        createKernelClient: (token, project) => {
          projects.push([token, project]);
          return kernel;
        },
      });
    }, {});
    const source = {
      type: "github",
      url: "https://github.com/example/project",
      ref: "stable",
      path: "apps/demo",
      entrypoint: "index.ts",
    };
    const runtime_policy = {
      statements: [
        {
          action: "invocations:write",
          resource: "projects/proj_test/invocations/*",
        },
      ],
    };
    const args = {
      action: "create_deployment",
      source,
      version: "v1",
      region: "aws.us-east-1a",
      force: false,
      runtime_policy,
    };
    const call = (arguments_: Record<string, unknown>) =>
      client.callTool({ name: "manage_apps", arguments: arguments_ });
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_apps",
      );
      expect(tool?.inputSchema.properties?.runtime_policy).toMatchObject({
        description: expect.stringContaining("fresh 65-minute key"),
      });
      expect(tool?.inputSchema.properties?.force).toMatchObject({
        type: "boolean",
      });
      expect(tool?.inputSchema.properties?.source).toMatchObject({
        additionalProperties: false,
      });
      const created = await call(args);
      expect(created.isError).toBeUndefined();
      expect(toolResultJSON(created)).toMatchObject({
        id: "dep_123",
        note: expect.stringContaining('manage_apps action "get_deployment"'),
      });
      expect(toolResultJSON(created)).not.toHaveProperty("env_vars");
      expect(
        (await call({ action: "create_deployment", source })).isError,
      ).toBeUndefined();
      for (const input of [
        { ...args, project: "another" },
        {
          ...args,
          source: {
            ...source,
            auth: { method: "github_token", token: "test-only" },
          },
        },
        {
          ...args,
          source: {
            ...source,
            url: "https://github.com/example/project/tree/main",
          },
        },
        { ...args, env_vars: { SECRET: "test-only" } },
        { ...args, runtime_policy: { statements: [] } },
        ...[
          "invocations:*",
          "browsers:read",
          "api_keys:issue_beyond_expiry",
        ].map((action) => ({
          ...args,
          runtime_policy: {
            statements: [
              { action, resource: "projects/proj_test/invocations/*" },
            ],
          },
        })),
        { ...args, action: "list_deployments" },
      ]) {
        expect((await call(input)).isError).toBe(true);
      }
      expect(projects.slice(0, 2)).toEqual([
        ["test-token", "proj_test"],
        ["test-token", "proj_test"],
      ]);
      expect(calls).toEqual([
        {
          source: JSON.stringify(source),
          version: "v1",
          region: "aws.us-east-1a",
          force: "false",
          runtime_policy: JSON.stringify(runtime_policy),
        },
        { source: JSON.stringify(source) },
      ]);
    } finally {
      await close();
    }
  });

  test("cancels an invocation without permitting output or a forged success", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(registerAppCapabilities, {
      invocations: {
        update: async (
          id: string,
          body: unknown,
          options: { maxRetries: number },
        ) => {
          calls.push({ id, body, maxRetries: options.maxRetries });
          return { id, status: "failed" };
        },
      },
    });
    try {
      const args = { action: "cancel_invocation", invocation_id: "inv_123" };
      const cancel = (params: Record<string, unknown>) =>
        client.callTool({ name: "manage_apps", arguments: params });
      expect(toolResultJSON(await cancel(args))).toMatchObject({
        id: "inv_123",
        status: "failed",
      });
      for (const params of [
        { action: "cancel_invocation" },
        { ...args, output: "{}" },
        { ...args, invocation_status: "succeeded" },
      ]) {
        expect((await cancel(params)).isError).toBe(true);
      }
      expect(calls).toEqual([
        { id: "inv_123", body: { status: "failed" }, maxRetries: 0 },
      ]);
    } finally {
      await close();
    }
  });
});

describe("manage_apps identifiers", () => {
  test.each([
    "action_name",
    "app_name",
    "deployment_id",
    "query",
    "since",
    "version",
  ])("rejects an empty list_invocations %s in the schema", async (field) => {
    let lists = 0;
    const { client, close } = await connectTestMcp(registerAppCapabilities, {
      invocations: {
        list: async () => {
          lists++;
          return { getPaginatedItems: () => [], has_more: false };
        },
      },
    });
    try {
      const result = await client.callTool({
        name: "manage_apps",
        arguments: { action: "list_invocations", [field]: "" },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(field);
      expect(lists).toBe(0);
    } finally {
      await close();
    }
  });
});
