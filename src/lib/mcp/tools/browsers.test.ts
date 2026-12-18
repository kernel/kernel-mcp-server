/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test";
import { APIError, Kernel } from "@onkernel/sdk";
import type { BrowserPageCrashedEvent } from "@onkernel/sdk/resources/browsers/telemetry";
import {
  connectTestMcp,
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { registerBrowserCapabilities } from "@/lib/mcp/tools/browsers";

const event = {
  seq: 42,
  event: {
    ts: 1_700_000_000_000_000,
    category: "network",
    type: "network_response",
    source: { service: "cdp" },
    truncated: true,
    data: {
      headers: { "set-cookie": "secret" },
      post_data: "query=secret",
      body: '{"result":"complete"}',
      status: 200,
    },
  },
};

function telemetryClient(queries: unknown[], items: unknown[] = [event]) {
  return {
    browsers: {
      telemetry: {
        events: async (_sessionId: string, query: unknown) => {
          queries.push(query);
          return {
            getPaginatedItems: () => items,
            has_more: true,
            next_offset: 43,
          };
        },
      },
    },
  };
}

type TextResourceResult = {
  contents: Array<{ text: string }>;
};

describe("manage_browsers telemetry", () => {
  test("re-fetches a cursor page without compaction", async () => {
    const queries: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries),
    );
    const page = {
      action: "get_telemetry",
      session_id: "brr_123",
      categories: ["network"],
      offset: 41,
      limit: 1,
      order: "asc",
    };

    try {
      const compact = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: page,
        }),
      );
      const raw = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: compact.raw_replay_best_effort,
        }),
      );

      expect(compact.items).toEqual([
        {
          seq: 42,
          ts: 1_700_000_000_000_000,
          time: "2023-11-14T22:13:20.000Z",
          category: "network",
          type: "network_response",
          source: { service: "cdp" },
          data: { status: 200 },
          truncated: true,
          omitted_fields: ["headers", "post_data", "body"],
        },
      ]);
      expect(compact.raw_replay_best_effort).toEqual({
        ...page,
        compact: false,
      });
      expect(raw).toEqual({
        items: [event],
        has_more: true,
        next_offset: 43,
      });
      expect(queries).toEqual([
        {
          limit: 1,
          category: ["network"],
          offset: 41,
          order: "asc",
        },
        {
          limit: 1,
          category: ["network"],
          offset: 41,
          order: "asc",
        },
      ]);
    } finally {
      await close();
    }
  });

  test("preserves API time and tail semantics", async () => {
    const queries: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries),
    );

    try {
      const descending = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "get_telemetry",
            session_id: "brr_123",
            categories: ["network"],
            limit: 1,
            order: "desc",
          },
        }),
      );
      const relative = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "get_telemetry",
            session_id: "brr_123",
            categories: ["network"],
            since: "30m",
            until: "5m",
            limit: 1,
          },
        }),
      );

      expect(queries).toEqual([
        { limit: 1, category: ["network"], order: "desc" },
        {
          limit: 1,
          category: ["network"],
          since: "30m",
          until: "5m",
        },
      ]);
      expect(descending.raw_replay_best_effort).not.toHaveProperty("until");
      expect(relative.raw_replay_best_effort).toMatchObject({
        since: "30m",
        until: "5m",
        compact: false,
      });
    } finally {
      await close();
    }
  });

  test("forwards event-type filters and preserves new captcha metadata", async () => {
    const queries: unknown[] = [];
    const captchaEvent = {
      seq: 43,
      event: {
        ts: 1_700_000_000_000_001,
        category: "captcha",
        type: "captcha_solve_result",
        source: { service: "captcha" },
        data: { captcha_provider: "binance", media: "video" },
      },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries, [captchaEvent]),
    );

    try {
      const result = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "get_telemetry",
            session_id: "brr_123",
            categories: ["captcha", "platform"],
            event_types: ["captcha_solve_result"],
            limit: 1,
          },
        }),
      );

      expect(queries).toEqual([
        {
          limit: 1,
          category: ["captcha", "platform"],
          type: ["captcha_solve_result"],
          since: "1970-01-01T00:00:00Z",
        },
      ]);
      expect(result.items[0].data).toEqual({
        captcha_provider: "binance",
        media: "video",
      });
      expect(result.raw_replay_best_effort.event_types).toEqual([
        "captcha_solve_result",
      ]);
    } finally {
      await close();
    }
  });

  test("preserves renderer crash details, including zero and omitted codes", async () => {
    const pageCrash = {
      type: "page_crashed",
      category: "page",
      ts: 1_700_000_000_000_000,
      source: {
        kind: "cdp",
        metadata: {
          target_id: "page1",
          target_type: "page",
          cdp_session_id: "s1",
        },
      },
      data: {
        target_id: "page1",
        target_type: "page",
        url: "https://example.test",
        status: "crashed",
        error_code: 0,
      },
    } satisfies BrowserPageCrashedEvent;
    const workerCrash = {
      ...pageCrash,
      source: {
        kind: "cdp",
        metadata: { target_id: "worker1", target_type: "worker" },
      },
      data: {
        target_id: "worker1",
        target_type: "worker",
        url: "https://example.test/worker",
      },
    } satisfies BrowserPageCrashedEvent;
    const items = [
      { seq: 41, event: pageCrash },
      { seq: 42, event: workerCrash },
    ];
    const queries: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries, items),
    );
    const args = {
      action: "get_telemetry",
      session_id: "brr_test",
      categories: ["page"],
      event_types: ["page_crashed"],
      limit: 2,
    };
    try {
      const compact = toolResultJSON(
        await client.callTool({ name: "manage_browsers", arguments: args }),
      );
      expect(
        compact.items.map(({ data, source }: BrowserPageCrashedEvent) => ({
          data,
          source,
        })),
      ).toEqual([
        { data: pageCrash.data, source: pageCrash.source },
        { data: workerCrash.data, source: workerCrash.source },
      ]);
      expect(compact.note).toContain("0 means no specific code");
      const raw = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: { ...args, compact: false },
        }),
      );
      expect(raw.items).toEqual(items);
      expect(queries).toEqual(
        Array(2).fill({
          category: ["page"],
          type: ["page_crashed"],
          limit: 2,
          since: "1970-01-01T00:00:00Z",
        }),
      );
    } finally {
      await close();
    }
  });

  test("requires an explicit small raw limit", async () => {
    const queries: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries),
    );

    try {
      const missing = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get_telemetry",
          session_id: "brr_123",
          categories: ["network"],
          compact: false,
        },
      });
      const tooLarge = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get_telemetry",
          session_id: "brr_123",
          categories: ["network"],
          limit: 6,
          compact: false,
        },
      });

      expect(missing.isError).toBeTrue();
      expect(toolResultText(missing)).toContain(
        "explicit limit between 1 and 5",
      );
      expect(tooLarge.isError).toBeTrue();
      expect(toolResultText(tooLarge)).toContain(
        "explicit limit between 1 and 5",
      );
      expect(queries).toEqual([]);
    } finally {
      await close();
    }
  });

  test("caps the serialized raw response", async () => {
    const queries: unknown[] = [];
    const oversizedEvents = [1, 2, 3].map((seq) => ({
      ...event,
      seq,
      event: {
        ...event.event,
        data: { body: "x".repeat(400_000) },
      },
    }));
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries, oversizedEvents),
    );

    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get_telemetry",
          session_id: "brr_123",
          categories: ["network"],
          limit: 3,
          compact: false,
        },
      });

      expect(result.isError).toBeTrue();
      expect(toolResultText(result)).toContain(
        "raw telemetry response exceeds 1048576 bytes",
      );
    } finally {
      await close();
    }
  });

  test("keeps screenshot PNGs out of raw JSON", async () => {
    const queries: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries),
    );

    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get_telemetry",
          session_id: "brr_123",
          categories: ["screenshot"],
          limit: 1,
          compact: false,
        },
      });

      expect(result.isError).toBeTrue();
      expect(toolResultText(result)).toContain(
        "does not support the screenshot category",
      );
      expect(queries).toEqual([]);
    } finally {
      await close();
    }
  });

  test("rejects PNG fields returned under another category", async () => {
    const queries: unknown[] = [];
    const pngEvent = {
      ...event,
      event: { ...event.event, data: { png: "base64" } },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries, [pngEvent]),
    );

    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get_telemetry",
          session_id: "brr_123",
          categories: ["network"],
          limit: 1,
          compact: false,
        },
      });

      expect(result.isError).toBeTrue();
      expect(toolResultText(result)).toContain(
        "raw screenshot pngs are not available",
      );
      expect(queries).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test("preserves the payment reveal proxy error and documents its meaning", async () => {
    const queries: unknown[] = [];
    const proxyError = {
      seq: 44,
      event: {
        ts: 1_700_000_000_000_002,
        category: "network",
        type: "browser_proxy_error",
        source: { service: "proxy" },
        data: { code: "payment_reveal_refused" },
      },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      telemetryClient(queries, [proxyError]),
    );

    try {
      const result = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "get_telemetry",
            session_id: "brr_123",
            categories: ["network"],
            limit: 1,
          },
        }),
      );
      expect(result.items[0].data).toEqual({
        code: "payment_reveal_refused",
      });

      const { tools } = await client.listTools();
      const tool = tools.find(({ name }) => name === "manage_browsers");
      const categories = tool?.inputSchema.properties?.categories as
        | { description?: string }
        | undefined;
      expect(categories?.description).toContain("payment_window_expired");
      expect(categories?.description).toContain("payment_reveal_refused");
      expect(categories?.description).toContain("raw_code");
    } finally {
      await close();
    }
  });

  test("documents bounded best-effort raw replay", async () => {
    const kernelClient = { browsers: {} };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      kernelClient,
    );

    try {
      const tools = await client.listTools();
      const tool = tools.tools.find(({ name }) => name === "manage_browsers");
      const compact = tool?.inputSchema.properties?.compact as
        | { description?: string }
        | undefined;

      expect(compact?.description).toContain(
        "body, headers, post_data, or png",
      );
      expect(compact?.description).toContain("raw_replay_best_effort");
      expect(compact?.description).toContain(
        "late events or retention may change results",
      );
      expect(compact?.description).toContain("limit<=5");
      expect(compact?.description).toContain("1 mib");
    } finally {
      await close();
    }
  });
});

