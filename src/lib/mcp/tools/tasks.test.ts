/// <reference types="bun-types" />

import { APIError } from "@onkernel/sdk";
import { describe, expect, test } from "bun:test";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerTaskCapabilities } from "@/lib/mcp/tools/tasks";

const reportQuery = {
  action: "query_reports",
  report_type: "task.result",
  group_by: ["data.result"],
  aggregate: { operation: "count" },
  occurred_after: "2026-11-01T00:00:00Z",
  occurred_before: "2026-12-01T00:00:00Z",
};

function page(items: unknown[] = []) {
  return {
    getPaginatedItems: () => items,
    has_more: false,
    next_offset: null,
  };
}

describe("manage_tasks", () => {
  test("covers task and report SDK methods and forwards nested inputs", async () => {
    const calls: unknown[] = [];
    const kernelClient = {
      tasks: {
        create: async (body: unknown) => {
          calls.push(["tasks.create", body]);
          return { id: "task_1", ...((body as object) ?? {}) };
        },
        list: async (query: unknown) => {
          calls.push(["tasks.list", query]);
          return page([{ id: "task_1" }]);
        },
        retrieve: async (id: string) => {
          calls.push(["tasks.retrieve", id]);
          return { id };
        },
        linkBrowsers: async (id: string, body: unknown) => {
          calls.push(["tasks.linkBrowsers", id, body]);
          return { id, ...(body as object) };
        },
      },
      reportTypes: {
        list: (query: unknown) => {
          calls.push(["reportTypes.list", query]);
          return {
            withResponse: async () => ({
              data: page([{ type: "task.result", latest_version: 2 }]),
              response: new Response(),
            }),
          };
        },
        retrieve: async (type: string) => {
          calls.push(["reportTypes.retrieve", type]);
          return { type, latest_version: 2, schema: { type: "object" } };
        },
        versions: {
          retrieve: async (version: number, params: unknown) => {
            calls.push(["reportTypes.versions.retrieve", version, params]);
            return { type: "task.result", version, schema: {} };
          },
        },
      },
      reports: {
        create: async (body: unknown) => {
          calls.push(["reports.create", body]);
          return { id: "report_1", ...(body as object) };
        },
        list: async (query: unknown) => {
          calls.push(["reports.list", query]);
          return page([{ id: "report_1" }]);
        },
        retrieve: async (id: string) => {
          calls.push(["reports.retrieve", id]);
          return { id };
        },
      },
    };
    const { client, close } = await connectTestMcp(
      registerTaskCapabilities,
      kernelClient,
    );

    try {
      const create = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "create",
          description: "Book a hotel room for two nights",
          target_website: "booking.example",
          metadata: {},
          started_at: "2026-11-17T12:00:00Z",
          session_ids: [],
        },
      });
      expect(toolResultJSON(create)).toEqual({
        id: "task_1",
        description: "Book a hotel room for two nights",
        target_website: "booking.example",
        metadata: {},
        started_at: "2026-11-17T12:00:00Z",
        session_ids: [],
      });

      const listedTasks = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "list",
          session_id: "browser_1",
          limit: 10,
          offset: 0,
        },
      });
      expect(toolResultJSON(listedTasks)).toEqual({
        items: [{ id: "task_1" }],
        has_more: false,
        next_offset: null,
      });
      await client.callTool({
        name: "manage_tasks",
        arguments: { action: "get", task_id: "task_1" },
      });
      await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "link_browsers",
          task_id: "task_1",
          session_ids: ["browser_1", "browser_deleted"],
        },
      });

      const reportTypes = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "list_report_types",
          task_id: "task_1",
          limit: 5,
          offset: 0,
        },
      });
      const reportTypesBody = toolResultJSON(reportTypes);
      expect(reportTypesBody.ranked).toBe(false);
      expect(reportTypesBody.note).toContain("ordered by name");
      expect(reportTypesBody.note).toContain(
        'manage_tasks action "get_report_type"',
      );
      await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "get_report_type",
          report_type: "task.result",
        },
      });
      await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "get_report_type_version",
          report_type: "task.result",
          report_type_version: 1,
        },
      });

      const reportData = {
        result: "succeeded",
        evidence: { lines: [], confidence: 0 },
        flags: [],
      };
      const submitted = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "submit_report",
          task_id: "task_1",
          report_type: "task.result",
          report_data: reportData,
          occurred_at: "2026-11-17T12:05:00Z",
          schema_version: 1,
          session_id: "browser_deleted",
        },
      });
      expect(toolResultJSON(submitted)).toMatchObject({
        id: "report_1",
        data: reportData,
        occurred_at: "2026-11-17T12:05:00Z",
        schema_version: 1,
      });
      await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "list_reports",
          task_id: "task_1",
          report_type: "task.result",
          limit: 20,
          offset: 0,
        },
      });
      await client.callTool({
        name: "manage_tasks",
        arguments: { action: "get_report", report_id: "report_1" },
      });

      expect(calls).toEqual([
        [
          "tasks.create",
          {
            description: "Book a hotel room for two nights",
            target_website: "booking.example",
            metadata: {},
            started_at: "2026-11-17T12:00:00Z",
            session_ids: [],
          },
        ],
        ["tasks.list", { session_id: "browser_1", limit: 10, offset: 0 }],
        ["tasks.retrieve", "task_1"],
        [
          "tasks.linkBrowsers",
          "task_1",
          { session_ids: ["browser_1", "browser_deleted"] },
        ],
        ["reportTypes.list", { task_id: "task_1", limit: 5, offset: 0 }],
        ["reportTypes.retrieve", "task.result"],
        ["reportTypes.versions.retrieve", 1, { type: "task.result" }],
        [
          "reports.create",
          {
            task_id: "task_1",
            type: "task.result",
            data: {
              result: "succeeded",
              evidence: { lines: [], confidence: 0 },
              flags: [],
            },
            occurred_at: "2026-11-17T12:05:00Z",
            schema_version: 1,
            session_id: "browser_deleted",
          },
        ],
        [
          "reports.list",
          {
            task_id: "task_1",
            type: "task.result",
            limit: 20,
            offset: 0,
          },
        ],
        ["reports.retrieve", "report_1"],
      ]);
    } finally {
      await close();
    }
  });

  test("forwards report-type search and exposes ranked status on each page", async () => {
    const query = "document how a user signed in";
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(registerTaskCapabilities, {
      reportTypes: {
        list: (params: { offset: number }) => {
          calls.push(params);
          return {
            withResponse: async () => ({
              data: {
                getPaginatedItems: () => [{ type: "site.auth" }],
                has_more: params.offset === 0,
                next_offset: params.offset === 0 ? 1 : null,
              },
              response: new Response(null, {
                headers: { "X-Ranked": String(params.offset === 0) },
              }),
            }),
          };
        },
      },
    });
    try {
      for (const offset of [0, 1]) {
        const result = await client.callTool({
          name: "manage_tasks",
          arguments: {
            action: "list_report_types",
            task_id: "task_1",
            query,
            limit: 1,
            offset,
          },
        });
        expect(toolResultJSON(result)).toMatchObject({
          ranked: offset === 0,
          has_more: offset === 0,
          next_offset: offset === 0 ? 1 : null,
          items: [{ type: "site.auth" }],
        });
        expect(toolResultJSON(result).note).toContain(
          "keep query when using next_offset",
        );
      }
      for (const args of [
        {
          action: "list_report_types",
          task_id: "task_1",
          query: "x".repeat(1001),
        },
        { action: "list_report_types", task_id: "task_1", query: "" },
        { action: "list", query },
      ]) {
        expect(
          (await client.callTool({ name: "manage_tasks", arguments: args }))
            .isError,
        ).toBe(true);
      }
      expect(calls).toEqual(
        [0, 1].map((offset) => ({
          task_id: "task_1",
          query,
          limit: 1,
          offset,
        })),
      );
    } finally {
      await close();
    }
  });

  test("queries reports in the selected project and preserves optional filters and unset defaults", async () => {
    const calls: unknown[] = [];
    const groups = [
      { key: { "data.result": "succeeded" }, value: 2 },
      { key: { "data.result": null }, value: 1 },
    ];
    const { client, close } = await connectTestMcp(registerTaskCapabilities, {
      reports: {
        query: async (body: unknown, options: { signal: AbortSignal }) => {
          expect(options.signal).toBeInstanceOf(AbortSignal);
          calls.push(body);
          return { groups };
        },
      },
    });
    const filters = {
      "data.duration_ms": 0,
      "data.retried": false,
      "data.region": "test",
    };
    const task_filter = {
      metadata: { suite: "smoke" },
      browser_ids: ["browser_1", "browser_2"],
      started_after: "2026-10-31T20:00:00-04:00",
      started_before: "2026-12-01T00:00:00Z",
    };
    const aggregate = { operation: "count_distinct", field: "task_id" };
    try {
      const result = await client.callTool({
        name: "manage_tasks",
        arguments: {
          ...reportQuery,
          project: "proj_test",
          schema_version: 2,
          aggregate,
          filters,
          task_filter,
          group_limit: 1000,
        },
      });
      const body = toolResultJSON(result);
      expect(body.groups).toEqual(groups);
      expect(body.note).toContain("lags by about 75 minutes");
      expect(body.note).toContain("tasks without matching reports");
      expect(body.note).toContain("same task in multiple groups");
      expect(toolResultText(result)).toBe(JSON.stringify(body));

      await client.callTool({ name: "manage_tasks", arguments: reportQuery });
      const wrongProject = await client.callTool({
        name: "manage_tasks",
        arguments: { ...reportQuery, project: "other" },
      });
      expect(wrongProject.isError).toBe(true);
      expect(toolResultText(wrongProject)).toContain("fixed project");
      const required = {
        type: reportQuery.report_type,
        group_by: reportQuery.group_by,
        aggregate: reportQuery.aggregate,
        occurred_after: reportQuery.occurred_after,
        occurred_before: reportQuery.occurred_before,
      };
      expect(calls).toStrictEqual([
        {
          ...required,
          schema_version: 2,
          aggregate,
          filters,
          task_filter,
          limit: 1000,
        },
        required,
      ]);
    } finally {
      await close();
    }
  });

  test("rejects invalid or inapplicable query inputs before SDK calls", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(registerTaskCapabilities, {
      reports: {
        query: async () => {
          calls++;
          return { groups: [] };
        },
      },
    });
    try {
      for (const override of [
        { report_type: undefined },
        { report_type: "x".repeat(129) },
        { group_by: undefined },
        { group_by: [] },
        { group_by: ["result"] },
        { group_by: ["data.a", "data.b", "data.c", "data.d"] },
        { aggregate: undefined },
        { aggregate: { operation: "count", field: "task_id" } },
        { aggregate: { operation: "count_distinct" } },
        { aggregate: { operation: "sum" } },
        { aggregate: { operation: "median", field: "data.duration_ms" } },
        { occurred_after: "2026-11-01" },
        { occurred_before: undefined },
        { occurred_before: "2026-10-31T23:59:59Z" },
        { occurred_before: "2026-12-01T00:00:01Z" },
        { filters: { "data.result": null } },
        {
          filters: Object.fromEntries(
            Array.from({ length: 11 }, (_, i) => [`data.key_${i}`, i]),
          ),
        },
        { task_filter: { browser_ids: [""] } },
        { task_filter: { browser_ids: Array(101).fill("browser_1") } },
        {
          task_filter: {
            metadata: Object.fromEntries(
              Array.from({ length: 21 }, (_, i) => [`key_${i}`, "value"]),
            ),
          },
        },
        { task_filter: { metadata: { "": "value" } } },
        { task_filter: { started_after: "yesterday" } },
        { schema_version: 0 },
        { group_limit: 1001 },
        { task_id: "task_1" },
        { offset: 0 },
        { limit: 20 },
      ]) {
        const result = await client.callTool({
          name: "manage_tasks",
          arguments: { ...reportQuery, ...override },
        });
        expect(result.isError).toBe(true);
      }
      const list = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "list_reports",
          task_id: "task_1",
          group_limit: 2,
        },
      });
      expect(list.isError).toBe(true);
      expect(toolResultText(list)).toContain(
        "group_limit does not apply to list_reports",
      );
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });

  test("returns the query timeout code with guidance to narrow the window", async () => {
    const { client, close } = await connectTestMcp(registerTaskCapabilities, {
      reports: {
        query: async () => {
          throw APIError.generate(
            422,
            { code: "query_timeout", message: "query timed out" },
            undefined,
            new Headers(),
          );
        },
      },
    });
    try {
      const result = await client.callTool({
        name: "manage_tasks",
        arguments: reportQuery,
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain("[code: query_timeout]");
      expect(toolResultText(result)).toContain("10-second runtime limit");
      expect(toolResultText(result)).toContain(
        "try a shorter occurrence window",
      );
    } finally {
      await close();
    }
  });

  test("advertises API limits and non-destructive annotations", async () => {
    const { client, close } = await connectTestMcp(
      registerTaskCapabilities,
      {},
    );
    try {
      const { tools } = await client.listTools();
      const tool = tools.find(({ name }) => name === "manage_tasks");
      expect(JSON.stringify(tool?.inputSchema)).not.toContain('"$ref"');
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(tool?.description).toContain("list_report_types");
      expect(tool?.description).toContain("oldest first");
      expect(tool?.inputSchema.properties?.action).toMatchObject({
        enum: expect.arrayContaining(["query_reports"]),
        description: expect.stringContaining("project-wide tasks:read"),
      });
      expect(tool?.inputSchema.properties?.group_by).toMatchObject({
        minItems: 1,
        maxItems: 3,
        items: { pattern: "^data(\\.[A-Za-z0-9_]+)+$" },
      });
      expect(tool?.inputSchema.properties?.aggregate).toMatchObject({
        properties: {
          operation: { enum: ["count", "count_distinct", "sum", "avg"] },
          field: { type: "string" },
        },
        required: ["operation"],
        additionalProperties: false,
      });
      expect(tool?.inputSchema.properties?.filters).toMatchObject({
        type: "object",
        maxProperties: 10,
        additionalProperties: {
          anyOf: [
            { type: "string" },
            { type: "number" },
            { type: "boolean" },
          ],
        },
      });
      expect(tool?.inputSchema.properties?.task_filter).toMatchObject({
        properties: {
          browser_ids: { maxItems: 100 },
          metadata: {
            maxProperties: 20,
            additionalProperties: { type: "string" },
          },
          started_after: { format: "date-time" },
          started_before: { format: "date-time" },
        },
      });
      expect(tool?.inputSchema.properties?.occurred_before).toMatchObject({
        format: "date-time",
        description: expect.stringContaining("30 days"),
      });
      expect(tool?.inputSchema.properties?.group_limit).toMatchObject({
        minimum: 1,
        maximum: 1000,
        description: expect.stringContaining("default 100"),
      });
      expect(tool?.inputSchema.properties?.query).toMatchObject({
        type: "string",
        maxLength: 1000,
        description: expect.stringContaining("ranking is off when omitted"),
      });
      expect(tool?.inputSchema.properties?.description).toMatchObject({
        minLength: 1,
        maxLength: 4096,
      });
      expect(tool?.inputSchema.properties?.metadata).toMatchObject({
        type: "object",
        maxProperties: 20,
        propertyNames: { minLength: 1, maxLength: 64 },
        additionalProperties: { type: "string", maxLength: 256 },
      });
      expect(tool?.inputSchema.properties?.session_ids).toMatchObject({
        type: "array",
        maxItems: 100,
      });
      expect(
        (
          tool?.inputSchema.properties?.report_data as
            | { description?: string }
            | undefined
        )?.description,
      ).toContain("16 kb");
      expect(tool?.inputSchema.properties?.limit).toMatchObject({
        maximum: 100,
        description: expect.stringContaining("default 20"),
      });
      expect(tool?.inputSchema.properties?.offset).toMatchObject({
        minimum: 0,
      });
    } finally {
      await close();
    }
  });

  test("rejects missing, irrelevant, and oversized inputs before SDK calls", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(registerTaskCapabilities, {
      tasks: {
        create: async () => {
          calls++;
          return {};
        },
        retrieve: async () => {
          calls++;
          return {};
        },
      },
      reports: {
        create: async () => {
          calls++;
          return {};
        },
      },
    });
    try {
      const missing = await client.callTool({
        name: "manage_tasks",
        arguments: { action: "get" },
      });
      expect(missing.isError).toBe(true);
      expect(toolResultText(missing)).toContain("task_id is required");

      const irrelevant = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "get",
          task_id: "task_1",
          offset: 0,
        },
      });
      expect(irrelevant.isError).toBe(true);
      expect(toolResultText(irrelevant)).toContain(
        "offset does not apply to get",
      );

      const tooManyMetadataKeys = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "create",
          description: "Task",
          metadata: Object.fromEntries(
            Array.from({ length: 21 }, (_, index) => [`key_${index}`, "value"]),
          ),
        },
      });
      expect(tooManyMetadataKeys.isError).toBe(true);

      const oversized = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "submit_report",
          task_id: "task_1",
          report_type: "task.result",
          report_data: { value: "x".repeat(16 * 1024) },
        },
      });
      expect(oversized.isError).toBe(true);

      const longSubmitType = await client.callTool({
        name: "manage_tasks",
        arguments: {
          action: "submit_report",
          task_id: "task_1",
          report_type: "x".repeat(129),
          report_data: {},
        },
      });
      expect(longSubmitType.isError).toBe(true);
      expect(toolResultText(longSubmitType)).toContain(
        "at most 128 characters",
      );
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });
});
