/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test";
import { organizationWideAuthInfo } from "@/lib/mcp/auth-context.test-fixtures";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerProjectCapabilities } from "@/lib/mcp/tools/projects";

describe("manage_projects", () => {
  test("reads organization limits and entitlements and forwards zero to remove the default cap", async () => {
    const calls: unknown[] = [];
    const limits = {
      default_project_max_concurrent_sessions: 12,
      concurrent_sessions_used: 0,
      concurrent_sessions_available: 28,
    };
    const entitlements = {
      features: { vaults: { enabled: false } },
      limits: { max_vaults: null },
      plan: { id: "fixture" },
    };
    const { client, close } = await connectTestMcp(
      registerProjectCapabilities,
      {
        organization: {
          limits: {
            retrieve: async () => limits,
            update: async (
              params: unknown,
              options: { maxRetries: number },
            ) => {
              calls.push([params, options.maxRetries]);
              return {
                ...limits,
                default_project_max_concurrent_sessions: null,
              };
            },
          },
          entitlements: { retrieve: async () => entitlements },
        },
      },
      organizationWideAuthInfo(),
    );
    const call = (action: string, params = {}) =>
      client.callTool({
        name: "manage_projects",
        arguments: { action, ...params },
      });
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_projects",
      );
      expect(
        tool?.inputSchema.properties?.default_project_max_concurrent_sessions,
      ).toMatchObject({
        type: "integer",
        minimum: 0,
      });
      expect(toolResultJSON(await call("get_org_limits"))).toEqual(limits);
      expect(toolResultJSON(await call("get_entitlements"))).toMatchObject(
        entitlements,
      );
      expect(
        toolResultJSON(
          await call("update_org_limits", {
            default_project_max_concurrent_sessions: 0,
          }),
        ),
      ).toMatchObject({ default_project_max_concurrent_sessions: null });
      for (const args of [
        {},
        { default_project_max_concurrent_sessions: -1 },
        { default_project_max_concurrent_sessions: 0, project: "unrelated" },
      ]) {
        expect((await call("update_org_limits", args)).isError).toBe(true);
      }
      expect(
        (await call("get_entitlements", { project: "other" })).isError,
      ).toBe(true);
      expect(calls).toEqual([
        [{ default_project_max_concurrent_sessions: 0 }, 0],
      ]);
    } finally {
      await close();
    }
  });

  test("returns concurrent browser usage for both project limit actions", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerProjectCapabilities,
      {
        projects: {
          limits: {
            retrieve: async (idOrName: string) => {
              calls.push(["get", idOrName]);
              return {
                max_concurrent_sessions: 12,
                concurrent_sessions_used: 4,
              };
            },
            update: async (idOrName: string, params: unknown) => {
              calls.push(["update", idOrName, params]);
              return {
                max_concurrent_sessions: null,
                concurrent_sessions_used: 0,
              };
            },
          },
        },
      },
    );
    try {
      const project = "proj_test";
      const got = await client.callTool({
        name: "manage_projects",
        arguments: { action: "get_limits", project },
      });
      const updated = await client.callTool({
        name: "manage_projects",
        arguments: {
          action: "update_limits",
          project,
          max_concurrent_sessions: 0,
        },
      });
      expect(toolResultJSON(got)).toMatchObject({
        max_concurrent_sessions: 12,
        concurrent_sessions_used: 4,
        note: expect.stringContaining(
          "on-demand browsers and pool reservations",
        ),
      });
      expect(toolResultJSON(updated)).toMatchObject({
        max_concurrent_sessions: null,
        concurrent_sessions_used: 0,
        note: expect.stringContaining(
          'default_project_max_concurrent_sessions from manage_projects action "get_org_limits"',
        ),
      });
      expect(calls).toEqual([
        ["get", project],
        ["update", project, { max_concurrent_sessions: 0 }],
      ]);
    } finally {
      await close();
    }
  });

  test("does not mutate organization limits from a project connection", async () => {
    const { client, close } = await connectTestMcp(
      registerProjectCapabilities,
      {},
    );
    try {
      const result = await client.callTool({
        name: "manage_projects",
        arguments: {
          action: "update_org_limits",
          default_project_max_concurrent_sessions: 0,
        },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        "requires an organization-wide connection",
      );
    } finally {
      await close();
    }
  });
  test("forwards exact-name and search list filters with zero offset", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerProjectCapabilities,
      {
        projects: {
          list: async (params: unknown) => {
            calls.push(params);
            return {
              getPaginatedItems: () => [],
              has_more: false,
              next_offset: null,
            };
          },
        },
      },
    );
    try {
      await client.callTool({
        name: "manage_projects",
        arguments: {
          action: "list",
          name: "billing",
          query: "bill",
          limit: 10,
          offset: 0,
        },
      });
      expect(calls).toEqual([
        { name: "billing", query: "bill", limit: 10, offset: 0 },
      ]);
    } finally {
      await close();
    }
  });

  test("rejects the deprecated pooled-session limit before an SDK call", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(
      registerProjectCapabilities,
      {
        projects: {
          limits: {
            update: async () => {
              calls++;
              return {};
            },
          },
        },
      },
    );
    try {
      const result = await client.callTool({
        name: "manage_projects",
        arguments: {
          action: "update_limits",
          project: "billing",
          max_pooled_sessions: 0,
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(
        "pooled browsers count toward max_concurrent_sessions",
      );
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });

  test("requires a non-empty project selector for get", async () => {
    const retrieveArgs: string[] = [];
    const { client, close } = await connectTestMcp(
      registerProjectCapabilities,
      {
        projects: {
          retrieve: async (idOrName: string) => {
            retrieveArgs.push(idOrName);
            return { id: idOrName };
          },
        },
      },
    );
    try {
      const missing = await client.callTool({
        name: "manage_projects",
        arguments: { action: "get" },
      });
      const empty = await client.callTool({
        name: "manage_projects",
        arguments: { action: "get", project: "", project_id: "proj_123" },
      });

      expect(missing.isError).toBe(true);
      expect(missing.content).toEqual([
        {
          type: "text",
          text: "error: project or project_id is required for get.",
        },
      ]);
      expect(empty.isError).toBe(true);
      expect(retrieveArgs).toEqual([]);
    } finally {
      await close();
    }
  });

  test("retrieves by project name or deprecated project_id", async () => {
    const retrieveArgs: string[] = [];
    const { client, tokens, close } = await connectTestMcp(
      registerProjectCapabilities,
      {
        projects: {
          retrieve: async (idOrName: string) => {
            retrieveArgs.push(idOrName);
            return { id: idOrName };
          },
        },
      },
    );
    try {
      const byName = await client.callTool({
        name: "manage_projects",
        arguments: { action: "get", project: "billing" },
      });
      const byID = await client.callTool({
        name: "manage_projects",
        arguments: { action: "get", project_id: "proj_123" },
      });
      const both = await client.callTool({
        name: "manage_projects",
        arguments: {
          action: "get",
          project: "billing",
          project_id: "proj_123",
        },
      });

      expect(byName.isError).toBeUndefined();
      expect(byID.isError).toBeUndefined();
      expect(both.isError).toBeUndefined();
      expect(tokens).toEqual(["test-token", "test-token", "test-token"]);
      expect(retrieveArgs).toEqual(["billing", "proj_123", "billing"]);
      expect(toolResultJSON(byName)).toEqual({ id: "billing" });
      expect(toolResultJSON(byID)).toEqual({ id: "proj_123" });
      expect(toolResultJSON(both)).toEqual({ id: "billing" });
    } finally {
      await close();
    }
  });
});