describe("manage_browsers proxy routes", () => {
  test("advertises create-only route selection and host matching", async () => {
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {},
    );
    try {
      const { tools } = await client.listTools();
      const browser = tools.find(({ name }) => name === "manage_browsers");
      const network = browser?.inputSchema.properties?.network as
        | { properties?: Record<string, unknown> }
        | undefined;
      const routes = network?.properties?.proxy_routes as
        | {
            description?: string;
            maxItems?: number;
            items?: {
              properties?: { hosts?: { minItems?: number; maxItems?: number } };
            };
          }
        | undefined;
      expect(routes?.maxItems).toBe(10);
      expect(routes?.items?.properties?.hosts).toMatchObject({
        minItems: 1,
        maxItems: 50,
      });
      expect(routes?.description).toContain("subdomains only, not the apex");
      expect(routes?.description).toContain("including to start_url");
      expect(routes?.description).toContain("fail closed");
    } finally {
      await close();
    }
  });

  test("passes routes and the top-level proxy through SDK create and returns the SDK network on create/get", async () => {
    const requests: unknown[] = [];
    const network = {
      proxy_routes: [
        { hosts: ["example.com", "*.example.org"], proxy: { id: "prx_route" } },
      ],
    };
    const browser = {
      session_id: "brr_123",
      leased_at: "2026-08-08T00:05:00Z",
      network,
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            requests.push(params);
            return browser;
          },
          retrieve: async () => browser,
        },
      },
    );

    try {
      const proxy_routes = [
        { hosts: ["example.com", "*.example.org"], proxy: { id: "prx_route" } },
        { hosts: ["other.example.com"], proxy: { name: "backup" } },
      ];
      const created = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "create",
            proxy: { id: "prx_default" },
            network: { proxy_routes },
          },
        }),
      );
      expect(requests).toEqual([
        { proxy: { id: "prx_default" }, network: { proxy_routes } },
      ]);
      expect(created.browser.network).toEqual(network);
      expect(created.browser.leased_at).toBe("2026-08-08T00:05:00Z");
      const retrieved = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: { action: "get", session_id: "brr_123" },
        }),
      );
      expect(retrieved.network).toEqual(network);
      expect(retrieved.leased_at).toBe("2026-08-08T00:05:00Z");
    } finally {
      await close();
    }
  });

  test("rejects invalid route selectors and bounded arrays before SDK create", async () => {
    let creates = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            creates++;
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const invalid = [
        [{ hosts: ["example.com"] }],
        [{ hosts: ["example.com"], proxy: { id: "one", name: "two" } }],
        [{ hosts: [], proxy: { id: "one" } }],
        [{ hosts: Array(51).fill("example.com"), proxy: { id: "one" } }],
        Array.from({ length: 11 }, () => ({
          hosts: ["example.com"],
          proxy: { id: "one" },
        })),
      ];
      for (const proxy_routes of invalid) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", network: { proxy_routes } },
        });
        expect(result.isError).toBe(true);
      }
      expect(creates).toBe(0);
    } finally {
      await close();
    }
  });

  test("passes network.proxy_routes through SDK create unchanged", async () => {
    const requests: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            requests.push(params);
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const network = {
        private_hosts: ["*.preview.example.ts.net", "100.64.0.0/10"],
        proxy_routes: [
          { hosts: ["example.com"], proxy: { id: "prx_route" } },
          { hosts: ["*.example.org"], proxy: { name: "backup" } },
        ],
      };
      for (const args of [
        { proxy: { name: "default" }, network },
        { network: { private_hosts: [] } },
      ]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", ...args },
        });
        expect(result.isError).toBeFalsy();
      }
      expect(requests).toEqual([
        { proxy: { name: "default" }, network },
        { network: { private_hosts: [] } },
      ]);
    } finally {
      await close();
    }
  });

  test("rejects invalid network routes before SDK create", async () => {
    let creates = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            creates++;
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const cases: Array<[Record<string, unknown>, string]> = [
        [
          {
            network: { proxy_routes: [{ hosts: ["example.com"], proxy: {} }] },
          },
          "network.proxy_routes[0].proxy requires exactly one of id or name",
        ],
        [
          {
            network: {
              proxy_routes: [
                {
                  hosts: ["example.com"],
                  proxy: { id: "prx_route", name: "backup" },
                },
              ],
            },
          },
          "network.proxy_routes[0].proxy requires exactly one of id or name",
        ],
        [
          {
            proxy_routes: [{ hosts: ["example.com"], proxy_id: "prx_route" }],
          },
          "proxy_routes was removed; use `network.proxy_routes` instead.",
        ],
      ];
      for (const [args, message] of cases) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", ...args },
        });
        expect(result.isError).toBe(true);
        expect(toolResultText(result)).toContain(message);
      }
      expect(creates).toBe(0);
    } finally {
      await close();
    }
  });

  test.each([
    { memory: "16GiB" },
    { video_memory: "6GiB" },
    { region: "us-west" },
  ])("rejects creation-only %p on update", async (extra) => {
    let updates = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          update: async () => {
            updates++;
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: { action: "update", session_id: "brr_123", ...extra },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toBe(
        "error: memory, video_memory, and region are creation-only.",
      );
      expect(updates).toBe(0);
    } finally {
      await close();
    }
  });

  test("rejects a removed flat proxy input with its replacement", async () => {
    let updates = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          update: async () => {
            updates++;
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_123",
          name: "renamed",
          clear_proxy: true,
        },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        'clear_proxy was removed; use `proxy: { mode: "auto" }` instead.',
      );
      expect(updates).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers egress allowlist", () => {
  test("advertises a bounded allowlist that update can clear with null", async () => {
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {},
    );
    try {
      const { tools } = await client.listTools();
      const browser = tools.find(({ name }) => name === "manage_browsers");
      const network = browser?.inputSchema.properties?.network as
        | { properties?: Record<string, unknown> }
        | undefined;
      const allowedHosts = network?.properties?.allowed_hosts as
        | { anyOf?: unknown[]; description?: string }
        | undefined;
      expect(allowedHosts?.anyOf).toContainEqual(
        expect.objectContaining({ type: "array", minItems: 1, maxItems: 100 }),
      );
      expect(allowedHosts?.anyOf).toContainEqual({ type: "null" });
      expect(allowedHosts?.description).toContain("network_policy_denied");
      expect(allowedHosts?.description).toContain("null removes it");
    } finally {
      await close();
    }
  });

  test("passes network.allowed_hosts through SDK create", async () => {
    const requests: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            requests.push(params);
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const network = {
        private_hosts: ["*.preview.example.ts.net"],
        allowed_hosts: ["example.com", "*.example.com", "8.8.8.8"],
      };
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          start_url: "https://example.com",
          network,
        },
      });
      expect(result.isError).toBeFalsy();
      expect(requests).toEqual([{ network, start_url: "https://example.com" }]);
    } finally {
      await close();
    }
  });

  test("replaces or removes the allowlist through SDK update", async () => {
    const updates: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          update: async (sessionId: string, params: unknown) => {
            updates.push([sessionId, params]);
            return { session_id: sessionId };
          },
        },
      },
    );
    try {
      for (const allowed_hosts of [["example.com"], null]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "update",
            session_id: "brr_123",
            network: { allowed_hosts },
          },
        });
        expect(result.isError).toBeFalsy();
      }
      expect(updates).toEqual([
        ["brr_123", { network: { allowed_hosts: ["example.com"] } }],
        ["brr_123", { network: { allowed_hosts: null } }],
      ]);
    } finally {
      await close();
    }
  });

  test("rejects invalid allowlist requests without calling the SDK", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
          update: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const cases: Array<[Record<string, unknown>, string?]> = [
        [{ action: "create", network: { allowed_hosts: null } }, "update-only"],
        [{ action: "create", network: { allowed_hosts: [] } }],
        [
          {
            action: "create",
            network: { allowed_hosts: Array(101).fill("example.com") },
          },
        ],
        [
          {
            action: "update",
            session_id: "brr_123",
            network: { allowed_hosts: ["example.com"], private_hosts: [] },
          },
          "creation-only",
        ],
        [
          {
            action: "update",
            session_id: "brr_123",
            network: { proxy_routes: [] },
          },
          "creation-only",
        ],
        [
          { action: "update", session_id: "brr_123", network: {} },
          "at least one update field is required",
        ],
      ];
      for (const [args, message] of cases) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: args,
        });
        expect(result.isError).toBe(true);
        if (message) expect(toolResultText(result)).toContain(message);
      }
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers proxy", () => {
  test("passes the proxy config through SDK create and update", async () => {
    const creates: unknown[] = [];
    const updates: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            creates.push(params);
            return { session_id: "brr_123" };
          },
          update: async (sessionId: string, params: unknown) => {
            updates.push([sessionId, params]);
            return { session_id: sessionId };
          },
        },
      },
    );
    try {
      for (const proxy of [{ name: "residential" }, { id: "prx_123" }]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", proxy },
        });
        expect(result.isError).toBeFalsy();
      }
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_123",
          proxy: { mode: "direct" },
        },
      });
      expect(result.isError).toBeFalsy();
      expect(creates).toEqual([
        { proxy: { name: "residential" } },
        { proxy: { id: "prx_123" } },
      ]);
      expect(updates).toEqual([["brr_123", { proxy: { mode: "direct" } }]]);
    } finally {
      await close();
    }
  });

  test("rejects ambiguous proxy selection without calling the SDK", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
          update: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
        },
      },
    );
    try {
      const invalid = [
        { action: "create", proxy: {} },
        { action: "create", proxy: { id: "prx_123", name: "residential" } },
        {
          action: "create",
          proxy: { name: "residential" },
          proxy_id: "prx_123",
        },
        {
          action: "update",
          session_id: "brr_123",
          proxy: { name: "residential" },
          proxy_id: "prx_123",
        },
        {
          action: "update",
          session_id: "brr_123",
          proxy: { mode: "default" },
          disable_default_proxy: false,
        },
      ];
      for (const args of invalid) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: args,
        });
        expect(result.isError).toBe(true);
      }
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers location, memory, and conditional allowlists", () => {
  test("forwards create and update fields including false and null", async () => {
    const creates: unknown[] = [];
    const updates: unknown[] = [];
    const revision = "a".repeat(64);
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            creates.push(params);
            return { session_id: "brr_123" };
          },
          update: async (sessionId: string, params: unknown) => {
            updates.push([sessionId, params]);
            return { session_id: sessionId };
          },
        },
      },
    );

    try {
      const telemetry = {
        enabled: true,
        browser: {
          control: { enabled: false },
          screenshot: { enabled: true },
        },
        export: {
          otlp: { destination: { id: "otel_1" } },
        },
        storage: { enabled: false },
      };
      const extensions = [{ id: "ext_1" }, { name: "second-extension" }];
      const stopNetworkCapture = { browser: { network: { enabled: false } } };
      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          headless: false,
          memory: "8GiB",
          start_replay: false,
          extensions,
          telemetry,
          location: {
            timezone: "America/Los_Angeles",
            locale: "en-US",
          },
        },
      });
      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          gpu: true,
          video_memory: "6GiB",
        },
      });
      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_123",
          location: { timezone: null, locale: "fr-FR" },
          telemetry: { enabled: false },
          network: {
            allowed_hosts: null,
            expected_allowlist_revision: revision,
            mutation_id: "allowlist_retry_0",
          },
        },
      });

      const disabled = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_123",
          telemetry: stopNetworkCapture,
        },
      });
      expect(disabled.isError).toBeUndefined();

      expect(creates).toEqual([
        {
          headless: false,
          memory: "8GiB",
          start_replay: false,
          extensions,
          telemetry,
          location: {
            timezone: "America/Los_Angeles",
            locale: "en-US",
          },
        },
        { gpu: true, video_memory: "6GiB" },
      ]);
      expect(updates).toEqual([
        [
          "brr_123",
          {
            location: { timezone: null, locale: "fr-FR" },
            telemetry: { enabled: false },
            network: {
              allowed_hosts: null,
              expected_allowlist_revision: revision,
              mutation_id: "allowlist_retry_0",
            },
          },
        ],
        ["brr_123", { telemetry: stopNetworkCapture }],
      ]);
    } finally {
      await close();
    }
  });

  test("returns proxy-derived location and explains asynchronous proxy changes", async () => {
    const location = {
      timezone: "America/Toronto",
      locale: "en-CA",
      timezone_source: "proxy",
      locale_source: "proxy",
    };
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          update: async (sessionId: string, params: unknown) => {
            calls.push([sessionId, params]);
            return { session_id: sessionId, location };
          },
        },
      },
    );
    try {
      const { tools } = await client.listTools();
      expect(tools[0].inputSchema.properties?.location).toMatchObject({
        description: expect.stringContaining(
          "managed proxy's configured geography",
        ),
      });
      expect(tools[0].inputSchema.properties?.start_url).toMatchObject({
        description: expect.stringContaining(
          "(create) url to open after location settings are applied",
        ),
      });
      const update = {
        proxy: { id: "prx_test" },
        location: { timezone: null },
      };
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: { action: "update", session_id: "brr_test", ...update },
      });
      expect(calls).toEqual([["brr_test", update]]);
      expect(toolResultJSON(result)).toMatchObject({
        browser: { location },
        note: expect.stringContaining("traffic switches asynchronously"),
      });
    } finally {
      await close();
    }
  });

  test.each([
    [
      "browser_location_unconfirmed",
      { proxy: { id: "prx_test" } },
      'create a new browser with manage_browsers action "create"',
    ],
    [
      undefined,
      { location: { locale: "en-CA" } },
      'retry manage_browsers action "update" with session_id and location',
    ],
    [
      undefined,
      { location: { locale: "en-CA" }, proxy: { id: "prx_test" } },
      undefined,
    ],
  ])(
    "gives browser location recovery guidance (%s)",
    async (code, update, guidance) => {
      const { client, close } = await connectTestMcp(
        registerBrowserCapabilities,
        {
          browsers: {
            update: async () => {
              throw APIError.generate(
                409,
                { code, message: "location update failed" },
                undefined,
                new Headers(),
              );
            },
          },
        },
      );
      try {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "update", session_id: "brr_test", ...update },
        });
        expect(result.isError).toBe(true);
        if (guidance) {
          expect(toolResultText(result)).toContain(guidance);
        } else {
          expect(toolResultText(result)).not.toContain("retry manage_browsers");
        }
      } finally {
        await close();
      }
    },
  );

  test("upgrades deprecated video_memory values with a warning", async () => {
    const creates: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            creates.push(params);
            return { session_id: "brr_123" };
          },
        },
      },
    );

    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_browsers",
      );
      expect(tool?.inputSchema.properties?.video_memory).toMatchObject({
        enum: ["3GiB", "6GiB"],
      });

      const warnings = [];
      for (const video_memory of ["2GiB", "4GiB", "6GiB"]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", gpu: true, video_memory },
        });
        expect(result.isError).toBeFalsy();
        warnings.push(toolResultJSON(result).warning);
      }

      expect(creates).toEqual([
        { gpu: true, video_memory: "3GiB" },
        { gpu: true, video_memory: "6GiB" },
        { gpu: true, video_memory: "6GiB" },
      ]);
      expect(warnings).toEqual([
        'video_memory "2GiB" is deprecated and was created as "3GiB"; use "3GiB" instead.',
        'video_memory "4GiB" is deprecated and was created as "6GiB"; use "6GiB" instead.',
        undefined,
      ]);
    } finally {
      await close();
    }
  });

  test("requires the conditional allowlist pair and keeps null out of create", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
          update: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
        },
      },
    );

    try {
      for (const arguments_ of [
        {
          action: "create",
          location: { timezone: null },
        },
        {
          action: "update",
          session_id: "brr_123",
          network: {
            allowed_hosts: ["example.com"],
            expected_allowlist_revision: "a".repeat(64),
          },
        },
        {
          action: "create",
          telemetry: { enabled: true },
          telemetry_network: false,
        },
        {
          action: "create",
          extensions: [{ id: "ext_1" }],
          extension_name: "legacy-extension",
        },
      ]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: arguments_,
        });
        expect(result.isError).toBe(true);
      }
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });

  test("returns usage without opting in to cost and preserves explicit flags", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          retrieve: async (...args: unknown[]) => {
            calls.push(args);
            return {
              session_id: String(args[0]),
              usage: {
                uptime_ms: 0,
                ...(args[0] === "brr_active" && {
                  current_memory_bytes: 0,
                  peak_memory_bytes: 2048,
                }),
              },
              challenge_handling: { enabled: false },
              captcha_solver: { enabled: false },
              proxy: { mode: "auto" },
            };
          },
        },
      },
    );

    try {
      const standby = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get",
          session_id: "brr_standby",
          include_deleted: false,
          include_cost: false,
        },
      });
      expect(toolResultJSON(standby).usage).toEqual({ uptime_ms: 0 });
      const active = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get",
          session_id: "brr_active",
        },
      });
      const detail = toolResultJSON(active);
      expect(detail.note).toContain(
        "peak_memory_bytes is per lease for pooled browsers",
      );
      expect(detail).toMatchObject({
        usage: {
          uptime_ms: 0,
          current_memory_bytes: 0,
          peak_memory_bytes: 2048,
        },
        challenge_handling: { enabled: false },
        captcha_solver: { enabled: false },
        proxy: { mode: "auto" },
        note: expect.stringContaining('once usage_status is "ready"'),
      });
      expect(detail).not.toHaveProperty("cost");
      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get",
          session_id: "brr_costed",
          include_cost: true,
        },
      });
      expect(calls).toEqual([
        ["brr_standby", { include_cost: false, include_deleted: false }],
        ["brr_active"],
        ["brr_costed", { include_cost: true }],
      ]);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers challenge handling and fingerprint overrides", () => {
  test("updates live challenge handling and retains the legacy alias", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          update: async (id: string, params: unknown) => {
            calls.push([id, params]);
            return { session_id: id };
          },
        },
      },
    );
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_browsers",
      );
      expect(
        tool?.inputSchema.properties?.challenge_handling_enabled,
      ).toMatchObject({
        type: "boolean",
        description: expect.stringContaining(
          "available for browsers created with challenge handling and for macos browsers",
        ),
      });
      expect(tool?.inputSchema.properties?.proxy).toMatchObject({
        properties: { mode: { enum: ["direct", "auto", "default"] } },
      });
      const call = (action: string, params: Record<string, unknown>) =>
        client.callTool({
          name: "manage_browsers",
          arguments: { action, session_id: "browser_1", ...params },
        });
      for (const params of [
        { challenge_handling_enabled: false, proxy: { mode: "auto" } },
        { captcha_solver_enabled: true, proxy: { mode: "default" } },
        { challenge_handling_enabled: false, captcha_solver_enabled: false },
        { name: "renamed" },
      ]) {
        expect((await call("update", params)).isError).toBeUndefined();
      }
      expect(
        (await call("get", { challenge_handling_enabled: false })).isError,
      ).toBe(true);
      expect(
        (await call("update", { challenge_handling: { enabled: false } }))
          .isError,
      ).toBe(true);
      expect(
        (
          await call("update", {
            challenge_handling_enabled: false,
            captcha_solver_enabled: true,
          })
        ).isError,
      ).toBe(true);
      expect(calls).toEqual([
        [
          "browser_1",
          { challenge_handling_enabled: false, proxy: { mode: "auto" } },
        ],
        [
          "browser_1",
          { captcha_solver_enabled: true, proxy: { mode: "default" } },
        ],
        [
          "browser_1",
          { challenge_handling_enabled: false, captcha_solver_enabled: false },
        ],
        ["browser_1", { name: "renamed" }],
      ]);
    } finally {
      await close();
    }
  });
  test("forwards create challenge handling and invocation linkage", async () => {
    const creates: unknown[] = [];
    let updates = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            creates.push(params);
            return { session_id: "brr_123" };
          },
          update: async () => {
            updates++;
            return { session_id: "brr_123" };
          },
        },
      },
    );

    try {
      const { tools } = await client.listTools();
      const fields = tools.find(({ name }) => name === "manage_browsers")
        ?.inputSchema.properties;
      expect(fields?.challenge_handling).toMatchObject({
        required: ["enabled"],
        properties: { enabled: { type: "boolean" } },
      });
      expect(fields?.invocation_id).toMatchObject({
        type: "string",
        minLength: 1,
      });
      const config = {
        challenge_handling: { enabled: false },
        proxy: { mode: "auto" },
        invocation_id: "inv_123",
      };
      for (const settings of [config, { captcha_solver: { enabled: false } }]) {
        const created = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", ...settings },
        });
        expect(created.isError).toBeFalsy();
      }

      for (const arguments_ of [
        {
          action: "create",
          stealth: true,
          captcha_solver: { enabled: false },
        },
        {
          action: "update",
          session_id: "brr_123",
          captcha_solver: { enabled: true },
        },
        {
          action: "create",
          stealth: true,
          challenge_handling: { enabled: false },
        },
        {
          action: "create",
          challenge_handling: { enabled: false },
          captcha_solver: { enabled: true },
        },
        { action: "update", session_id: "brr_123", invocation_id: "inv_123" },
        { action: "create", start_url: "" },
        { action: "get", session_id: "brr_123", start_url: "" },
      ]) {
        expect(
          (
            await client.callTool({
              name: "manage_browsers",
              arguments: arguments_,
            })
          ).isError,
        ).toBe(true);
      }
      expect(creates).toEqual([config, { captcha_solver: { enabled: false } }]);
      expect(updates).toBe(0);
    } finally {
      await close();
    }
  });

  test("advertises linux and macos fingerprints and forwards required false values", async () => {
    const creates: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            creates.push(params);
            return { session_id: "brr_123" };
          },
        },
      },
    );

    try {
      const { tools } = await client.listTools();
      const browser = tools.find(({ name }) => name === "manage_browsers");
      const fingerprint = browser?.inputSchema.properties?.fingerprint as
        | {
            description?: string;
            properties?: { os?: { enum?: string[]; description?: string } };
          }
        | undefined;
      expect(fingerprint?.properties?.os).toMatchObject({
        enum: ["linux", "macos"],
      });
      expect(fingerprint?.description).toContain("closed beta");
      expect(fingerprint?.description).toContain(
        "headless and gpu may be omitted",
      );
      expect(fingerprint?.description).toContain("omitted memory");

      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          fingerprint: { os: "linux" },
          challenge_handling: { enabled: true },
          headless: false,
          gpu: false,
        },
      });
      expect(result.isError).toBeFalsy();
      // headless and gpu default to false, so they need not be passed.
      const defaults = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          fingerprint: { os: "macos" },
          captcha_solver: { enabled: true },
        },
      });
      expect(defaults.isError).toBeFalsy();
      // The deprecated stealth alias enables captcha solving, so it satisfies the requirement.
      const stealth = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          fingerprint: { os: "macos" },
          stealth: true,
        },
      });
      expect(stealth.isError).toBeFalsy();
      expect(creates).toEqual([
        {
          fingerprint: { os: "linux" },
          challenge_handling: { enabled: true },
          headless: false,
          gpu: false,
        },
        {
          fingerprint: { os: "macos" },
          captcha_solver: { enabled: true },
        },
        {
          fingerprint: { os: "macos" },
          stealth: true,
        },
      ]);
    } finally {
      await close();
    }
  });

  test("rejects invalid or update-time fingerprint overrides before the SDK", async () => {
    let calls = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
          update: async () => {
            calls++;
            return { session_id: "brr_123" };
          },
        },
      },
    );

    try {
      for (const arguments_ of [
        {
          action: "create",
          fingerprint: { os: "macos" },
          captcha_solver: { enabled: true },
          headless: false,
          gpu: false,
          memory: "8GiB",
        },
        {
          action: "create",
          fingerprint: { os: "macos" },
          captcha_solver: { enabled: true },
          headless: true,
          gpu: false,
        },
        {
          action: "create",
          fingerprint: { os: "macos" },
          captcha_solver: { enabled: true },
          gpu: true,
        },
        {
          action: "create",
          fingerprint: { os: "macos" },
          captcha_solver: { enabled: false },
        },
        {
          action: "create",
          fingerprint: { os: "macos" },
        },
        {
          action: "create",
          fingerprint: { os: "macos" },
          stealth: false,
        },
        {
          action: "create",
          fingerprint: { os: "macos" },
          stealth: true,
          headless: true,
        },
        {
          action: "update",
          session_id: "brr_123",
          fingerprint: { os: "macos" },
        },
      ]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: arguments_,
        });
        expect(result.isError).toBe(true);
      }
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers host platform", () => {
  test("advertises and forwards the browser host operating system", async () => {
    const creates: unknown[] = [];
    let updates = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            creates.push(params);
            return { session_id: "brr_macos", platform: { os: "macos" } };
          },
          update: async () => {
            updates++;
            return { session_id: "brr_macos" };
          },
        },
      },
    );

    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_browsers",
      );
      const platform = tool?.inputSchema.properties?.platform as
        | {
            description?: string;
            properties?: { os?: { enum?: string[] } };
          }
        | undefined;
      expect(platform?.properties?.os?.enum).toEqual(["linux", "macos"]);
      expect(platform?.description).toContain(
        "the reported browser os override changes only what a linux browser reports to sites",
      );
      expect(platform?.description).toContain(
        "active start-up or enterprise plan (including start-up trials)",
      );
      expect(platform?.description).not.toContain("profile_id/profile_name");
      expect(platform?.description).toContain(
        "bandwidth, standby_idle_timeout_seconds",
      );
      expect(platform?.description).toContain("platform_unavailable");
      expect(platform?.description).toContain("unsupported_configuration");
      expect(platform?.description).toContain("unsupported_fields");
      expect(platform?.description).toContain(
        "linux is default and may be omitted from responses",
      );

      const created = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "create",
            platform: { os: "macos" },
            profile_name: "saved-login",
            save_profile_changes: false,
          },
        }),
      );
      expect(creates).toEqual([
        {
          platform: { os: "macos" },
          profile: { name: "saved-login", save_changes: false },
        },
      ]);
      expect(created.browser.platform).toEqual({ os: "macos" });

      const update = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_macos",
          platform: { os: "linux" },
        },
      });
      expect(update.isError).toBe(true);
      expect(updates).toBe(0);
    } finally {
      await close();
    }
  });

  test("advertises macos display modes, validates macos creates, and forwards resizes", async () => {
    const writes: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (body: unknown) => {
            writes.push(body);
            return { session_id: "brr_test" };
          },
          update: async (id: string, body: unknown) => {
            writes.push([id, body]);
            return { session_id: id };
          },
        },
      },
    );
    const call = (args: Record<string, unknown>) =>
      client.callTool({ name: "manage_browsers", arguments: args });
    const args = {
      action: "create",
      platform: { os: "macos" },
      viewport_width: 800,
      viewport_height: 520,
    };
    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_browsers",
      );
      expect(tool?.inputSchema.properties?.viewport_width).toMatchObject({
        description: expect.stringContaining("800x520, 800x600"),
      });
      expect(tool?.inputSchema.properties?.viewport_refresh_rate).toMatchObject(
        {
          description: expect.stringContaining("macos accepts only 60"),
        },
      );
      for (const invalid of [
        { ...args, viewport_height: 768 },
        { ...args, viewport_refresh_rate: 30 },
      ]) {
        expect((await call(invalid)).isError).toBe(true);
      }
      expect(writes).toEqual([]);
      for (const valid of [
        args,
        { ...args, viewport_refresh_rate: 60 },
        {
          ...args,
          platform: { os: "linux" },
          viewport_height: 768,
          viewport_refresh_rate: 30,
        },
        {
          action: "update",
          session_id: "brr_test",
          viewport_width: 3024,
          viewport_height: 1964,
          viewport_force: false,
        },
      ]) {
        expect((await call(valid)).isError).toBeUndefined();
      }
      expect(writes).toEqual([
        { platform: { os: "macos" }, viewport: { width: 800, height: 520 } },
        {
          platform: { os: "macos" },
          viewport: { width: 800, height: 520, refresh_rate: 60 },
        },
        {
          platform: { os: "linux" },
          viewport: { width: 800, height: 768, refresh_rate: 30 },
        },
        ["brr_test", { viewport: { width: 3024, height: 1964, force: false } }],
      ]);
    } finally {
      await close();
    }
  });

  test("surfaces safe unsupported platform fields from API errors", async () => {
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async () => {
            throw APIError.generate(
              400,
              {
                code: "unsupported_configuration",
                message: "The requested platform configuration is unsupported.",
                unsupported_fields: ["headless", "profile"],
              },
              undefined,
              new Headers(),
            );
          },
        },
      },
    );

    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          platform: { os: "macos" },
          headless: true,
          profile_id: "profile_1",
        },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        "unsupported fields: headless, profile.",
      );
    } finally {
      await close();
    }
  });
});

