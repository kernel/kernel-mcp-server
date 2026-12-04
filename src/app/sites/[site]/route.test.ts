import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/core";
import { Kernel } from "@onkernel/sdk";
import { NextRequest } from "next/server";
import { defaultMcpDependencies } from "@/lib/mcp/dependencies";
import { resetNativeOAuthForTests } from "@/lib/native-oauth";
import {
  memoryExchangeStore,
  nativeIssuer,
} from "@/lib/native-oauth.test-fixtures";

const { GET: discovery } = await import(
  "@/app/.well-known/oauth-protected-resource/sites/[site]/route"
);
const { POST } = await import("@/app/sites/[site]/route");

const SITE = "purelymail.com";
const params = (site: string) => ({ params: Promise.resolve({ site }) });

describe("/.well-known/oauth-protected-resource/sites/<site>", () => {
  test.each([
    ["https://mcp.onkernel.com", "https://auth.onkernel.com"],
    ["https://mcp.dev.onkernel.com", "https://auth.dev.onkernel.com"],
    ["http://localhost:3002", "http://localhost:3002"],
  ])("names %s/sites/<site> as the resource", async (origin, issuer) => {
    const response = await discovery(
      new NextRequest(
        `${origin}/.well-known/oauth-protected-resource/sites/${SITE}`,
      ),
      params(SITE),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const metadata = await response.json();
    expect(
      OAuthProtectedResourceMetadataSchema.safeParse(metadata).success,
    ).toBe(true);
    expect(metadata.resource).toBe(`${origin}/sites/${SITE}`);
    expect(metadata.authorization_servers).toEqual([issuer]);
    expect(metadata.authorization_endpoint).toBe(`${issuer}/authorize`);
  });

  test.each([
    "localhost",
    "PurelyMail.com",
    "a..com",
    "evil.com%2Fmcp",
    "purelymail.com\n",
  ])("rejects %s as a site", async (site) => {
    const response = await discovery(
      new NextRequest(
        `https://mcp.onkernel.com/.well-known/oauth-protected-resource/sites/x`,
      ),
      params(site),
    );
    expect(response.status).toBe(404);
  });
});

type Grant = {
  id: string;
  status: "active" | "reauth_required" | "revoked";
  site: string;
  browser_id: string;
  pack: string;
  tools: { name: string; label: string; effect: string }[];
};

describe("/sites/<site>", () => {
  const savedEnv = { ...process.env };
  const savedCreateKernelClient = defaultMcpDependencies.createKernelClient;
  let issuer: Awaited<ReturnType<typeof nativeIssuer>>;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  let grant: Grant;
  let grantResponse: () => Response;
  let apiCalls: { method: string; path: string; token: string; body?: any }[];

  // The page's live tools, already filtered by the API to the grant's tools.
  const liveTools = [
    {
      tool_ref: "ref_list_messages",
      tool: {
        name: "list_messages",
        description: "page-provided text",
        inputSchema: {
          type: "object",
          properties: { folder: { type: "string" } },
        },
      },
      source: {},
    },
    {
      tool_ref: "ref_read_message",
      tool: {
        name: "read_message",
        description: "page-provided text",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
      },
      source: {},
    },
  ];

  beforeEach(async () => {
    issuer = await nativeIssuer();
    Object.assign(process.env, issuer.env());
    resetNativeOAuthForTests(memoryExchangeStore().store);
    apiCalls = [];
    grant = {
      id: "grant_1",
      status: "active",
      site: SITE,
      browser_id: "browser_1",
      pack: "kernel/purelymail.com@1",
      tools: [
        {
          name: "list_messages",
          label: "List your messages",
          effect: "read_only",
        },
        { name: "read_message", label: "Read a message", effect: "read_only" },
        {
          name: "list_folders",
          label: "List your folders",
          effect: "read_only",
        },
      ],
    };
    grantResponse = () => Response.json(grant);
    defaultMcpDependencies.createKernelClient = (token) =>
      new Kernel({
        apiKey: token,
        baseURL: "https://api.example.test",
        maxRetries: 0,
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          const method = init?.method ?? "GET";
          apiCalls.push({
            method,
            path,
            token: new Headers(init?.headers).get("Authorization")!.slice(7),
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
          });
          if (path === "/consented_access/grants/current")
            return grantResponse();
          if (path === "/browsers/browser_1/webmcp/tools")
            return Response.json({ tools: liveTools });
          if (path === "/browsers/browser_1/webmcp/invoke")
            return Response.json({
              invocation_id: "inv_1",
              status: "completed",
              output: { messages: [] },
            });
          throw new Error(`Unexpected API request: ${method} ${path}`);
        },
      });
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => issuer.request(String(input), init ?? {})) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    defaultMcpDependencies.createKernelClient = savedCreateKernelClient;
    process.env = { ...savedEnv };
    resetNativeOAuthForTests();
  });

  const siteToken = (site = SITE, scope = "list_messages read_message") =>
    issuer.parent({
      aud: [`${issuer.config.origin}/sites/${site}`],
      scope,
      sub_kind: "end_user",
    });

  function request(
    token: string | null,
    method = "tools/list",
    rpcParams?: object,
    site = SITE,
  ) {
    return POST(
      new NextRequest(`${issuer.config.origin}/sites/${site}`, {
        method: "POST",
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: rpcParams,
        }),
      }),
      params(site),
    );
  }

  async function rpcResult(response: Response) {
    expect(response.status).toBe(200);
    const text = await response.text();
    const event = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(event ? event.slice(6) : text).result;
  }

  async function callTool(name: string, args: object = {}) {
    const result = await rpcResult(
      await request(await siteToken(), "tools/call", {
        name,
        arguments: args,
      }),
    );
    return { ...result, body: JSON.parse(result.content[0].text) };
  }

  const invokes = () =>
    apiCalls.filter((call) => call.path.endsWith("/webmcp/invoke"));

  test("challenges an unauthenticated client toward this site's resource", async () => {
    const response = await request(null);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${issuer.config.origin}/.well-known/oauth-protected-resource/sites/${SITE}"`,
    );
  });

  test("accepts only a token whose audience is this site", async () => {
    for (const token of [
      await issuer.parent(),
      await siteToken("other.com"),
      "kernel_api_key",
    ]) {
      const response = await request(token);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain(
        `/sites/${SITE}"`,
      );
    }
    expect(apiCalls).toHaveLength(0);
  });

  test("lists only the grant's tools, with KERNEL labels and page schemas", async () => {
    const token = await siteToken();
    const { tools } = await rpcResult(await request(token));
    expect(tools).toEqual([
      {
        name: "list_messages",
        title: "List your messages",
        description: "List your messages. Effect: read_only.",
        inputSchema: liveTools[0]!.tool.inputSchema,
        annotations: { title: "List your messages", readOnlyHint: true },
      },
      {
        name: "read_message",
        title: "Read a message",
        description: "Read a message. Effect: read_only.",
        inputSchema: liveTools[1]!.tool.inputSchema,
        annotations: { title: "Read a message", readOnlyHint: true },
      },
      // Granted but not registered by the page yet.
      {
        name: "list_folders",
        title: "List your folders",
        description: "List your folders. Effect: read_only.",
        inputSchema: { type: "object" },
        annotations: { title: "List your folders", readOnlyHint: true },
      },
    ]);
    // Only the exchanged API-audience token reaches the API.
    expect(apiCalls.map((call) => call.path)).toEqual([
      "/consented_access/grants/current",
      "/browsers/browser_1/webmcp/tools",
    ]);
    expect(apiCalls.every((call) => call.token !== token)).toBe(true);
    expect(issuer.requests).toHaveLength(1);
  });

  test("marks tools with other effects as not read-only", async () => {
    grant.tools = [
      { name: "send_message", label: "Send an email", effect: "sends_email" },
    ];
    const { tools } = await rpcResult(await request(await siteToken()));
    expect(tools[0].annotations.readOnlyHint).toBe(false);
    expect(tools[0].description).toBe("Send an email. Effect: sends_email.");
  });

  test("invokes a consented tool through its live tool_ref", async () => {
    const result = await callTool("list_messages", { folder: "INBOX" });
    expect(result.isError).toBe(false);
    expect(result.body).toEqual({
      invocation_id: "inv_1",
      status: "completed",
      output: { messages: [] },
    });
    expect(invokes()).toHaveLength(1);
    expect(invokes()[0]!.body).toEqual({
      tool_ref: "ref_list_messages",
      input: { folder: "INBOX" },
      timeout_sec: 60,
    });
  });

  test("refuses a tool the user did not approve without calling the browser", async () => {
    const result = await callTool("send_message", { to: "a@b.c" });
    expect(result.isError).toBe(true);
    expect(result.body).toEqual({
      error: "not_consented",
      message: "the user did not approve send_message",
    });
    expect(apiCalls.map((call) => call.path)).toEqual([
      "/consented_access/grants/current",
    ]);
  });

  test.each(["reauth_required", "revoked"] as const)(
    "a %s grant fails calls with that error",
    async (status) => {
      grant.status = status;
      const result = await callTool("list_messages");
      expect(result.isError).toBe(true);
      expect(result.body.error).toBe(status);
      expect(invokes()).toHaveLength(0);
    },
  );

  test("a consented tool the page has not registered is unavailable", async () => {
    const result = await callTool("list_folders");
    expect(result.body.error).toBe("tool_unavailable");
    expect(invokes()).toHaveLength(0);
  });

  test("an invoke the API refuses is a tool error, never retried", async () => {
    const createKernelClient = defaultMcpDependencies.createKernelClient;
    defaultMcpDependencies.createKernelClient = (token) => {
      const client = createKernelClient(token);
      client.browsers.webmcp.invokeTool = () => {
        throw new Kernel.NotFoundError(
          404,
          { code: "not_found", message: "tool not found" },
          "tool not found",
          new Headers(),
        );
      };
      return client;
    };
    const result = await callTool("read_message", { id: "1" });
    expect(result.isError).toBe(true);
    expect(result.body.error).toBe("not_found");
    expect(result.body.message).toContain("do not retry automatically");
  });

  test("returns 403 when the grant is for another site", async () => {
    grant.site = "other.com";
    const response = await request(await siteToken());
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("site_mismatch");
  });

  test("maps grant lookup failures", async () => {
    const cases: [number, number, string][] = [
      [401, 401, "invalid_token"],
      [404, 403, "not_a_grant"],
      [500, 503, "temporarily_unavailable"],
    ];
    for (const [upstream, status, error] of cases) {
      grantResponse = () =>
        Response.json({ code: "x", message: "x" }, { status: upstream });
      const response = await request(await siteToken());
      expect(response.status).toBe(status);
      expect((await response.json()).error).toBe(error);
    }
  });
});
