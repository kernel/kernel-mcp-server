import { describe, expect, test } from "bun:test";
import {
  toolResultJSON,
  toolResultText,
} from "@/lib/mcp/mcp-test-fixtures";
import { connectVaultTest, item } from "@/lib/mcp/tools/vaults.test-fixtures";

const target = { vault: "checkout", key: "wallet-1" };
const enrollmentURL =
  "https://vault.kernel.example/card#capability=private-enrollment";
const ingestURL =
  "https://cards.kernel.example/vault/card-ingest/private-capability";
const balanceSetupURL =
  "https://link.example/balance/setup?session=opaque-user-capability";

const kernelWallet = {
  ...item,
  key: "wallet-1",
  type: "wallet",
  spec: { provider: "kernel" },
  state: { provider: "kernel", status: "connected" },
  available_operations: [
    {
      type: "add_payment_method",
      description: "Start hosted card enrollment.",
    },
    {
      type: "remove_payment_method",
      description: "Remove one card.",
    },
  ],
  available_expansions: [{ type: "payment_methods", description: "Cards." }],
};

const linkWallet = {
  ...item,
  key: "wallet-1",
  type: "wallet",
  spec: {
    provider: "link",
    authorization: {
      method: "oauth",
      client: { type: "kernel_managed" },
    },
  },
  state: { provider: "link", status: "connected" },
  available_operations: [
    {
      type: "link_balance_setup",
      description: "Open Link balance setup.",
    },
  ],
  available_expansions: [
    { type: "payment_methods", description: "Live payment methods." },
    { type: "link_user_info", description: "Live Link user info." },
  ],
};

const pendingPaymentMethod = {
  id: "pm_kernel_2",
  provider: "kernel",
  type: "card",
  is_default: false,
  display: { label: "Visa 0000", brand: "visa", last4: "0000" },
  capabilities: {
    single_use_card: { eligible: false, reasons: ["enrollment_pending"] },
  },
  status: "pending_enrollment",
  status_reason: "",
  action: {
    name: "card_enrollment",
    url: enrollmentURL,
    capture_token: "private-capture-token",
  },
  expires_at: "2026-10-01T12:30:00Z",
  provider_private: "hidden",
};