describe("manage_browsers standby and bandwidth", () => {
  test("advertises bounds, forwards partial bandwidth and standby settings, and preserves standby in results", async () => {
    const writes: unknown[] = [];
    const browser = { session_id: "brr_1", standby_idle_timeout_seconds: 300 };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (params: unknown) => {
            writes.push(params);
            return browser;
          },
          update: async (id: string, params: unknown) => {
            writes.push([id, params]);
            return browser;
          },
          retrieve: async () => browser,
          list: () => ({
            withResponse: async () => ({
              data: { getPaginatedItems: () => [browser] },
              response: new Response(),
            }),
          }),
        },
      },
    );

    try {
      const { tools } = await client.listTools();
      expect(tools[0].inputSchema.properties).toMatchObject({
        standby_idle_timeout_seconds: {
          type: "integer",
          minimum: 10,
          maximum: 300,
        },
        bandwidth: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            download_mbps: { type: "integer", minimum: 1, maximum: 300 },
            upload_mbps: { type: "integer", minimum: 1, maximum: 300 },
          },
        },
      });
      const call = async (args: Record<string, unknown>) =>
        toolResultJSON(
          await client.callTool({ name: "manage_browsers", arguments: args }),
        );
      const create = await call({
        action: "create",
        gpu: false,
        standby_idle_timeout_seconds: 300,
        bandwidth: { download_mbps: 1 },
      });
      const update = await call({
        action: "update",
        session_id: "brr_1",
        bandwidth: { upload_mbps: 300 },
      });
      await call({
        action: "update",
        session_id: "brr_1",
        standby_idle_timeout_seconds: 10,
      });
      await call({ action: "create" });

      expect(writes).toEqual([
        {
          gpu: false,
          standby_idle_timeout_seconds: 300,
          bandwidth: { download_mbps: 1 },
        },
        ["brr_1", { bandwidth: { upload_mbps: 300 } }],
        ["brr_1", { standby_idle_timeout_seconds: 10 }],
        {},
      ]);
      expect(create.browser).toEqual(browser);
      expect(update.browser).toEqual(browser);
      expect(update.note).toContain("do not include bandwidth limits");
      expect(await call({ action: "get", session_id: "brr_1" })).toEqual(
        browser,
      );
      expect((await call({ action: "list" })).items).toEqual([browser]);
    } finally {
      await close();
    }
  });

  test("rejects malformed, out-of-range, and inapplicable settings before calling the SDK", async () => {
    let calls = 0;
    const record = async () => {
      calls++;
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: { create: record, list: record, retrieve: record },
      },
    );
    try {
      for (const args of [
        ...[0, 9, 301, 10.5].map((standby_idle_timeout_seconds) => ({
          action: "create",
          standby_idle_timeout_seconds,
        })),
        ...[
          {},
          { upload_mbps: 0 },
          { download_mbps: 301 },
          { upload_mbps: 1.5 },
          { upload_mbps: 10, other: 5 },
        ].map((bandwidth) => ({ action: "create", bandwidth })),
        {
          action: "get",
          session_id: "brr_1",
          bandwidth: { download_mbps: 10 },
        },
        { action: "list", standby_idle_timeout_seconds: 10 },
      ]) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: args,
        });
        expect(result.isError).toBe(true);
      }
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });

  test("gives retry guidance when a live bandwidth change conflicts", async () => {
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          update: async () => {
            throw APIError.generate(
              409,
              undefined,
              "browser could not apply the change",
              new Headers(),
            );
          },
        },
      },
    );
    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_1",
          bandwidth: { download_mbps: 50 },
        },
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain("retry later");
    } finally {
      await close();
    }
  });
});

