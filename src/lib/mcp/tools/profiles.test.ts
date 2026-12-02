import { expect, test } from "bun:test";
import { APIError } from "@onkernel/sdk";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerProfileCapabilities } from "@/lib/mcp/tools/profiles";

test("creates an empty profile with an optional name, and reports a paused storage backend", async () => {
  const calls: unknown[] = [];
  const { client, close } = await connectTestMcp(registerProfileCapabilities, {
    profiles: {
      create: async (
        body: { name?: string },
        options: { maxRetries: number },
      ) => {
        calls.push([body, options.maxRetries]);
        if (body.name === "paused")
          throw APIError.generate(
            409,
            { code: "profile_storage_unavailable" },
            undefined,
            new Headers(),
          );
        return { id: "prf_1", name: body.name ?? "prf_1" };
      },
    },
  });
  const call = (params: Record<string, unknown>) =>
    client.callTool({
      name: "manage_profiles",
      arguments: { action: "create", ...params },
    });
  try {
    const tool = (await client.listTools()).tools.find(
      ({ name }) => name === "manage_profiles",
    );
    expect(JSON.stringify(tool?.inputSchema.properties?.action)).toContain(
      '"create"',
    );
    expect(toolResultJSON(await call({}))).toEqual({
      id: "prf_1",
      name: "prf_1",
    });
    expect(
      toolResultJSON(await call({ profile_name: "existing-name" })).name,
    ).toBe("existing-name");
    const paused = await call({ profile_name: "paused" });
    expect(paused.isError).toBe(true);
    expect(toolResultText(paused)).toContain("that storage is paused");
    const empty = await call({ profile_name: "" });
    expect(empty.isError).toBe(true);
    expect(toolResultText(empty)).toContain("profile_name cannot be empty");
    expect((await call({ update_existing: false })).isError).toBe(true);
    expect(calls).toEqual([
      [{}, 0],
      [{ name: "existing-name" }, 0],
      [{ name: "paused" }, 0],
    ]);
  } finally {
    await close();
  }
});
