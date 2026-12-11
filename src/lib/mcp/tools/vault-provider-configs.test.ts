import { describe, expect, test } from "bun:test";
import {
  organizationWideAuthInfo,
  projectScopedAuthInfo,
} from "@/lib/mcp/auth-context.test-fixtures";
import { toolResultJSON, toolResultText } from "@/lib/mcp/mcp-test-fixtures";
import { connectVaultTest, item, linkSpec } from "./vaults.test-fixtures";

const tool = "manage_vault_provider_configs";
const secret = "secret-sentinel+/configuration";
const access = "access-sentinel+/grant";
const refresh = "refresh-sentinel+/grant";
const config = {
  id: "vpc_example",
  name: "checkout-client",
  provider: "agentcard",
  client_id: "application-id",
  test_mode: false,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};
const create = {
  action: "create",
  name: config.name,
  provider: config.provider,
  credentials: { client_id: config.client_id, client_secret: secret },
};
const importedSpec = {
  authorization: {
    method: "oauth",
    client: {
      type: "customer_managed",
      provider_config: { name: config.name },
    },
    tokens: { access_token: access, refresh_token: refresh },
  },
};
const importedCreate = {
  action: "create",
  vault: "checkout",
  key: "imported-wallet",
  provider: "link",
  spec: importedSpec,
};

function expectSecretFree(result: unknown) {
  const text = JSON.stringify(result);
  for (const value of [secret, access, refresh]) {
    expect(text).not.toContain(value);
    expect(text).not.toContain(encodeURIComponent(value));
  }
}