describe("manage_browsers region", () => {
  test("passes region to create and list", async () => {
    const createCalls: unknown[] = [];
    const listCalls: unknown[] = [];
    const kernelClient = {
      browsers: {
        create: async (params: unknown) => {
          createCalls.push(params);
          return { session_id: "brr_123" };
        },
        list: (params: unknown) => ({
          withResponse: async () => {
            listCalls.push(params);
            return {
              data: {
                getPaginatedItems: () => [
                  {
                    session_id: "brr_eu",
                    leased_at: "2026-08-08T00:05:00Z",
                    cdp_ws_url: "ws://example.test",
                  },
                ],
                has_more: false,
                next_page_token: null,
              },
              response: new Response(),
            };
          },
        }),
      },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      kernelClient,
    );

    try {
      const created = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create", region: "eu-west", stealth: true },
        }),
      );
      expect(createCalls).toEqual([{ stealth: true, region: "eu-west" }]);
      expect(created.browser.session_id).toBe("brr_123");

      const listed = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: { action: "list", region: "eu-west" },
        }),
      );
      expect(listCalls).toEqual([{ region: "eu-west" }]);
      expect(listed.next_offset).toBeNull();
      expect(listed.items).toEqual([
        {
          session_id: "brr_eu",
          leased_at: "2026-08-08T00:05:00Z",
        },
      ]);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers cost details", () => {
  test("opts into detail cost, returns guidance, and preserves zero spend", async () => {
    const costs = {
      brr_provisional: {
        status: "provisional",
        estimated_usage_spend_usd: "0",
        as_of: "2026-11-20T12:34:56Z",
      },
      brr_pending: { status: "pending" },
      brr_unavailable: { status: "unavailable" },
    } as const;
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          retrieve: async (...args: unknown[]) => {
            calls.push(args);
            const [sessionId, query] = args as [
              keyof typeof costs,
              { include_cost?: boolean } | undefined,
            ];
            return {
              session_id: sessionId,
              ...(query?.include_cost && { cost: costs[sessionId] }),
            };
          },
        },
      },
    );

    try {
      const results = [];
      for (const session_id of Object.keys(costs)) {
        results.push(
          toolResultJSON(
            await client.callTool({
              name: "manage_browsers",
              arguments: { action: "get", session_id, include_cost: true },
            }),
          ),
        );
      }

      expect(results.map(({ cost }) => cost)).toEqual(Object.values(costs));
      expect(results[0].cost).toEqual({
        status: "provisional",
        estimated_usage_spend_usd: "0",
        as_of: "2026-11-20T12:34:56Z",
      });
      for (const { note } of results) {
        expect(note).toContain("gross provisional usd browser-meter cost");
        expect(note).toContain("not an invoice total");
        expect(note).toContain('status "pending"');
        expect(note).toContain('"unavailable"');
        expect(note).toContain("may accrue additional usage");
      }

      const resource = (await client.readResource({
        uri: "kernel://orgs/org_test/projects/proj_test/browsers/brr_provisional",
      })) as TextResourceResult;
      expect(JSON.parse(resource.contents[0].text)).toEqual({
        session_id: "brr_provisional",
      });
      expect(calls).toEqual([
        ["brr_provisional", { include_cost: true }],
        ["brr_pending", { include_cost: true }],
        ["brr_unavailable", { include_cost: true }],
        ["brr_provisional"],
      ]);

      const browserTool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_browsers",
      );
      expect(browserTool?.description).toContain(
        '"get" for full details and optional provisional browser-session usage cost',
      );
      expect(browserTool?.inputSchema.properties?.include_cost).toMatchObject({
        description: expect.stringContaining("default is off"),
      });
    } finally {
      await close();
    }
  });
});

