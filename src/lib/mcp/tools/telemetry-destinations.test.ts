import { describe, expect, test } from "bun:test";
import { APIError } from "@onkernel/sdk";
import { organizationWideAuthInfo } from "@/lib/mcp/auth-context.test-fixtures";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerTelemetryDestinationTools } from "@/lib/mcp/tools/telemetry-destinations";

const endpoint = "https://collector.example.test/otlp";
const destination = {
  id: "otlp_1",
  name: "ops",
  endpoint,
  headers: { Authorization: "private-ingestion-key" },
  consecutive_failures: 0,
};

describe("manage_telemetry_destinations", () => {
  test("project credentials can select a destination without receiving header values", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerTelemetryDestinationTools,
      {
        telemetry: {
          destinations: {
            list: async (params: unknown) => {
              calls.push(params);
              return {
                getPaginatedItems: () => [destination],
                has_more: false,
                next_offset: null,
              };
            },
            retrieve: async (id: string) => {
              calls.push(id);
              return destination;
            },
          },
        },
      },
    );
    const call = (action: string, args: Record<string, unknown>) =>
      client.callTool({
        name: "manage_telemetry_destinations",
        arguments: { action, ...args },
      });
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_telemetry_destinations",
      );
      expect(tool?.inputSchema.properties?.action).toMatchObject({
        enum: ["list", "get", "create", "update", "delete"],
      });
      expect(tool?.inputSchema.properties).not.toHaveProperty("headers");
      const list = await call("list", { name: "ops", query: "op", offset: 0 });
      const get = await call("get", { id_or_name: "ops" });
      for (const response of [list, get])
        expect(JSON.stringify(response)).not.toContain("private-ingestion-key");
      expect(toolResultJSON(list).items[0]).toMatchObject({
        consecutive_failures: 0,
        header_names: ["Authorization"],
      });
      expect(toolResultJSON(get).note).toContain(
        'manage_browsers action "create"',
      );
      expect((await call("create", { name: "ops", endpoint })).isError).toBe(
        true,
      );
      expect((await call("list", { query: "" })).isError).toBe(true);
      expect(calls).toEqual([{ name: "ops", query: "op", offset: 0 }, "ops"]);
    } finally {
      await close();
    }
  });

  test("organization callers can create or edit metadata, but cannot set credentials or redirect an existing export", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerTelemetryDestinationTools,
      {
        telemetry: {
          destinations: {
            create: async (body: unknown, options: { maxRetries: number }) => {
              calls.push(["create", body, options.maxRetries]);
              return destination;
            },
            update: async (id: string, body: unknown) => {
              calls.push(["update", id, body]);
              return destination;
            },
            delete: async (id: string) => {
              calls.push(["delete", id]);
              throw APIError.generate(
                409,
                { message: "private-ingestion-key" },
                undefined,
                new Headers(),
              );
            },
          },
        },
      },
      organizationWideAuthInfo(),
    );
    const call = (args: Record<string, unknown>) =>
      client.callTool({
        name: "manage_telemetry_destinations",
        arguments: args,
      });
    try {
      expect(
        (await call({ action: "create", name: "ops", endpoint })).isError,
      ).toBeUndefined();
      expect(
        (await call({ action: "update", id_or_name: "ops", description: "" }))
          .isError,
      ).toBeUndefined();
      const conflict = await call({ action: "delete", id_or_name: "ops" });
      expect(toolResultText(conflict)).toContain("deletion is blocked");
      expect(toolResultText(conflict)).not.toContain("private-ingestion-key");
      const { tools } = await client.listTools();
      const tool = tools.find(
        ({ name }) => name === "manage_telemetry_destinations",
      );
      expect(tool?.inputSchema.properties?.endpoint).toMatchObject({
        description: expect.stringContaining("omit username, password"),
      });
      for (const args of [
        { action: "create", name: "ops", endpoint: `${endpoint}/v1/logs` },
        {
          action: "create",
          name: "ops",
          endpoint: `${endpoint}?token=test-only`,
        },
        {
          action: "create",
          name: "ops",
          endpoint: "https://user:test-only@collector.example.test",
        },
        {
          action: "create",
          name: "ops",
          endpoint,
          headers: { Authorization: "test-only" },
        },
        { action: "update", id_or_name: "ops", endpoint },
      ])
        expect((await call(args)).isError).toBe(true);
      expect(calls).toEqual([
        ["create", { name: "ops", endpoint }, 0],
        ["update", "ops", { description: "" }],
        ["delete", "ops"],
      ]);
    } finally {
      await close();
    }
  });
});