describe("Kernel wallet payment methods", () => {
  test("advertises grouped add/remove actions and explicit card funding selection", async () => {
    const fixture = await connectVaultTest([]);
    try {
      const { tools } = await fixture.client.listTools();
      const wallets = tools.find(({ name }) => name === "manage_vault_wallets");
      const cards = tools.find(({ name }) => name === "manage_vault_cards");
      const items = tools.find(({ name }) => name === "manage_vault_items");
      expect(wallets?.inputSchema.properties?.action).toMatchObject({
        enum: [
          "create",
          "payment_methods",
          "link_balance_setup",
          "add_payment_method",
          "remove_payment_method",
        ],
      });
      expect(wallets?.description).toContain('"link_balance_setup"');
      expect(wallets?.inputSchema.properties?.payment_method_id).toMatchObject({
        description: expect.stringContaining("vaults:write plus vaults:use"),
      });
      expect(wallets?.inputSchema.properties?.enrollment).toMatchObject({
        enum: ["hosted", "server"],
        description: expect.stringContaining("vaults:write plus vaults:use"),
      });
      expect(cards?.description).toContain(
        "payment_method_id may explicitly select a method",
      );
      expect(items?.description).toContain(
        "connected KERNEL wallets may advertise add_payment_method",
      );
      expect(JSON.stringify(wallets?.inputSchema)).not.toContain(
        "capture_token",
      );
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test("projects every Kernel payment-method status from the live expansion", async () => {
    const statuses = [
      "pending_enrollment",
      "active",
      "removal_pending",
      "recovery_required",
    ] as const;
    const expanded = {
      ...kernelWallet,
      expanded: {
        payment_methods: statuses.map((status, index) => ({
          ...pendingPaymentMethod,
          id: `pm_${index}`,
          status,
          status_reason: `${status}_reason`,
          ...(status !== "pending_enrollment" && {
            action: undefined,
            expires_at: undefined,
          }),
        })),
      },
    };
    const fixture = await connectVaultTest([Response.json(expanded)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "payment_methods",
        }),
      );
      expect(
        result.item.expanded.payment_methods.map(
          (method: { status: string }) => method.status,
        ),
      ).toEqual(statuses);
      expect(
        result.item.expanded.payment_methods.map(
          (method: { status_reason: string }) => method.status_reason,
        ),
      ).toEqual(statuses.map((status) => `${status}_reason`));
      expect(JSON.stringify(result)).not.toContain("private-capture-token");
      expect(result.guidance.join(" ")).toContain(
        "removal_pending refuses payments",
      );
      expect(result.guidance.join(" ")).toContain(
        "unreadable stored card can refuse removal and requires private support",
      );
    } finally {
      await fixture.close();
    }
  });

  test("starts hosted enrollment and preserves false values without exposing capture tokens", async () => {
    const fixture = await connectVaultTest([
      Response.json(kernelWallet),
      Response.json({
        type: "add_payment_method",
        payment_method: pendingPaymentMethod,
      }),
    ]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "add_payment_method",
        }),
      );
      expect(result.result).toEqual({
        type: "add_payment_method",
        payment_method: {
          id: "pm_kernel_2",
          provider: "kernel",
          type: "card",
          is_default: false,
          status: "pending_enrollment",
          status_reason: "",
          expires_at: "2026-10-01T12:30:00Z",
          display: { label: "Visa 0000", brand: "visa", last4: "0000" },
          capabilities: {
            single_use_card: {
              eligible: false,
              reasons: ["enrollment_pending"],
            },
          },
          action: { name: "card_enrollment", url: enrollmentURL },
        },
      });
      expect(result.guidance).toContain("single-use card_enrollment");
      expect(JSON.stringify(result)).not.toContain("private-capture-token");
      expect(JSON.stringify(result)).not.toContain("provider_private");
      expect(
        fixture.requests.map(({ method, path, body }) => ({
          method,
          path,
          body,
        })),
      ).toEqual([
        {
          method: "GET",
          path: "/vaults/checkout/items/wallet-1",
          body: undefined,
        },
        {
          method: "POST",
          path: "/vaults/checkout/items/wallet-1/operations",
          body: { type: "add_payment_method" },
        },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("starts server enrollment and exposes only the issuer ingest action", async () => {
    const serverMethod = {
      ...pendingPaymentMethod,
      action: {
        name: "card_ingest",
        url: ingestURL,
        capture_token: "must-not-leak",
      },
      expires_at: "2026-10-01T12:05:00Z",
    };
    const fixture = await connectVaultTest([
      Response.json(kernelWallet),
      Response.json({
        type: "add_payment_method",
        payment_method: serverMethod,
      }),
    ]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "add_payment_method",
          enrollment: "server",
        }),
      );
      expect(fixture.requests[1].body).toEqual({
        type: "add_payment_method",
        enrollment: "server",
      });
      expect(result.result.payment_method.action).toEqual({
        name: "card_ingest",
        url: ingestURL,
      });
      expect(result.guidance).toContain("trusted card issuer backend");
      expect(result.guidance).toContain("5 minutes");
      expect(JSON.stringify(result)).not.toContain("must-not-leak");
    } finally {
      await fixture.close();
    }
  });

  test("projects issuer metadata after server enrollment completes", async () => {
    const expanded = {
      ...kernelWallet,
      expanded: {
        payment_methods: [
          {
            ...pendingPaymentMethod,
            status: "active",
            action: undefined,
            expires_at: undefined,
            issuer_reference: "issuer-card-42",
            valid_until: "2026-10-01T13:00:00Z",
          },
        ],
      },
    };
    const fixture = await connectVaultTest([Response.json(expanded)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "payment_methods",
        }),
      );
      expect(result.item.expanded.payment_methods[0]).toMatchObject({
        issuer_reference: "issuer-card-42",
        valid_until: "2026-10-01T13:00:00Z",
      });
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { type: "add_payment_method", payment_method: { id: "pm_kernel_2" } },
    "unexpected",
  ])(
    "does not report a malformed add response as success",
    async (response) => {
      const fixture = await connectVaultTest([
        Response.json(kernelWallet),
        Response.json(response),
      ]);
      try {
        const result = await fixture.call("manage_vault_wallets", {
          ...target,
          action: "add_payment_method",
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain(
          "unrecognized payment-method response",
        );
        expect(fixture.requests.map(({ method }) => method)).toEqual([
          "GET",
          "POST",
        ]);
      } finally {
        await fixture.close();
      }
    },
  );

  test("removes exactly one selected payment method", async () => {
    const fixture = await connectVaultTest([
      Response.json(kernelWallet),
      Response.json({
        type: "remove_payment_method",
        payment_method_id: "pm_kernel_2",
        status: "removed",
        opaque: "hidden",
      }),
    ]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "remove_payment_method",
          payment_method_id: "pm_kernel_2",
        }),
      );
      expect(result.result).toEqual({
        type: "remove_payment_method",
        payment_method_id: "pm_kernel_2",
        status: "removed",
      });
      expect(result.guidance).toContain(
        "wallet remains connected even if none remain",
      );
      expect(JSON.stringify(result)).not.toContain("hidden");
      expect(fixture.requests[1].body).toEqual({
        type: "remove_payment_method",
        payment_method_id: "pm_kernel_2",
      });
    } finally {
      await fixture.close();
    }
  });

  test("reports a lost removal response after submission without exposing capability URLs", async () => {
    const fixture = await connectVaultTest([
      Response.json(kernelWallet),
      new Error(`network failed ${enrollmentURL}`),
    ]);
    try {
      const result = await fixture.call("manage_vault_wallets", {
        ...target,
        action: "remove_payment_method",
        payment_method_id: "pm_kernel_2",
      });
      const text = JSON.stringify(result);
      expect(result.isError).toBe(true);
      expect(text).toContain(
        "no response was received from the api after the operation was submitted",
      );
      expect(text).not.toContain(enrollmentURL);
      expect(fixture.requests.map(({ method }) => method)).toEqual([
        "GET",
        "POST",
      ]);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    {
      name: "unadvertised add",
      wallet: { ...kernelWallet, available_operations: [] },
      action: "add_payment_method",
      payment_method_id: undefined,
    },
    {
      name: "unadvertised remove",
      wallet: { ...kernelWallet, available_operations: [] },
      action: "remove_payment_method",
      payment_method_id: "pm_kernel_2",
    },
    {
      name: "non-Kernel wallet",
      wallet: {
        ...kernelWallet,
        spec: { provider: "link" },
        state: { provider: "link", status: "connected" },
      },
      action: "add_payment_method",
      payment_method_id: undefined,
    },
  ])("does not submit $name", async ({ wallet, action, payment_method_id }) => {
    const fixture = await connectVaultTest([Response.json(wallet)]);
    try {
      const result = await fixture.call("manage_vault_wallets", {
        ...target,
        action,
        ...(payment_method_id && { payment_method_id }),
      });
      expect(result.isError).toBe(true);
      expect(fixture.requests.map(({ method }) => method)).toEqual(["GET"]);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { action: "remove_payment_method", payment_method_id: undefined },
    { action: "remove_payment_method", payment_method_id: "" },
    { action: "add_payment_method", payment_method_id: "pm_kernel_2" },
  ])(
    "rejects invalid grouped action inputs before reading the wallet: $action",
    async ({ action, payment_method_id }) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call("manage_vault_wallets", {
          ...target,
          action,
          ...(payment_method_id !== undefined && { payment_method_id }),
        });
        expect(result.isError).toBe(true);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );

  test("supports both payment-method operations through advertised generic invocation", async () => {
    const fixture = await connectVaultTest([
      Response.json(kernelWallet),
      Response.json({
        type: "add_payment_method",
        payment_method: pendingPaymentMethod,
      }),
      Response.json(kernelWallet),
      Response.json({
        type: "remove_payment_method",
        payment_method_id: "pm_kernel_2",
        status: "removed",
      }),
    ]);
    try {
      const added = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "add_payment_method",
        inputs: { enrollment: "server" },
      });
      const removed = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "remove_payment_method",
        inputs: { payment_method_id: "pm_kernel_2" },
      });
      expect(added.isError).toBeUndefined();
      expect(removed.isError).toBeUndefined();
      expect(fixture.requests[1].body).toEqual({
        type: "add_payment_method",
        enrollment: "server",
      });
      expect(fixture.requests[3].body).toEqual({
        type: "remove_payment_method",
        payment_method_id: "pm_kernel_2",
      });
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { operation: "add_payment_method", inputs: { unexpected: true } },
    { operation: "add_payment_method", inputs: { enrollment: "batch" } },
    { operation: "remove_payment_method", inputs: {} },
    {
      operation: "remove_payment_method",
      inputs: { payment_method_id: "x".repeat(129) },
    },
    {
      operation: "remove_payment_method",
      inputs: { payment_method_id: "pm_kernel_2", unexpected: false },
    },
  ])(
    "rejects invalid generic $operation inputs before reading the wallet",
    async ({ operation, inputs }) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call("manage_vault_items", {
          ...target,
          action: "invoke",
          operation,
          inputs,
        });
        expect(result.isError).toBe(true);
        expect(fixture.requests).toHaveLength(0);
        expect(JSON.stringify(result)).not.toContain("x".repeat(129));
      } finally {
        await fixture.close();
      }
    },
  );

  test("adds operation-specific invocation hints without treating them as approval", async () => {
    const fixture = await connectVaultTest([Response.json(kernelWallet)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_items", {
          ...target,
          action: "get",
        }),
      );
      const hints = Object.fromEntries(
        result.hints.invocation.map(
          (hint: {
            arguments: { operation: string };
            required_inputs?: string[];
            requires_user_approval: boolean;
          }) => [hint.arguments.operation, hint],
        ),
      );
      expect(hints.add_payment_method).toMatchObject({
        requires_user_approval: true,
      });
      expect(hints.add_payment_method.required_inputs).toBeUndefined();
      expect(hints.remove_payment_method).toMatchObject({
        required_inputs: ["payment_method_id"],
        requires_user_approval: true,
      });
    } finally {
      await fixture.close();
    }
  });
});