describe("manage_browsers replay creation and live view", () => {
  test("forwards start_replay=false and returns replay metadata", async () => {
    const calls: unknown[] = [];
    const replay = {
      replay_id: "rpl_123",
      started_at: "2026-09-01T12:00:00Z",
      replay_view_url: "https://replays.example/rpl_123",
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          create: async (...args: unknown[]) => {
            calls.push(args);
            return { session_id: "brr_123", replay };
          },
        },
      },
    );
    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: { action: "create", start_replay: false },
      });
      expect(calls).toEqual([[{ start_replay: false }, undefined]]);
      expect(toolResultJSON(result).browser.replay).toEqual(replay);
    } finally {
      await close();
    }
  });

  test("creates scoped live-view URLs once without SDK retries", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          liveView: {
            create: async (...args: unknown[]) => {
              calls.push(args);
              return {
                url: "https://live.example/view?token=secret",
                scope: "control",
                expires_at: "2026-09-01T12:10:00Z",
              };
            },
          },
        },
      },
    );
    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create_live_view",
          session_id: "named-browser",
          live_view_scope: "control",
          live_view_ttl_seconds: 600,
        },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual([
        "named-browser",
        { scope: "control", ttl_seconds: 600 },
        expect.objectContaining({
          maxRetries: 0,
          signal: expect.any(AbortSignal),
        }),
      ]);
      expect(toolResultJSON(result)).toMatchObject({
        scope: "control",
        expires_at: "2026-09-01T12:10:00Z",
        note: expect.stringContaining("cannot be revoked"),
      });
    } finally {
      await close();
    }
  });

  test("defaults control live views to a 24-hour ttl", async () => {
    const calls: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          liveView: {
            create: async (_id: string, body: unknown) => {
              calls.push(body);
              return { url: "https://live.example/view", scope: "control" };
            },
          },
        },
      },
    );
    try {
      const defaulted = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "create_live_view",
            session_id: "brr_123",
            live_view_scope: "control",
          },
        }),
      );
      const explicit = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "create_live_view",
            session_id: "brr_123",
            live_view_scope: "control",
            live_view_ttl_seconds: 31_536_000,
          },
        }),
      );
      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create_live_view",
          session_id: "brr_123",
          live_view_scope: "read",
        },
      });

      expect(calls).toEqual([
        { scope: "control", ttl_seconds: 86_400 },
        { scope: "control", ttl_seconds: 31_536_000 },
        { scope: "read" },
      ]);
      expect(defaulted.note).toContain("expire after 24 hours by default");
      expect(explicit.note).not.toContain("24 hours");

      const { tools } = await client.listTools();
      const ttl = tools.find(({ name }) => name === "manage_browsers")
        ?.inputSchema.properties?.live_view_ttl_seconds as {
        description?: string;
      };
      expect(ttl.description).toContain(
        "a control url expires after 86400 seconds (24 hours)",
      );
    } finally {
      await close();
    }
  });

  test("omits live-view defaults and validates action-only fields", async () => {
    const calls: unknown[][] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          liveView: {
            create: async (...args: unknown[]) => {
              calls.push(args);
              return { url: "https://live.example/view", scope: "read" };
            },
          },
          retrieve: async () => ({ session_id: "brr_123" }),
        },
      },
    );
    try {
      await client.callTool({
        name: "manage_browsers",
        arguments: { action: "create_live_view", session_id: "brr_123" },
      });
      expect(calls[0]?.[1]).toEqual({});

      const missing = await client.callTool({
        name: "manage_browsers",
        arguments: { action: "create_live_view" },
      });
      expect(toolResultText(missing)).toContain(
        "session_id is required for create_live_view",
      );

      const wrongAction = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "get",
          session_id: "brr_123",
          live_view_scope: "read",
        },
      });
      expect(toolResultText(wrongAction)).toContain(
        "apply only to the create_live_view action",
      );
    } finally {
      await close();
    }
  });
});

