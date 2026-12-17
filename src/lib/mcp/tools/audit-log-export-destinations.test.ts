import { describe, expect, test } from "bun:test";
import { Kernel } from "@onkernel/sdk";
import { organizationWideAuthInfo } from "@/lib/mcp/auth-context.test-fixtures";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerAuditLogTools } from "@/lib/mcp/tools/audit-logs";

const name = "manage_audit_log_export_destinations";
const path = "/audit-logs/export/destinations";
const destination_id = "destination_1";
const settings = {
  bucket: "approved-test-bucket",
  region: "us-east-1",
  prefix: "",
  role_arn: "arn:aws:iam::123456789012:role/test",
};
const destination = {
  id: destination_id,
  type: "s3",
  format: "jsonl.gz",
  status: "paused",
  external_id: "test-external-id",
  consecutive_failures: 0,
  ...settings,
};

async function connectDestinations(responses: Response[]) {
  const requests: Array<{
    path: string;
    method: string | undefined;
    query: Record<string, string>;
    body: unknown;
  }> = [];
  const sdk = new Kernel({
    apiKey: "test-only",
    baseURL: "https://api.example.test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({
        path: url.pathname,
        method: init?.method,
        query: Object.fromEntries(url.searchParams),
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const response = responses.shift();
      if (!response) throw new Error("unexpected audit export request");
      return response;
    },
  });
  const mcp = await connectTestMcp(
    registerAuditLogTools,
    sdk,
    organizationWideAuthInfo(),
  );
  return {
    ...mcp,
    requests,
    call: (arguments_: Record<string, unknown>) =>
      mcp.client.callTool({ name, arguments: arguments_ }),
  };
}

describe(name, () => {
  test("registers one organization destination tool and sends all six SDK requests", async () => {
    const fixture = await connectDestinations([
      Response.json({ ...destination, credentials: "not projected" }),
      Response.json([destination], {
        headers: { "x-has-more": "true", "x-next-offset": "1" },
      }),
      Response.json(destination),
      Response.json({ success: true, stage: "complete" }),
      Response.json({ ...destination, status: "active" }),
      new Response(null, { status: 204 }),
    ]);
    try {
      const { tools } = await fixture.client.listTools();
      const tool = tools.find((tool) => tool.name === name);
      expect(tool?.inputSchema.properties?.action).toMatchObject({
        enum: ["create", "list", "get", "test", "update", "delete"],
      });
      expect(tool?.inputSchema.properties?.limit).toMatchObject({
        maximum: 100,
      });
      expect(tool?.inputSchema.properties?.offset).toMatchObject({
        minimum: 0,
      });
      expect(tool?.inputSchema.properties?.prefix).toMatchObject({
        maxLength: 512,
      });
      expect(tool?.inputSchema.properties).not.toHaveProperty("project");
      expect(tool?.annotations?.destructiveHint).toBe(true);

      const create = toolResultJSON(
        await fixture.call({ action: "create", ...settings }),
      );
      expect(create).toMatchObject({
        ...destination,
        note: expect.stringContaining("sts:ExternalId"),
      });
      expect(create).not.toHaveProperty("credentials");
      expect(
        toolResultJSON(
          await fixture.call({ action: "list", limit: 1, offset: 0 }),
        ),
      ).toEqual({
        items: [destination],
        has_more: true,
        next_offset: 1,
      });
      expect(
        toolResultJSON(await fixture.call({ action: "get", destination_id })),
      ).toMatchObject({
        ...destination,
        note: expect.stringContaining("never backfills"),
      });
      expect(
        toolResultJSON(
          await fixture.call({ action: "test", destination_id }),
        ),
      ).toMatchObject({
        success: true,
        stage: "complete",
        note: expect.stringContaining('action "update"'),
      });
      expect(
        toolResultJSON(
          await fixture.call({
            action: "update",
            destination_id,
            status: "active",
            kms_key_id: "",
          }),
        ),
      ).toMatchObject({ status: "active" });
      expect(
        toolResultText(
          await fixture.call({ action: "delete", destination_id }),
        ),
      ).toContain("upload already in progress may still complete");

      expect(fixture.requests).toEqual([
        {
          path,
          method: "POST",
          query: {},
          body: { ...settings, type: "s3", format: "jsonl.gz" },
        },
        {
          path,
          method: "GET",
          query: { limit: "1", offset: "0" },
          body: undefined,
        },
        {
          path: `${path}/${destination_id}`,
          method: "GET",
          query: {},
          body: undefined,
        },
        {
          path: `${path}/${destination_id}/test`,
          method: "POST",
          query: {},
          body: undefined,
        },
        {
          path: `${path}/${destination_id}`,
          method: "PATCH",
          query: {},
          body: { status: "active", kms_key_id: "" },
        },
        {
          path: `${path}/${destination_id}`,
          method: "DELETE",
          query: {},
          body: undefined,
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("preserves a failed probe and gives conflict recovery without raw errors or retries", async () => {
    const fixture = await connectDestinations([
      Response.json({
        success: false,
        stage: "put_object",
        error: { code: "put_object_failed", message: "not projected" },
      }),
      Response.json({ message: "not projected" }, { status: 409 }),
    ]);
    try {
      expect(
        toolResultJSON(
          await fixture.call({ action: "test", destination_id }),
        ),
      ).toEqual({
        success: false,
        stage: "put_object",
        error_code: "put_object_failed",
        note: expect.stringContaining("kms permissions"),
      });
      const conflict = await fixture.call({
        action: "update",
        destination_id,
        status: "paused",
      });
      expect(conflict.isError).toBe(true);
      expect(toolResultText(conflict)).toContain('action "get"');
      expect(toolResultText(conflict)).not.toContain("not projected");
      expect(fixture.requests).toHaveLength(2);
    } finally {
      await fixture.close();
    }
  });

  test("requires organization scope and rejects inputs that don't apply to the action", async () => {
    const scoped = await connectTestMcp(registerAuditLogTools, {});
    try {
      const result = await scoped.client.callTool({
        name,
        arguments: { action: "list" },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        "organization-wide connection",
      );
      expect(scoped.tokens).toEqual([]);
    } finally {
      await scoped.close();
    }
    const fixture = await connectDestinations([]);
    try {
      for (const args of [
        { action: "create", ...settings, status: "active" },
        { action: "create", ...settings, bucket: "ab" },
        { action: "create", ...settings, prefix: undefined },
        { action: "update", destination_id },
        { action: "test" },
        { action: "get", destination_id, offset: 0 },
        { action: "list", limit: 101 },
        { action: "list", project_id: "proj_test" },
      ]) {
        expect((await fixture.call(args)).isError).toBe(true);
      }
      expect(fixture.requests).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
});
