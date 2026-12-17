import { describe, expect, test } from "bun:test";
import { Kernel } from "@onkernel/sdk";
import { organizationWideAuthInfo } from "@/lib/mcp/auth-context.test-fixtures";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerAuditLogTools } from "@/lib/mcp/tools/audit-logs";

const query = {
  start: "2026-01-01T00:00:00Z",
  end: "2026-01-31T00:00:00Z",
  auth_strategy: "api_key",
  method: "POST",
  exclude_method: ["GET", "HEAD"],
  service: "browsers",
  search: "200",
  search_user_id: ["user_1", "user_2"],
  limit: 1,
  page_token: "page-1",
};

describe("list_audit_logs", () => {
  test("forwards one cursor page and returns only safe request metadata", async () => {
    const metadata = {
      timestamp: "2026-01-03T01:00:00Z",
      route: "/browsers/{id_or_name}",
      method: "POST",
      status: 200,
      duration_ms: 0,
      auth_strategy: "api_key",
    };
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerAuditLogTools,
      {
        auditLogs: {
          list: async (params: unknown) => {
            calls.push(params);
            return {
              getPaginatedItems: () => [
                {
                  ...metadata,
                  path: "/private",
                  email: "private@example.test",
                  client_ip: "192.0.2.10",
                  user_id: "user_1",
                  unknown: "hidden",
                },
              ],
              has_more: true,
              next_page_token: "page-2",
            };
          },
        },
      },
      organizationWideAuthInfo(),
    );
    const call = (arguments_: Record<string, unknown>) =>
      client.callTool({ name: "list_audit_logs", arguments: arguments_ });
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "list_audit_logs",
      );
      expect(tool?.inputSchema.required?.sort()).toEqual(["end", "start"]);
      expect(tool?.inputSchema.properties?.limit).toMatchObject({
        maximum: 100,
      });
      expect(toolResultJSON(await call(query))).toEqual({
        items: [metadata],
        has_more: true,
        next_page_token: "page-2",
      });
      for (const args of [
        { ...query, end: query.start },
        { ...query, end: "2026-02-01T00:00:00Z" },
        { ...query, limit: 101 },
        { ...query, project: "proj_test" },
        { ...query, auth_strategy: "" },
        { ...query, service: "" },
        { ...query, method: "" },
        { ...query, search: "" },
        { ...query, exclude_method: [""] },
        { ...query, search_user_id: [""] },
      ]) {
        expect((await call(args)).isError).toBe(true);
      }
      expect(calls).toEqual([query]);
    } finally {
      await close();
    }
  });

  test("projects committed changes without private request or unrecognized change fields", async () => {
    const destination = {
      resource_id: "destination_1",
      resource_type: "audit_log_export_destination",
    };
    const before = { status: "paused" };
    const after = { status: "active", project_ids: ["proj_1"] };
    const { client, close } = await connectTestMcp(
      registerAuditLogTools,
      {
        auditLogs: {
          list: async () => ({
            getPaginatedItems: () => [
              {
                auth_strategy: "api_key",
                method: "PATCH",
                path: "/private",
                change: {
                  ...destination,
                  action: "update",
                  old: { ...before, extra: "not projected" },
                  new: { ...after, extra: "not projected" },
                  extra: "not projected",
                },
              },
              {
                auth_strategy: "kernel_staff",
                method: "",
                email: "Kernel support",
                change: { ...destination, action: "create", new: before },
              },
              {
                auth_strategy: "kernel_staff",
                method: "",
                user_id: "user_hidden",
                change: { ...destination, action: "delete", old: after },
              },
            ],
            has_more: false,
            next_page_token: null,
          }),
        },
      },
      organizationWideAuthInfo(),
    );
    try {
      const result = await client.callTool({
        name: "list_audit_logs",
        arguments: query,
      });
      expect(toolResultJSON(result)).toEqual({
        items: [
          {
            auth_strategy: "api_key",
            method: "PATCH",
            change: {
              ...destination,
              action: "update",
              old: before,
              new: after,
            },
          },
          {
            auth_strategy: "kernel_staff",
            method: "",
            change: { ...destination, action: "create", new: before },
          },
          {
            auth_strategy: "kernel_staff",
            method: "",
            change: { ...destination, action: "delete", old: after },
          },
        ],
        has_more: false,
        next_page_token: null,
        note: expect.stringContaining("auth_strategy=kernel_staff"),
      });
    } finally {
      await close();
    }
  });

  test("serializes array filters and reads cursor headers using the published SDK", async () => {
    const urls: URL[] = [];
    const sdk = new Kernel({
      apiKey: "test-only",
      baseURL: "https://api.example.test",
      maxRetries: 0,
      fetch: async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        return Response.json([], {
          headers: url.searchParams.has("page_token")
            ? { "x-has-more": "false" }
            : {
                "x-has-more": "true",
                "x-next-page-token": "opaque/+token=",
              },
        });
      },
    });
    const { client, close } = await connectTestMcp(
      registerAuditLogTools,
      sdk,
      organizationWideAuthInfo(),
    );
    const { page_token: _cursor, ...filters } = query;
    try {
      const first = await client.callTool({
        name: "list_audit_logs",
        arguments: filters,
      });
      expect(toolResultJSON(first)).toEqual({
        items: [],
        has_more: true,
        next_page_token: "opaque/+token=",
      });
      expect(urls).toHaveLength(1);
      expect(urls[0].pathname).toBe("/audit-logs");
      expect(urls[0].searchParams.getAll("exclude_method")).toEqual([
        "GET,HEAD",
      ]);
      expect(urls[0].searchParams.getAll("search_user_id")).toEqual([
        "user_1,user_2",
      ]);
      expect(urls[0].searchParams.has("page_token")).toBe(false);
      const second = await client.callTool({
        name: "list_audit_logs",
        arguments: {
          ...filters,
          page_token: toolResultJSON(first).next_page_token,
        },
      });
      expect(toolResultJSON(second)).toEqual({
        items: [],
        has_more: false,
        next_page_token: null,
      });
      expect(urls).toHaveLength(2);
      expect(urls[1].searchParams.get("page_token")).toBe("opaque/+token=");
    } finally {
      await close();
    }
  });

  test("does not search organization audit logs from a fixed project", async () => {
    const { client, tokens, close } = await connectTestMcp(
      registerAuditLogTools,
      {},
    );
    try {
      const result = await client.callTool({
        name: "list_audit_logs",
        arguments: query,
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        "requires an organization-wide connection",
      );
      expect(tokens).toEqual([]);
    } finally {
      await close();
    }
  });
});