describe("manage_browsers save profile", () => {
  test("advertises the restart and destination contract", async () => {
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {},
    );

    try {
      const { tools } = await client.listTools();
      const browser = tools.find(({ name }) => name === "manage_browsers");
      const action = browser?.inputSchema.properties?.action as
        | { enum?: string[] }
        | undefined;
      const profileId = browser?.inputSchema.properties?.profile_id as
        | { minLength?: number; description?: string }
        | undefined;
      const profileName = browser?.inputSchema.properties?.profile_name as
        | {
            minLength?: number;
            maxLength?: number;
            pattern?: string;
            description?: string;
          }
        | undefined;

      expect(action?.enum).toContain("save_profile");
      expect(profileId).toMatchObject({ minLength: 1 });
      expect(profileId?.description).toContain(
        "existing destination profile id to overwrite",
      );
      expect(profileName).toMatchObject({
        minLength: 1,
        maxLength: 255,
        pattern: "^[a-zA-Z0-9._-]{1,255}$",
      });
      expect(profileName?.description).toContain(
        "create when no matching profile exists",
      );
      expect(profileName?.description).toContain(
        "saving does not attach it or change save_profile_changes",
      );
      expect(profileName?.description).toContain(
        "save at a stable point: tabs reload and connections close",
      );
      expect(browser?.description).toContain(
        "mint a read or control live-view url",
      );
    } finally {
      await close();
    }
  });

  test("forwards exactly one destination by id or name", async () => {
    const calls: unknown[] = [];
    const requestOptions: unknown[] = [];
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          saveProfile: async (
            sessionId: string,
            destination: { id?: string; name?: string },
            options?: { maxRetries?: number; timeout?: number },
          ) => {
            calls.push([sessionId, destination]);
            requestOptions.push({
              maxRetries: options?.maxRetries,
              timeout: options?.timeout,
            });
            return {
              id: destination.id ?? "prf_created_from_name",
              name: destination.name ?? "existing-profile",
            };
          },
        },
      },
    );

    try {
      const byId = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "save_profile",
            session_id: "checkout-flow",
            profile_id: "prf_existing",
          },
        }),
      );
      const byName = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "save_profile",
            session_id: "brr_123",
            profile_name: "checkout.snapshot-1",
          },
        }),
      );

      expect(calls).toEqual([
        ["checkout-flow", { id: "prf_existing" }],
        ["brr_123", { name: "checkout.snapshot-1" }],
      ]);
      // A slow save must not time out at the SDK default or start a second save.
      expect(requestOptions).toEqual([
        { maxRetries: 0, timeout: 190_000 },
        { maxRetries: 0, timeout: 190_000 },
      ]);
      expect(byId).toEqual({
        id: "prf_existing",
        name: "existing-profile",
        note: expect.any(String),
      });
      expect(byName).toMatchObject({
        id: "prf_created_from_name",
        name: "checkout.snapshot-1",
      });
      for (const text of [
        "start a new webdriver session",
        "caches, service worker storage, and google drive indexeddb data are omitted",
        "a successful save restarts timeout_seconds",
        "the most recently started wins",
      ]) {
        expect(byId.note).toContain(text);
      }
    } finally {
      await close();
    }
  });

  test.each([
    [400, "unsupported_profile_storage", "save_profile_changes=true"],
    [409, "profile_storage_unavailable", "that storage is paused"],
  ] as const)(
    "guides save_profile storage errors (%s %s)",
    async (status, code, guidance) => {
      const { client, close } = await connectTestMcp(
        registerBrowserCapabilities,
        {
          browsers: {
            saveProfile: async () => {
              throw APIError.generate(
                status,
                { code },
                undefined,
                new Headers(),
              );
            },
          },
        },
      );
      try {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "save_profile",
            session_id: "browser_1",
            profile_name: "snapshot",
          },
        });
        expect(result.isError).toBe(true);
        expect(toolResultText(result)).toContain(guidance);
      } finally {
        await close();
      }
    },
  );

  test.each(["create", "update"])(
    "explains why a profile could not load on %s",
    async (action) => {
      const { client, close } = await connectTestMcp(
        registerBrowserCapabilities,
        {
          browsers: {
            [action]: async () => {
              throw APIError.generate(
                409,
                { code: "profile_storage_unavailable" },
                undefined,
                new Headers(),
              );
            },
          },
        },
      );
      try {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: {
            action,
            ...(action === "update" && { session_id: "browser_1" }),
            profile_name: "work",
          },
        });
        expect(result.isError).toBe(true);
        expect(toolResultText(result)).toContain(
          "lacks a profile-archive header or exceeds 4 GiB",
        );
      } finally {
        await close();
      }
    },
  );

  test("returns retry guidance when a save fails", async () => {
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          saveProfile: async () => {
            throw new Error("browser_busy");
          },
        },
      },
    );

    try {
      const result = await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "save_profile",
          session_id: "brr_123",
          profile_name: "profile",
        },
      });
      expect(result.isError).toBe(true);
      const text = toolResultText(result);
      expect(text).toContain("a browser_busy conflict is temporary");
      expect(text).toContain(
        "browser_not_active (the browser is no longer running) are not retryable",
      );
      expect(text).toContain("check the profile before calling again");
    } finally {
      await close();
    }
  });

  test("rejects missing, ambiguous, and inapplicable save inputs", async () => {
    let saves = 0;
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      {
        browsers: {
          saveProfile: async () => {
            saves++;
            return { id: "prf_123", name: "profile" };
          },
        },
      },
    );

    try {
      const cases: Array<Record<string, unknown>> = [
        { action: "save_profile", profile_id: "prf_123" },
        { action: "save_profile", session_id: "brr_123" },
        {
          action: "save_profile",
          session_id: "brr_123",
          profile_id: "prf_123",
          profile_name: "profile",
        },
        {
          action: "save_profile",
          session_id: "brr_123",
          profile_id: "prf_123",
          save_profile_changes: false,
        },
        {
          action: "save_profile",
          session_id: "brr_123",
          profile_name: "invalid profile name",
        },
        {
          action: "save_profile",
          session_id: "brr_123",
          profile_id: "",
        },
        {
          action: "save_profile",
          session_id: "brr_123",
          profile_name: "x".repeat(256),
        },
      ];

      for (const arguments_ of cases) {
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: arguments_,
        });
        expect(result.isError).toBe(true);
      }
      expect(saves).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers id or name", () => {
  test("passes name and tags through create and update", async () => {
    const createCalls: unknown[] = [];
    const updateCalls: unknown[] = [];
    const kernelClient = {
      browsers: {
        create: async (params: unknown) => {
          createCalls.push(params);
          return { session_id: "brr_123", name: "checkout-flow" };
        },
        update: async (idOrName: string, params: unknown) => {
          updateCalls.push([idOrName, params]);
          return {
            session_id: "brr_123",
            leased_at: "2026-08-08T00:05:00Z",
          };
        },
      },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      kernelClient,
    );

    try {
      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "create",
          name: "checkout-flow",
          tags: { team: "payments" },
        },
      });
      expect(createCalls).toEqual([
        { name: "checkout-flow", tags: { team: "payments" } },
      ]);

      const updated = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: {
            action: "update",
            session_id: "checkout-flow",
            name: "checkout-flow-2",
            tags: {},
            start_url: "https://example.com/checkout",
          },
        }),
      );
      expect(updated.browser.leased_at).toBe("2026-08-08T00:05:00Z");
      expect(updateCalls).toEqual([
        [
          "checkout-flow",
          {
            name: "checkout-flow-2",
            tags: {},
            start_url: "https://example.com/checkout",
          },
        ],
      ]);

      await client.callTool({
        name: "manage_browsers",
        arguments: {
          action: "update",
          session_id: "brr_123",
          name: "",
          start_url: "",
        },
      });
      expect(updateCalls[1]).toEqual(["brr_123", { name: "", start_url: "" }]);
    } finally {
      await close();
    }
  });

  test("lists one page at a time with both token and legacy offset pagination", async () => {
    const urls: URL[] = [];
    const cursor = "opaque/+token=";
    const sdk = new Kernel({
      apiKey: "test-only",
      baseURL: "https://api.example.test",
      maxRetries: 0,
      fetch: async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        return Response.json(
          [{ session_id: "brr_123", cdp_ws_url: "ws://example.test" }],
          {
            headers: url.searchParams.has("page_token")
              ? { "x-has-more": "false" }
              : url.searchParams.get("offset") === "20"
                ? { "x-has-more": "false", "x-next-offset": "0" }
                : {
                    "x-has-more": "true",
                    "x-next-offset": "20",
                    "x-next-page-token": cursor,
                  },
          },
        );
      },
    });
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      sdk,
    );
    const call = (args: Record<string, unknown>) =>
      client.callTool({ name: "manage_browsers", arguments: args });

    try {
      const { tools } = await client.listTools();
      expect(tools[0].inputSchema.properties).toMatchObject({
        page_token: {
          type: "string",
          minLength: 1,
          description: expect.stringContaining("(list) next_page_token"),
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: expect.stringContaining("(list) deprecated"),
        },
      });
      const filters = {
        action: "list",
        query: "checkout",
        tags: { team: "payments" },
        region: "eu-west",
        status: "all",
        limit: 20,
        offset: 0,
      };
      const responseBase = {
        items: [{ session_id: "brr_123" }],
        note: 'use action "get" with session_id for full browser details.',
      };
      const first = toolResultJSON(await call(filters));
      expect(first).toEqual({
        ...responseBase,
        has_more: true,
        next_offset: 20,
        next_page_token: cursor,
        note: `for the next page, call manage_browsers action "list" with page_token and the same filters and limit. ${responseBase.note}`,
      });
      expect(urls).toHaveLength(1);
      expect(urls[0].pathname).toBe("/browsers");
      const firstQuery = {
        query: "checkout",
        "tags[team]": "payments",
        region: "eu-west",
        status: "all",
        limit: "20",
        offset: "0",
      };
      expect(Object.fromEntries(urls[0].searchParams)).toEqual(firstQuery);

      expect(
        toolResultJSON(
          await call({ ...filters, page_token: first.next_page_token }),
        ),
      ).toEqual({
        ...responseBase,
        has_more: false,
        next_page_token: null,
      });
      expect(Object.fromEntries(urls[1].searchParams)).toEqual({
        ...firstQuery,
        page_token: cursor,
      });

      expect(
        toolResultJSON(await call({ ...filters, offset: first.next_offset })),
      ).toEqual({
        ...responseBase,
        has_more: false,
        next_offset: 0,
        next_page_token: null,
      });
      expect(Object.fromEntries(urls[2].searchParams)).toEqual({
        ...firstQuery,
        offset: "20",
      });

      for (const args of [
        { action: "list", page_token: "" },
        { action: "get", session_id: "brr_123", page_token: cursor },
        { action: "get_telemetry", session_id: "brr_123", page_token: cursor },
      ]) {
        expect((await call(args)).isError).toBe(true);
      }
      expect(urls).toHaveLength(3);
    } finally {
      await close();
    }
  });

  test.each([
    ["12", "wait 12 seconds"],
    ["0", "wait 0 seconds"],
    [null, "wait"],
  ])(
    "handles a rate-limited list with Retry-After %s",
    async (header, wait) => {
      const calls: unknown[] = [];
      const { client, close } = await connectTestMcp(
        registerBrowserCapabilities,
        {
          browsers: {
            list: (params: unknown) => ({
              withResponse: async () => {
                calls.push(params);
                const headers = new Headers();
                if (header !== null) headers.set("Retry-After", header);
                throw new APIError(
                  429,
                  { code: "rate_limited" },
                  "rate limited",
                  headers,
                );
              },
            }),
          },
        },
      );
      try {
        const filters = {
          status: "active",
          query: "checkout",
          offset: 0,
          page_token: "cursor",
        };
        const result = await client.callTool({
          name: "manage_browsers",
          arguments: { action: "list", ...filters },
        });
        expect(result.isError).toBe(true);
        expect(toolResultText(result)).toContain("rate_limited");
        expect(toolResultText(result)).toContain(
          `${wait} before retrying manage_browsers action "list" with the same arguments.`,
        );
        expect(calls).toEqual([filters]);
      } finally {
        await close();
      }
    },
  );

  test("forwards a session name unchanged to get and delete", async () => {
    const seen: string[] = [];
    const kernelClient = {
      browsers: {
        retrieve: async (idOrName: string) => {
          seen.push(`get:${idOrName}`);
          return { session_id: "brr_123", name: idOrName };
        },
        deleteByID: async (idOrName: string) => {
          seen.push(`delete:${idOrName}`);
        },
      },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      kernelClient,
    );

    try {
      const got = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: { action: "get", session_id: "checkout-flow" },
        }),
      );
      expect(got.session_id).toBe("brr_123");
      await client.callTool({
        name: "manage_browsers",
        arguments: { action: "delete", session_id: "checkout-flow" },
      });
      expect(seen).toEqual(["get:checkout-flow", "delete:checkout-flow"]);
    } finally {
      await close();
    }
  });
});