describe("vault provider config SDK routing", () => {
  test("documents and enforces the model-facing VGS safety boundary", async () => {
    const fixture = await connectVaultTest([]);
    try {
      const { tools } = await fixture.client.listTools();
      for (const name of [
        "manage_vault_provider_configs",
        "manage_vault_wallets",
        "manage_vault_cards",
      ]) {
        expect(
          tools.find((candidate) => candidate.name === name)?.description,
        ).toContain("vgs");
      }

      const results = [
        await fixture.call(tool, {
          action: "create",
          name: "unsafe-vgs",
          provider: "vgs",
          credentials: { client_id: "example", client_secret: "example" },
        }),
        await fixture.call("manage_vault_wallets", {
          action: "create",
          vault: "checkout",
          key: "unsafe-vgs-wallet",
          provider: "vgs",
          spec: { provider_config: { name: "unsafe-vgs" } },
        }),
        await fixture.call("manage_vault_cards", {
          action: "create",
          vault: "checkout",
          key: "unsafe-vgs-card",
          provider: "vgs",
          spec: {
            wallet: "unsafe-vgs-wallet",
            card: { cvc_alias: "must-not-enter-mcp" },
          },
        }),
      ];
      for (const result of results) expect(result.isError).toBe(true);
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test("projects safe metadata for an existing VGS config without enabling VGS writes", async () => {
    const vgs = {
      id: "vpc_vgs",
      name: "issuer-vault",
      provider: "vgs",
      client_id: "service-account-id",
      environment: "live",
      vault_id: "vgs-vault-id",
      client_secret: secret,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const fixture = await connectVaultTest(
      [Response.json(vgs)],
      organizationWideAuthInfo(),
    );
    try {
      const result = await fixture.call(tool, {
        action: "get",
        config: vgs.id,
      });
      expect(toolResultJSON(result)).toEqual({
        id: vgs.id,
        name: vgs.name,
        provider: "vgs",
        client_id: vgs.client_id,
        environment: "live",
        vault_id: vgs.vault_id,
        created_at: vgs.created_at,
        updated_at: vgs.updated_at,
      });
      expectSecretFree(result);
    } finally {
      await fixture.close();
    }
  });

  test.each(["link", "agentcard"])(
    "creates %s configs and projects only public metadata",
    async (provider) => {
      const fixture = await connectVaultTest(
        [
          Response.json({
            ...config,
            provider,
            credentials: create.credentials,
            client_secret: secret,
            tokens: importedSpec.authorization.tokens,
          }),
        ],
        organizationWideAuthInfo(),
      );
      try {
        const result = await fixture.call(tool, { ...create, provider });
        expect(result.isError).not.toBe(true);
        expectSecretFree(result);
        expect(toolResultJSON(result)).toEqual({ ...config, provider });
        expect(fixture.requests).toHaveLength(1);
        expect(fixture.requests[0]).toMatchObject({
          method: "POST",
          path: "/vault-provider-configs",
        });
        expect(fixture.requests[0].body).toEqual({
          name: config.name,
          provider,
          credentials: create.credentials,
        });
        expect(fixture.requests[0].headers.has("X-Kernel-Project")).toBe(false);
        expect(fixture.requests[0].headers.has("X-Kernel-Project-Id")).toBe(
          false,
        );
      } finally {
        await fixture.close();
      }
    },
  );

  test("sets the Link publishable key on create and update", async () => {
    const link = {
      ...config,
      provider: "link",
      publishable_key: "pk_live_example",
    };
    const fixture = await connectVaultTest(
      [Response.json(link), Response.json(link)],
      organizationWideAuthInfo(),
    );
    try {
      const created = await fixture.call(tool, {
        ...create,
        provider: "link",
        credentials: {
          ...create.credentials,
          publishable_key: "pk_live_example",
        },
      });
      expectSecretFree(created);
      expect(toolResultJSON(created)).toEqual(link);
      await fixture.call(tool, {
        action: "update",
        config: config.id,
        credentials: { publishable_key: "pk_live_example" },
      });
      expect(fixture.requests.map(({ body }) => body)).toEqual([
        {
          name: config.name,
          provider: "link",
          credentials: {
            ...create.credentials,
            publishable_key: "pk_live_example",
          },
        },
        { credentials: { publishable_key: "pk_live_example" } },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("gets, paginates a single page, renames, and rotates without defaulting omitted fields", async () => {
    const fixture = await connectVaultTest(
      [
        Response.json(config),
        Response.json([config], {
          headers: { "X-Has-More": "true", "X-Next-Offset": "40" },
        }),
        Response.json([], { headers: { "X-Has-More": "false" } }),
        Response.json({ ...config, name: "renamed" }),
        Response.json(config),
      ],
      organizationWideAuthInfo(),
    );
    try {
      expect(
        toolResultJSON(
          await fixture.call(tool, { action: "get", config: config.id }),
        ),
      ).toEqual(config);
      expect(
        toolResultJSON(
          await fixture.call(tool, { action: "list", limit: 20, offset: 20 }),
        ),
      ).toEqual({ items: [config], has_more: true, next_offset: 40 });
      expect(
        toolResultJSON(
          await fixture.call(tool, { action: "list", offset: 40 }),
        ),
      ).toMatchObject({ items: [], has_more: false });
      await fixture.call(tool, {
        action: "update",
        config: config.name,
        name: "renamed",
      });
      const rotated = await fixture.call(tool, {
        action: "update",
        config: config.id,
        credentials: { client_secret: secret },
      });
      expectSecretFree(rotated);
      expect(
        fixture.requests.map(({ method, path, body }) => ({
          method,
          path,
          body,
        })),
      ).toEqual([
        {
          method: "GET",
          path: `/vault-provider-configs/${config.id}`,
          body: undefined,
        },
        {
          method: "GET",
          path: "/vault-provider-configs?limit=20&offset=20",
          body: undefined,
        },
        {
          method: "GET",
          path: "/vault-provider-configs?offset=40",
          body: undefined,
        },
        {
          method: "PATCH",
          path: `/vault-provider-configs/${config.name}`,
          body: { name: "renamed" },
        },
        {
          method: "PATCH",
          path: `/vault-provider-configs/${config.id}`,
          body: { credentials: { client_secret: secret } },
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test.each([204, 404, 409])(
    "delete preserves HTTP %s semantics",
    async (status) => {
      const fixture = await connectVaultTest(
        [
          status === 204
            ? new Response(null, { status })
            : Response.json(
                {
                  code: status === 409 ? "conflict" : "not_found",
                  message: secret,
                },
                { status },
              ),
        ],
        organizationWideAuthInfo(),
      );
      try {
        const result = await fixture.call(tool, {
          action: "delete",
          config: config.id,
        });
        expect(result.isError === true).toBe(status === 409);
        if (status === 409) {
          expect(JSON.stringify(result)).toContain(`409 ${secret}`);
          expect(JSON.stringify(result)).toContain("[code: conflict]");
        } else {
          expect(toolResultJSON(result)).toEqual({
            status: "deleted_or_not_found",
            config: config.id,
          });
        }
        expect(fixture.requests).toHaveLength(1);
        expect(fixture.requests[0].method).toBe("DELETE");
      } finally {
        await fixture.close();
      }
    },
  );

  test.each([400, 403, 409, 429, 500])(
    "passes through HTTP %s errors and never retries credential writes",
    async (status) => {
      const fixture = await connectVaultTest(
        [
          Response.json(
            {
              code: secret,
              message: secret,
              credentials: create.credentials,
              tokens: importedSpec.authorization.tokens,
            },
            { status, headers: { "Retry-After": "0", "x-request-id": secret } },
          ),
        ],
        organizationWideAuthInfo(),
      );
      try {
        const result = await fixture.call(tool, create);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain(`${status} ${secret}`);
        expect(JSON.stringify(result)).toContain(`[code: ${secret}]`);
        expect(fixture.requests).toHaveLength(1);
      } finally {
        await fixture.close();
      }
    },
  );

  test("redacts a secret echoed inside a public response field", async () => {
    const fixture = await connectVaultTest(
      [
        Response.json({
          ...config,
          name: `echo ${secret} ${encodeURIComponent(secret)}`,
        }),
      ],
      organizationWideAuthInfo(),
    );
    try {
      expectSecretFree(await fixture.call(tool, create));
    } finally {
      await fixture.close();
    }
  });
});

describe("config scope and validation", () => {
  test.each([
    create,
    { action: "update", config: config.id, name: "renamed" },
    { action: "delete", config: config.id },
  ])("rejects project-scoped writes locally", async (args) => {
    const fixture = await connectVaultTest([], projectScopedAuthInfo());
    try {
      expect((await fixture.call(tool, args)).isError).toBe(true);
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test("allows project credentials to read organization configs", async () => {
    const fixture = await connectVaultTest(
      [Response.json(config), Response.json([])],
      projectScopedAuthInfo(),
    );
    try {
      expect(
        (await fixture.call(tool, { action: "get", config: config.id }))
          .isError,
      ).not.toBe(true);
      expect((await fixture.call(tool, { action: "list" })).isError).not.toBe(
        true,
      );
      expect(fixture.requests).toHaveLength(2);
    } finally {
      await fixture.close();
    }
  });

  test.each(["list", "get", "delete"])(
    "%s ignores unused write fields without sending credentials",
    async (action) => {
      const response =
        action === "list"
          ? Response.json([config])
          : action === "get"
            ? Response.json(config)
            : new Response(null, { status: 204 });
      const fixture = await connectVaultTest(
        [response],
        organizationWideAuthInfo(),
      );
      try {
        const result = await fixture.call(tool, {
          ...create,
          action,
          config: config.id,
        });
        expect(result.isError).not.toBe(true);
        expectSecretFree(result);
        expect(fixture.requests).toHaveLength(1);
        expect(fixture.requests[0].body).toBeUndefined();
        expect(fixture.requests[0].path).toBe(
          action === "list"
            ? "/vault-provider-configs"
            : `/vault-provider-configs/${config.id}`,
        );
      } finally {
        await fixture.close();
      }
    },
  );

  test("update ignores the create-only provider without changing identity", async () => {
    const fixture = await connectVaultTest(
      [Response.json({ ...config, name: "renamed" })],
      organizationWideAuthInfo(),
    );
    try {
      const result = await fixture.call(tool, {
        action: "update",
        config: config.id,
        provider: "link",
        name: "renamed",
      });
      expect(result.isError).not.toBe(true);
      expect(toolResultJSON(result).provider).toBe(config.provider);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0].body).toEqual({ name: "renamed" });
    } finally {
      await fixture.close();
    }
  });

  const invalidConfigInputs: Record<string, unknown>[] = [
    { action: "create" },
    { ...create, credentials: { client_secret: secret } },
    { ...create, credentials: { ...create.credentials, [access]: refresh } },
    {
      ...create,
      credentials: { client_id: config.client_id, client_secret: "" },
    },
    { action: "update", config: config.id, credentials: create.credentials },
    { action: "update", config: config.id },
    { action: "update", config: config.id, credentials: {} },
    {
      action: "update",
      config: config.id,
      credentials: { publishable_key: "sk_live_secret" },
    },
    {
      ...create,
      credentials: {
        ...create.credentials,
        publishable_key: "pk_live_example",
      },
    },
    { action: "update", name: "renamed" },
    { action: "get" },
    { action: "get", config: "../bad" },
    { action: "delete" },
    { action: "list", limit: 101 },
    { action: "list", offset: -1 },
  ];
  test.each(invalidConfigInputs)(
    "rejects malformed or immutable config changes without disclosure",
    async (args) => {
      const fixture = await connectVaultTest([], organizationWideAuthInfo());
      try {
        const result = await fixture.call(tool, args);
        expect(result.isError).toBe(true);
        expectSecretFree(result);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );
});

describe("configured wallets and recovery", () => {
  test.each([400, 409, 429, 500])(
    "passes through a rejected grant diagnostic without retrying (HTTP %s)",
    async (status) => {
      const fixture = await connectVaultTest([
        Response.json(
          {
            code: "provider_error",
            message: access,
            tokens: importedSpec.authorization.tokens,
          },
          { status },
        ),
      ]);
      try {
        const result = await fixture.call(
          "manage_vault_wallets",
          importedCreate,
        );
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain(`${status} ${access}`);
        expect(JSON.stringify(result)).toContain("[code: provider_error]");
        expect(fixture.requests).toHaveLength(1);
      } finally {
        await fixture.close();
      }
    },
  );

  test("an identical card PUT returns recovery unchanged without authorizing", async () => {
    const recovery = {
      ...item,
      state: { provider: "link", status: "recovery_required" },
      available_operations: [],
    };
    const fixture = await connectVaultTest([Response.json(recovery)]);
    try {
      const result = await fixture.call("manage_vault_cards", {
        action: "create",
        vault: "checkout",
        key: "order-1",
        provider: "link",
        spec: linkSpec,
      });
      expect(toolResultJSON(result).item.state).toEqual(recovery.state);
      expect(toolResultJSON(result).hints.invocation).toEqual([]);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0].method).toBe("PUT");
    } finally {
      await fixture.close();
    }
  });
  test.each([{ id: config.id }, { name: config.name }])(
    "imports Link tokens separately from config credentials",
    async (reference) => {
      const spec = {
        authorization: {
          ...importedSpec.authorization,
          client: { type: "customer_managed", provider_config: reference },
        },
      };
      const publicSpec = {
        provider: "link",
        authorization: {
          method: "oauth",
          client: {
            type: "customer_managed",
            provider_config: { id: config.id },
          },
        },
      };
      const fixture = await connectVaultTest([
        Response.json({
          ...item,
          type: "wallet",
          spec: {
            ...publicSpec,
            authorization: {
              ...publicSpec.authorization,
              tokens: importedSpec.authorization.tokens,
            },
          },
          state: {
            provider: "link",
            status: "connected",
            status_reason: `${access} ${encodeURIComponent(refresh)}`,
          },
          available_operations: [],
        }),
      ]);
      try {
        const result = await fixture.call("manage_vault_wallets", {
          ...importedCreate,
          spec,
        });
        expect(result.isError).not.toBe(true);
        expectSecretFree(result);
        expect(toolResultJSON(result).item.spec).toEqual(publicSpec);
        expect(fixture.requests).toHaveLength(1);
        expect(fixture.requests[0]).toMatchObject({
          method: "PUT",
          path: "/vaults/checkout/items/imported-wallet",
          body: { type: "wallet", spec: { ...spec, provider: "link" } },
        });
      } finally {
        await fixture.close();
      }
    },
  );

  test.each(["kernel", "customer"] as const)(
    "forwards token_refresh=%s with the required imported Link tokens",
    async (tokenRefresh) => {
      const tokens =
        tokenRefresh === "kernel"
          ? { access_token: access, refresh_token: refresh }
          : { access_token: access };
      const authorization = {
        ...importedSpec.authorization,
        token_refresh: tokenRefresh,
        tokens,
      };
      const fixture = await connectVaultTest([
        Response.json({
          ...item,
          type: "wallet",
          spec: {
            provider: "link",
            authorization: {
              method: "oauth",
              client: {
                type: "customer_managed",
                provider_config: { id: config.id },
              },
              token_refresh: tokenRefresh,
              tokens,
            },
          },
          state: { provider: "link", status: "connected" },
          available_operations:
            tokenRefresh === "customer"
              ? [
                  {
                    type: "update_access_token",
                    description: "Replace the stored access token.",
                  },
                ]
              : [],
        }),
      ]);
      try {
        const result = await fixture.call("manage_vault_wallets", {
          ...importedCreate,
          spec: { authorization },
        });
        expect(result.isError).not.toBe(true);
        expectSecretFree(result);
        const body = toolResultJSON(result);
        expect(body.item.spec.authorization).toEqual({
          method: "oauth",
          client: {
            type: "customer_managed",
            provider_config: { id: config.id },
          },
          token_refresh: tokenRefresh,
        });
        expect(body.guidance.join(" ")).toContain(
          tokenRefresh === "customer"
            ? "update_access_token is intentionally unavailable through mcp"
            : "KERNEL owns and rotates the refresh token",
        );
        expect(body.hints.invocation).toEqual([]);
        expect(fixture.requests[0].body).toEqual({
          type: "wallet",
          spec: { provider: "link", authorization },
        });
      } finally {
        await fixture.close();
      }
    },
  );

  test("refuses secret Link access-token replacement through MCP", async () => {
    const fixture = await connectVaultTest([]);
    try {
      const result = await fixture.call("manage_vault_items", {
        action: "invoke",
        vault: "checkout",
        key: "imported-wallet",
        operation: "update_access_token",
        inputs: { access_token: access },
      });
      expect(result.isError).toBe(true);
      expectSecretFree(result);
      expect(JSON.stringify(result)).toContain(
        "update_access_token takes a secret access token",
      );
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test.each([{ id: config.id }, { name: config.name }])(
    "selects AgentCard configuration without user grants",
    async (reference) => {
      const spec = { provider_config: reference, user_id: "usr_enrolled" };
      const fixture = await connectVaultTest([
        Response.json({
          ...item,
          type: "wallet",
          spec: { ...spec, provider: "agentcard" },
          available_operations: [],
        }),
      ]);
      try {
        const result = await fixture.call("manage_vault_wallets", {
          action: "create",
          vault: "checkout",
          key: "wallet",
          provider: "agentcard",
          spec,
        });
        expect(result.isError).not.toBe(true);
        expect(toolResultJSON(result).item.spec.provider_config).toEqual(
          reference,
        );
        expect(fixture.requests[0].body).toEqual({
          type: "wallet",
          spec: { ...spec, provider: "agentcard" },
        });
      } finally {
        await fixture.close();
      }
    },
  );

  test.each([
    { authorization: { ...importedSpec.authorization, tokens: undefined } },
    {
      authorization: {
        ...importedSpec.authorization,
        tokens: { access_token: access },
      },
    },
    {
      authorization: {
        ...importedSpec.authorization,
        tokens: { ...importedSpec.authorization.tokens, [secret]: secret },
      },
    },
    {
      authorization: {
        ...importedSpec.authorization,
        token_refresh: "customer",
      },
    },
    {
      authorization: {
        ...importedSpec.authorization,
        token_refresh: "other",
      },
    },
    {
      authorization: {
        ...importedSpec.authorization,
        client: { type: "kernel_managed" },
      },
    },
    ...[{}, { id: config.id, name: config.name }, { name: "../bad" }].map(
      (provider_config) => ({
        authorization: {
          ...importedSpec.authorization,
          client: { type: "customer_managed", provider_config },
        },
      }),
    ),
  ])(
    "rejects incomplete/mismatched grants and selectors without leaking tokens",
    async (spec) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call("manage_vault_wallets", {
          ...importedCreate,
          spec,
        });
        expect(result.isError).toBe(true);
        expectSecretFree(result);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );

  test.each(["link", "agentcard"])(
    "preserves %s recovery_required without polling or invocation hints",
    async (provider) => {
      const recovery = {
        ...item,
        state: { provider, status: "recovery_required" },
        available_operations: [],
      };
      const fixture = await connectVaultTest([Response.json(recovery)]);
      try {
        const result = await fixture.call("manage_vault_items", {
          action: "get",
          vault: "checkout",
          key: "order-1",
          wait: 60,
        });
        expect(toolResultJSON(result).item.state.status).toBe(
          "recovery_required",
        );
        expect(toolResultJSON(result).hints.invocation).toEqual([]);
        expect(toolResultJSON(result).guidance.join(" ")).toContain(
          "reconcile",
        );
        expect(fixture.requests).toHaveLength(1);
      } finally {
        await fixture.close();
      }
    },
  );

  test("safely reads existing VGS wallets provisioned by a trusted backend", async () => {
    const wallet = {
      id: "vi_vgs_wallet",
      key: "vgs-wallet",
      type: "wallet",
      spec: {
        provider: "vgs",
        provider_config: { id: "vpc_vgs", name: "issuer-vault" },
      },
      state: { provider: "vgs", status: "connected" },
      available_operations: [],
      available_expansions: [],
    };
    const fixture = await connectVaultTest([Response.json(wallet)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_items", {
          action: "get",
          vault: "checkout",
          key: wallet.key,
        }),
      );
      expect(result.item).toMatchObject({
        type: "wallet",
        spec: {
          provider: "vgs",
          provider_config: { id: "vpc_vgs", name: "issuer-vault" },
        },
        state: { provider: "vgs", status: "connected" },
      });
      expect(result.guidance.join(" ")).toContain(
        "wallets connect a payment provider",
      );
    } finally {
      await fixture.close();
    }
  });

  test("authorizes and guides an existing VGS card without exposing aliases", async () => {
    const aliases = {
      pan_alias: "private-pan-alias",
      cvc_alias: "private-cvc-alias",
    };
    const requested = {
      id: "vi_vgs_card",
      key: "vgs-card",
      type: "card",
      spec: {
        provider: "vgs",
        wallet: "vgs-wallet",
        card_mode: "cvc_only",
        card: aliases,
        amount: 1234,
        currency: "usd",
        merchant_name: "Example Shop",
        merchant_url: "https://shop.example/checkout",
      },
      state: { provider: "vgs", status: "requested" },
      available_operations: [
        { type: "authorize", description: "Reveal aliases for this purchase." },
      ],
      available_expansions: [],
    };
    const pending = {
      ...requested,
      state: { provider: "vgs", status: "pending_authorization" },
    };
    const ready = {
      ...requested,
      state: { provider: "vgs", status: "ready" },
      available_operations: [
        { type: "fill", description: "Fill the CVC at checkout." },
      ],
    };
    const fixture = await connectVaultTest([
      Response.json(requested),
      Response.json(requested),
      Response.json(ready),
      Response.json(pending),
      Response.json(requested),
    ]);
    try {
      const missingBrowser = await fixture.call("manage_vault_cards", {
        action: "authorize",
        vault: "checkout",
        key: requested.key,
      });
      expect(missingBrowser.isError).toBe(true);
      expect(toolResultText(missingBrowser)).toBe(
        "vgs cards require browser_id on initial authorization; pass browser_id for a browser with this vault attached.",
      );
      expect(fixture.requests).toHaveLength(1);

      const withBrowser = await fixture.call("manage_vault_cards", {
        action: "authorize",
        vault: "checkout",
        key: requested.key,
        browser_id: "brr_123",
      });
      expect(withBrowser.isError).not.toBe(true);
      expect(fixture.requests).toHaveLength(3);
      expect(fixture.requests[2]).toMatchObject({
        method: "POST",
        body: { type: "authorize", browser_id: "brr_123" },
      });
      const json = toolResultJSON(withBrowser);
      expect(json.item).toMatchObject({
        spec: { provider: "vgs", card_mode: "cvc_only" },
        state: { provider: "vgs", status: "ready" },
      });
      expect(JSON.stringify(json)).not.toContain(aliases.pan_alias);
      expect(JSON.stringify(json)).not.toContain(aliases.cvc_alias);
      const guidance = json.guidance.join(" ");
      expect(guidance).toContain("trusted backend");
      expect(guidance).toContain("all browser egress");
      expect(guidance).toContain("cvc_only fills only cvc");
      expect(guidance).toContain("egress chains through the card vault's proxy");
      expect(guidance).toContain(
        "without chaining, or if early routing fails, routing starts at first fill",
      );
      expect(guidance).not.toContain("without browser_id");
      expect(guidance).toContain("reload/re-enter it if already open");

      const pendingMissingBrowser = await fixture.call("manage_vault_cards", {
        action: "authorize",
        vault: "checkout",
        key: requested.key,
      });
      expect(pendingMissingBrowser.isError).toBe(true);
      expect(toolResultText(pendingMissingBrowser)).toBe(
        "vgs cards require browser_id on initial authorization; pass browser_id for a browser with this vault attached.",
      );
      expect(fixture.requests).toHaveLength(4);

      const wrongInputs = await fixture.call("manage_vault_items", {
        action: "invoke",
        vault: "checkout",
        key: requested.key,
        operation: "authorize",
        inputs: {
          browser_id: "brr_123",
          page_url: "https://shop.example/checkout",
        },
      });
      expect(toolResultText(wrongInputs)).toBe(
        "vgs cards require browser_id on initial authorization and do not accept page_url; pass browser_id alone.",
      );
      expect(fixture.requests).toHaveLength(5);
    } finally {
      await fixture.close();
    }
  });

  test("preserves omitted vs explicit empty pending-card fields", async () => {
    const fixture = await connectVaultTest([
      Response.json(item),
      Response.json(item),
    ]);
    try {
      for (const spec of [
        linkSpec,
        { ...linkSpec, line_items: [], totals: [], metadata: {} },
      ]) {
        await fixture.call("manage_vault_cards", {
          action: "update",
          vault: "checkout",
          key: "order-1",
          provider: "link",
          spec,
        });
      }
      expect(fixture.requests.map(({ body }) => body)).toEqual([
        { spec: { ...linkSpec, provider: "link" } },
        {
          spec: {
            ...linkSpec,
            provider: "link",
            line_items: [],
            totals: [],
            metadata: {},
          },
        },
      ]);
    } finally {
      await fixture.close();
    }
  });
});