describe("Link balance setup", () => {
  test("projects live balance amounts including zero", async () => {
    const expanded = {
      ...linkWallet,
      expanded: {
        payment_methods: [
          {
            id: "pm_link_balance",
            provider: "link",
            type: "balance",
            is_default: false,
            display: { label: "Link balance" },
            capabilities: {},
            balance: {
              available: { amount: 0, currency: "usd" },
              provider_private: "hidden",
            },
          },
        ],
      },
    };
    const fixture = await connectVaultTest([Response.json(expanded)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "payment_methods",
        }),
      );
      expect(result.item.expanded.payment_methods[0]).toMatchObject({
        id: "pm_link_balance",
        type: "balance",
        balance: { available: { amount: 0, currency: "usd" } },
      });
      expect(JSON.stringify(result)).not.toContain("provider_private");
      expect(result.guidance.join(" ")).toContain(
        "payment_methods is live provider data",
      );
      expect(result.guidance.join(" ")).toContain("never stores the balance");
      expect(result.guidance.join(" ")).toContain(
        'manage_vault_wallets action "link_balance_setup"',
      );
      expect(result.guidance.join(" ")).toContain(
        'manage_vault_items action "invoke" with operation "link_balance_setup"',
      );
    } finally {
      await fixture.close();
    }
  });

  test("advertises bounded whole-dollar suggestions and forwards grouped setup", async () => {
    const fixture = await connectVaultTest([
      Response.json(linkWallet),
      Response.json({
        type: "link_balance_setup",
        url: balanceSetupURL,
        provider_private: "hidden",
      }),
    ]);
    try {
      const wallets = (await fixture.client.listTools()).tools.find(
        ({ name }) => name === "manage_vault_wallets",
      );
      expect(
        wallets?.inputSchema.properties?.desired_balance_amount,
      ).toMatchObject({
        minimum: 100,
        multipleOf: 100,
      });
      expect(
        wallets?.inputSchema.properties?.desired_transaction_limit,
      ).toMatchObject({
        minimum: 100,
        maximum: 50000,
        multipleOf: 100,
      });

      const result = toolResultJSON(
        await fixture.call("manage_vault_wallets", {
          ...target,
          action: "link_balance_setup",
          desired_balance_amount: 100,
          desired_transaction_limit: 50000,
        }),
      );
      expect(
        fixture.requests.map(({ method, path, body }) => ({
          method,
          path,
          body,
        })),
      ).toEqual([
        {
          method: "GET",
          path: "/vaults/checkout/items/wallet-1",
          body: undefined,
        },
        {
          method: "POST",
          path: "/vaults/checkout/items/wallet-1/operations",
          body: {
            type: "link_balance_setup",
            desired_balance_amount: 100,
            desired_transaction_limit: 50000,
          },
        },
      ]);
      expect(result.result).toEqual({
        type: "link_balance_setup",
        url: balanceSetupURL,
      });
      expect(result.guidance).toContain("only the user can complete");
      expect(result.guidance).toContain("does not expire");
      expect(result.guidance).toContain("balance.available");
      expect(result.guidance).toContain(
        'manage_vault_wallets action "payment_methods"',
      );
      expect(result.guidance).toContain("still require the user's approval");
      expect(JSON.stringify(result)).not.toContain("provider_private");
    } finally {
      await fixture.close();
    }
  });

  test("supports advertised generic invocation and optional fields", async () => {
    const fixture = await connectVaultTest([
      Response.json(linkWallet),
      Response.json({ type: "link_balance_setup", url: balanceSetupURL }),
    ]);
    try {
      const items = (await fixture.client.listTools()).tools.find(
        ({ name }) => name === "manage_vault_items",
      );
      const inputsDescription = String(
        (
          items?.inputSchema.properties?.inputs as
            | { description?: string }
            | undefined
        )?.description,
      );
      expect(inputsDescription).toContain("at least 100");
      expect(inputsDescription).toContain("over $150 added");
      expect(inputsDescription).toContain("at most 50000");

      const result = toolResultJSON(
        await fixture.call("manage_vault_items", {
          ...target,
          action: "invoke",
          operation: "link_balance_setup",
          inputs: { desired_balance_amount: 200 },
        }),
      );
      expect(fixture.requests[1].body).toEqual({
        type: "link_balance_setup",
        desired_balance_amount: 200,
      });
      expect(result.result.url).toBe(balanceSetupURL);
    } finally {
      await fixture.close();
    }
  });

  test("explains Link balance eligibility when setup is not advertised", async () => {
    const fixture = await connectVaultTest([
      Response.json({ ...linkWallet, available_operations: [] }),
    ]);
    try {
      const result = await fixture.call("manage_vault_wallets", {
        ...target,
        action: "link_balance_setup",
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        'manage_vault_items action "get" with expand ["link_user_info"]',
      );
      expect(toolResultText(result)).toContain(
        "eligible_for_balance depends on both the user and this wallet's link client",
      );
      expect(fixture.requests).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test("rejects an unsafe setup response without echoing its secret", async () => {
    const fixture = await connectVaultTest([
      Response.json(linkWallet),
      Response.json({
        type: "link_balance_setup",
        url: "https://link.example/setup?access_token=hidden-capability",
      }),
    ]);
    try {
      const result = await fixture.call("manage_vault_wallets", {
        ...target,
        action: "link_balance_setup",
      });
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain(
        "unrecognized Link balance setup response",
      );
      expect(toolResultText(result)).toContain(
        'manage_vault_wallets action "payment_methods"',
      );
      expect(toolResultText(result)).not.toContain("hidden-capability");
    } finally {
      await fixture.close();
    }
  });

  test.each([
    {
      tool: "manage_vault_wallets",
      args: {
        ...target,
        action: "link_balance_setup",
        desired_balance_amount: 0,
      },
    },
    {
      tool: "manage_vault_wallets",
      args: {
        ...target,
        action: "link_balance_setup",
        desired_balance_amount: 150,
      },
    },
    {
      tool: "manage_vault_wallets",
      args: {
        ...target,
        action: "link_balance_setup",
        desired_transaction_limit: 50100,
      },
    },
    {
      tool: "manage_vault_items",
      args: {
        ...target,
        action: "invoke",
        operation: "link_balance_setup",
        inputs: { desired_transaction_limit: 0 },
      },
    },
    {
      tool: "manage_vault_items",
      args: {
        ...target,
        action: "invoke",
        operation: "link_balance_setup",
        inputs: { unexpected: false },
      },
    },
  ])(
    "rejects invalid setup suggestions before reading the wallet",
    async ({ tool, args }) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call(tool, args);
        expect(result.isError).toBe(true);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );
});

describe("Kernel purchase funding selection", () => {
  const cardSpec = {
    wallet: "wallet-1",
    payment_method_id: "pm_kernel_2",
    amount: 1999,
    currency: "USD",
    merchant_name: "Example Shop",
    merchant_url: "https://shop.example/pay",
    merchant_country: "US",
  };

  test("forwards an optional Kernel card payment_method_id and projects funding state", async () => {
    const response = {
      ...item,
      spec: { ...cardSpec, provider: "kernel" },
      state: {
        provider: "kernel",
        status: "requested",
        payment_method_id: "pm_kernel_2",
        funding_status: "removed",
      },
    };
    const fixture = await connectVaultTest([Response.json(response)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_cards", {
          action: "create",
          provider: "kernel",
          vault: "checkout",
          key: "order-1",
          spec: cardSpec,
        }),
      );
      expect(fixture.requests[0].body).toEqual({
        type: "card",
        spec: { ...cardSpec, provider: "kernel" },
      });
      expect(result.item.spec.payment_method_id).toBe("pm_kernel_2");
      expect(result.item.state).toMatchObject({
        payment_method_id: "pm_kernel_2",
        funding_status: "removed",
      });
    } finally {
      await fixture.close();
    }
  });

  test.each(["", "x".repeat(129)])(
    "rejects invalid Kernel card payment_method_id %p",
    async (payment_method_id) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call("manage_vault_cards", {
          action: "create",
          provider: "kernel",
          vault: "checkout",
          key: "order-1",
          spec: { ...cardSpec, payment_method_id },
        });
        expect(result.isError).toBe(true);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );
});