describe("manage_browsers next actions", () => {
  test("leads the post-create hint with the preference order", async () => {
    const kernelClient = {
      browsers: {
        create: async () => ({ session_id: "brr_123" }),
      },
    };
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      kernelClient,
    );

    try {
      const created = toolResultJSON(
        await client.callTool({
          name: "manage_browsers",
          arguments: { action: "create" },
        }),
      );
      const hint: string = created.next_actions[0];
      expect(hint).toContain("brr_123");
      expect(hint).toContain("webmcp");
      expect(hint.indexOf("webmcp")).toBeLessThan(
        hint.indexOf("computer_action"),
      );
    } finally {
      await close();
    }
  });
});

describe("browser resources", () => {
  test("uses injected dependencies and follows SDK page tokens for the collection", async () => {
    const urls: URL[] = [];
    const sdk = new Kernel({
      apiKey: "test-only",
      baseURL: "https://api.example.test",
      maxRetries: 0,
      fetch: async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        if (url.pathname === "/browsers/brr_123") {
          return Response.json({ session_id: "brr_123" });
        }
        return url.searchParams.has("page_token")
          ? Response.json([{ session_id: "brr_456" }], {
              headers: { "x-has-more": "false" },
            })
          : Response.json([{ session_id: "brr_123" }], {
              headers: { "x-has-more": "true", "x-next-page-token": "tok" },
            });
      },
    });
    const { client, close } = await connectTestMcp(
      registerBrowserCapabilities,
      sdk,
    );

    try {
      const collection = (await client.readResource({
        uri: "kernel://orgs/org_test/projects/proj_test/browsers",
      })) as TextResourceResult;
      const item = (await client.readResource({
        uri: "kernel://orgs/org_test/projects/proj_test/browsers/brr_123",
      })) as TextResourceResult;

      expect(JSON.parse(collection.contents[0].text)).toEqual([
        { session_id: "brr_123" },
        { session_id: "brr_456" },
      ]);
      expect(JSON.parse(item.contents[0].text)).toEqual({
        session_id: "brr_123",
      });
      expect(urls.map(({ pathname, search }) => pathname + search)).toEqual([
        "/browsers",
        "/browsers?page_token=tok",
        "/browsers/brr_123",
      ]);
    } finally {
      await close();
    }
  });
});
