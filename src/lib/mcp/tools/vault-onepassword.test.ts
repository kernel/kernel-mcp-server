import { describe, expect, test } from "bun:test";
import { toolResultJSON, toolResultText } from "@/lib/mcp/mcp-test-fixtures";
import { connectVaultTest } from "./vaults.test-fixtures";

const target = { vault: "user-123", key: "example-login" };
const requestID = "private-access-request-id";
const reference = "eyJpZCI6InByaXZhdGUtYWNjZXNzLXJlcXVlc3QtaWQifQ";
const approvalLink = `onepassword://grant-brokered-access?access_request_reference=${reference}`;
const approvalInstructions = `Present ${approvalLink} for ${requestID}.`;
const oauthURL =
  "https://1password.example/oauth/authorize?client_id=kernel&state=opaque";
const connectURL =
  "https://start.1password.example/connect/kernel?state=opaque";

const account = {
  id: "vi_account",
  key: "onepassword",
  type: "credential_account",
  spec: {
    provider: "1password",
    authorization: { method: "oauth", client: { type: "kernel_managed" } },
  },
  state: { provider: "1password", status: "pending_authorization" },
  action: {
    name: "1password_oauth",
    url: oauthURL,
    connect_url: connectURL,
  },
  available_operations: [],
  available_expansions: [],
  created_at: "2026-09-25T00:00:00Z",
  updated_at: "2026-09-25T00:00:00Z",
};

const requests = {
  version: 2,
  goal: "Sign in to Example",
  entries: [
    {
      type: "login",
      parameters: { website: "https://example.com/login" },
      reason: "Check order status",
      keywords: ["example"],
    },
  ],
};

const pendingCredential = {
  id: "vi_credential",
  key: target.key,
  type: "credential",
  version: 1,
  spec: { provider: "1password", account: account.key, requests },
  state: {
    provider: "1password",
    status: "pending_authorization",
    access_request_id: requestID,
    access_request: {
      id: requestID,
      path: "private-provider-path",
      identity: "private-provider-identity",
      createdAt: "2026-09-25T00:00:00Z",
      state: "pending",
      has_autofill_token: false,
      granted_count: 0,
      entries: [{ ...requests.entries[0], id: "entry-1" }],
    },
  },
  action: {
    name: "1password_access_approval",
    url: approvalLink,
    access_request_reference: reference,
    instructions: approvalInstructions,
  },
  available_operations: [
    { type: "1pw_access_request_status", description: "Check the request." },
  ],
  available_expansions: [],
  created_at: "2026-09-25T00:00:00Z",
  updated_at: "2026-09-25T00:00:00Z",
};

const readyCredential = {
  ...pendingCredential,
  state: {
    provider: "1password",
    status: "ready",
    access_request: {
      ...pendingCredential.state.access_request,
      state: "resolved",
      has_autofill_token: true,
      granted_count: 1,
    },
  },
  action: undefined,
  available_operations: [{ type: "1pw_fill", description: "Fill and submit." }],
};

function expectNoReferences(value: unknown, { approvalLink = false } = {}) {
  const text = JSON.stringify(value);
  for (const privateValue of [
    requestID,
    ...(approvalLink ? [] : [reference, "access_request_reference="]),
    "private-provider-path",
    "private-provider-identity",
    "/approval/",
  ])
    expect(text).not.toContain(privateValue);
}

describe("1Password vault credentials", () => {
  test("steers agents to ask which credential path the user prefers", async () => {
    const fixture = await connectVaultTest([]);
    try {
      const { tools } = await fixture.client.listTools();
      const descriptionOf = (name: string) =>
        tools.find((tool) => tool.name === name)?.description ?? "";
      const credentials = descriptionOf("manage_vault_credentials");
      expect(credentials).toContain(
        'first use manage_vault_items action "list"',
      );
      expect(credentials).toContain("ask the user to choose");
      expect(credentials).toContain(
        "is it saved in their own 1password, or would they rather enter it in a secure KERNEL form?",
      );
      expect(credentials).toContain("never choose the provider for them");
      expect(credentials).toContain(
        "personal, non-shared logins only, not passkeys",
      );
      expect(credentials).toContain("never open, decode, or approve");
      expect(credentials).toContain(
        "imported approvals and stored tokens are api-only",
      );
      expect(credentials).toContain(
        "never ask for their keys, tokens or references in chat",
      );
      expect(descriptionOf("manage_vaults")).toContain(
        "reuse an existing credential for the site first",
      );
      const items = descriptionOf("manage_vault_items");
      expect(items).toContain("1pw_create_access_request");
      expect(items).toContain("1pw_access_request_status");
      expect(items).toContain("recover a failed account link");
      expect(items).toContain("1pw_disconnect");
      expect(items).toContain("provider_revocation_pending");
      expect(descriptionOf("manage_vaults")).toContain(
        "provider_revocation_pending",
      );
      expect(items).toContain(
        "1pw_create_access_request and 1pw_access_request_status need no browser",
      );
      expect(items).toContain(
        "the 1password extension decides whether an approved login matches the page",
      );
      expect(items).toContain(
        "ask the owner which to use and pass its entry_id",
      );
      const itemInputs = tools.find(({ name }) => name === "manage_vault_items")
        ?.inputSchema.properties?.inputs as { description?: string };
      expect(itemInputs.description).toContain(
        "page origin does not identify exactly one",
      );
      expect(itemInputs.description).toContain(
        "1pw_disconnect takes no inputs",
      );
      expect(credentials).toContain(
        "no approval link exists before that request",
      );
      expect(descriptionOf("manage_vaults")).toContain(
        "request access with 1pw_create_access_request, which needs no browser",
      );
      expect(descriptionOf("manage_vaults")).toContain(
        "create a browser with this vault attached only when ready to invoke 1pw_fill",
      );
      for (const { description } of tools) {
        expect(description).not.toContain("reconcile_access");
        expect(description).not.toContain("never returns access-request ids");
        expect(description).not.toMatch(/confirms it is their account/);
        expect(description).not.toMatch(/Family/i);
      }
      expect(fixture.requests).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { action: "create", spec: { fields: [{ name: "a", type: "text" }] } },
    { action: "connect_account" },
  ])("requires an explicit provider for $action", async (args) => {
    const fixture = await connectVaultTest([]);
    try {
      const result = await fixture.call("manage_vault_credentials", {
        ...target,
        ...args,
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("ask the user");
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { action: "connect_account", provider: "kernel" },
    {
      action: "connect_account",
      provider: "1password",
      spec: {
        account: "onepassword",
        logins: [{ website: "https://example.com" }],
      },
    },
    {
      action: "update",
      provider: "1password",
      version: 1,
      spec: { description: "Example" },
    },
    {
      action: "create",
      provider: "1password",
      spec: {
        account: "onepassword",
        logins: [{ website: "http://example.com" }],
      },
    },
    {
      action: "create",
      provider: "1password",
      spec: {
        account: "onepassword",
        logins: [{ website: "https://example.com" }],
        integration_key: "private-integration-key",
      },
    },
    {
      action: "create",
      provider: "1password",
      spec: {
        account: "onepassword",
        access_request_id: requestID,
        resolved: [{ reference }],
        logins: [
          {
            id: "entry-1",
            website: "https://example.com",
          },
        ],
      },
    },
    {
      action: "create",
      provider: "1password",
      spec: {
        logins: [{ website: "https://example.com" }],
        access_token: "private-access-token",
        integration_key: "private-integration-key",
      },
    },
    {
      action: "create",
      provider: "1password",
      spec: {
        account: "onepassword",
        logins: [{ website: "https://example.com", keywords: [] }],
      },
    },
    {
      action: "create",
      provider: "1password",
      spec: { account: "onepassword", logins: [] },
    },
    {
      action: "create",
      provider: "1password",
      spec: {
        account: "onepassword",
        logins: Array.from({ length: 6 }, (_, i) => ({
          website: `https://site${i}.example/login`,
        })),
      },
    },
    {
      action: "create",
      provider: "1password",
      spec: { account_id: "vi_account", website: "https://example.com" },
    },
  ])("rejects invalid 1Password writes without requests (%#)", async (args) => {
    const fixture = await connectVaultTest([]);
    try {
      const result = await fixture.call("manage_vault_credentials", {
        ...target,
        ...args,
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private-integration-key");
      expect(JSON.stringify(result)).not.toContain("private-access-token");
      expectNoReferences(result);
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    {
      action: "create",
      provider: "1password",
      spec: {
        fields: [{ name: "password", type: "password", value: "hunter2" }],
      },
    },
    {
      action: "create",
      provider: "kernel",
      spec: {
        account: "onepassword",
        logins: [{ website: "https://example.com" }],
      },
    },
    {
      action: "update",
      version: 1,
      spec: {
        fields: [{ name: "password", type: "password", value: "hunter2" }],
      },
    },
  ])(
    "rejects a spec that does not match $provider $action before sending",
    async (args) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call("manage_vault_credentials", {
          ...target,
          ...args,
        });
        expect(result.isError).toBe(true);
        const text = JSON.stringify(result);
        expect(text).toContain("no request was sent");
        expect(text).not.toContain("hunter2");
        expect(text).not.toContain("payment");
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );

  test("accepts the Kernel provider on update", async () => {
    const fixture = await connectVaultTest([
      Response.json({
        id: "vi_kernel",
        key: target.key,
        type: "credential",
        version: 3,
        spec: {
          provider: "kernel",
          description: "Example",
          fields: [{ name: "username", type: "text", sensitive: false }],
        },
        state: {
          provider: "kernel",
          status: "ready",
          fields: { username: { has_value: true, value: "alice" } },
        },
        available_operations: [],
        available_expansions: [],
      }),
    ]);
    try {
      const result = await fixture.call("manage_vault_credentials", {
        ...target,
        action: "update",
        provider: "kernel",
        version: 2,
        spec: { description: "Example" },
      });
      expect(result.isError).toBeUndefined();
      expect(fixture.requests[0].body).toEqual({
        type: "credential",
        version: 2,
        spec: { description: "Example" },
      });
    } finally {
      await fixture.close();
    }
  });

  test("connects a Kernel-managed 1Password account for human consent", async () => {
    const fixture = await connectVaultTest([Response.json(account)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_credentials", {
          vault: target.vault,
          key: account.key,
          action: "connect_account",
          provider: "1password",
        }),
      );
      expect(fixture.requests[0]).toMatchObject({
        method: "PUT",
        body: {
          type: "credential_account",
          spec: {
            provider: "1password",
            authorization: {
              method: "oauth",
              client: { type: "kernel_managed" },
            },
          },
        },
      });
      expect(result.item.action).toEqual({
        name: "1password_oauth",
        url: oauthURL,
        connect_url: connectURL,
      });
      expect(result.item.state.status).toBe("pending_authorization");
      const guidance = result.guidance.join(" ");
      expect(guidance).toContain("action.connect_url");
      expect(guidance).toContain("their own device");
      expect(guidance).toContain("on ios or android");
      expect(guidance).toContain("web flow and can support signup");
      expect(guidance).toContain("also offer action.url");
      expect(guidance).toContain(
        "someone already using 1password on a computer",
      );
      expect(guidance).toContain(
        "if the connect link leaves the account pending",
      );
      expect(guidance).toContain(
        "whichever link the owner approves or declines first",
      );
      expect(guidance).toContain("both links expire with item.expires_at");
      expect(guidance).toContain(
        "after that, use manage_vault_credentials connect_account again on the same key for fresh links",
      );
      expect(guidance).toContain("recovery actions omit connect_url");
      expect(guidance).toContain("only to the account owner");
      expect(guidance).toContain("account set to this item's key");
      expect(result.guidance.join(" ")).toContain(
        "another end user's vault needs its own connection",
      );
      expect(result.guidance.join(" ")).not.toContain(
        "their 1password account",
      );
    } finally {
      await fixture.close();
    }
  });

  test("offers recovery of a failed account link only when advertised", async () => {
    const recoverable = {
      ...account,
      state: { provider: "1password", status: "reconnect_required" },
      action: undefined,
      available_operations: [
        { type: "1pw_recover", description: "Get a recovery link." },
      ],
    };
    const fixture = await connectVaultTest([
      Response.json(recoverable),
      Response.json(recoverable),
      Response.json({
        ...recoverable,
        action: { name: "1password_oauth", url: oauthURL },
      }),
    ]);
    try {
      const read = toolResultJSON(
        await fixture.call("manage_vault_items", {
          vault: target.vault,
          key: account.key,
          action: "get",
        }),
      );
      const guidance = read.guidance.join(" ");
      expect(guidance).toContain("recover a failed account link");
      expect(guidance).toContain("connect again on the same key");
      expect(guidance).not.toMatch(/integration key|Family/i);
      const result = toolResultJSON(
        await fixture.call("manage_vault_items", {
          vault: target.vault,
          key: account.key,
          action: "invoke",
          operation: "1pw_recover",
        }),
      );
      expect(fixture.requests[2].body).toEqual({ type: "1pw_recover" });
      expect(result.item.action).toEqual({
        name: "1password_oauth",
        url: oauthURL,
      });
      expect(result.item.action).not.toHaveProperty("connect_url");
    } finally {
      await fixture.close();
    }
  });

  test("disconnects a 1Password account without deleting its item", async () => {
    const disconnectable = {
      ...account,
      state: { provider: "1password", status: "connected" },
      action: undefined,
      available_operations: [
        {
          type: "1pw_disconnect",
          description: "End the connection and keep the item.",
        },
      ],
    };
    const revoking = {
      ...disconnectable,
      state: {
        provider: "1password",
        status: "revoking",
        status_reason: "Waiting for provider confirmation",
      },
      available_operations: [],
    };
    const fixture = await connectVaultTest([
      Response.json(disconnectable),
      Response.json(disconnectable),
      Response.json(revoking),
    ]);
    try {
      const read = toolResultJSON(
        await fixture.call("manage_vault_items", {
          vault: target.vault,
          key: account.key,
          action: "get",
        }),
      );
      expect(read.hints.invocation).toContainEqual({
        tool: "manage_vault_items",
        arguments: {
          project: "proj_test",
          vault: target.vault,
          key: account.key,
          action: "invoke",
          operation: "1pw_disconnect",
        },
        requires_user_approval: true,
      });
      expect(read.guidance.join(" ")).toContain(
        "stop fills and end this vault's connection while keeping the item",
      );

      const result = toolResultJSON(
        await fixture.call("manage_vault_items", {
          vault: target.vault,
          key: account.key,
          action: "invoke",
          operation: "1pw_disconnect",
        }),
      );
      expect(fixture.requests[2].body).toEqual({ type: "1pw_disconnect" });
      expect(result.item.state.status).toBe("revoking");
      expect(result.guidance.join(" ")).toContain(
        "revoking means the item is unusable",
      );
      expect(JSON.stringify(result)).not.toContain("deleted_or_not_found");
    } finally {
      await fixture.close();
    }

    const invalid = await connectVaultTest([]);
    try {
      const result = await invalid.call("manage_vault_items", {
        vault: target.vault,
        key: account.key,
        action: "invoke",
        operation: "1pw_disconnect",
        inputs: { unexpected: true },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(
        "1pw_disconnect does not accept inputs",
      );
      expect(invalid.requests).toHaveLength(0);
    } finally {
      await invalid.close();
    }
  });

  test("creates a 1Password credential from a single login request", async () => {
    const fixture = await connectVaultTest([Response.json(pendingCredential)]);
    try {
      const result = await fixture.call("manage_vault_credentials", {
        ...target,
        action: "create",
        provider: "1password",
        spec: {
          account: account.key,
          goal: requests.goal,
          logins: [
            {
              website: "https://example.com/login",
              reason: "Check order status",
              keywords: ["example"],
            },
          ],
        },
      });
      expect(result.isError).toBeUndefined();
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]).toMatchObject({
        method: "PUT",
        body: {
          type: "credential",
          spec: { provider: "1password", account: account.key, requests },
        },
      });
      expectNoReferences(result, { approvalLink: true });
    } finally {
      await fixture.close();
    }
  });

  test("forwards only the native approval link for the account owner", async () => {
    const fixture = await connectVaultTest([Response.json(pendingCredential)]);
    try {
      const result = toolResultJSON(
        await fixture.call("manage_vault_items", { ...target, action: "get" }),
      );
      expectNoReferences(result, { approvalLink: true });
      expect(result.item.action).toEqual({
        name: "1password_access_approval",
        url: approvalLink,
      });
      expect(JSON.stringify(result)).not.toContain(approvalInstructions);
      expect(result.item.spec.requests).toEqual(requests);
      expect(result.item.state).toEqual({
        provider: "1password",
        status: "pending_authorization",
        access_request: {
          state: "pending",
          has_autofill_token: false,
          granted_count: 0,
          entries: [{ ...requests.entries[0], id: "entry-1" }],
        },
      });
      const guidance = result.guidance.join(" ");
      expect(guidance).toContain("unmodified only to the account owner");
      expect(guidance).toContain("never open it in a browser");
      expect(guidance).toContain('action: "invoke"');
      expect(guidance).toContain('operation: "1pw_access_request_status"');
      expect(guidance).toContain("needs no user approval");
      expect(guidance).toContain("it needs no browser");
      expect(guidance).toContain("every 2 seconds");
      expect(guidance).toContain("after 3 minutes");
      expect(guidance).toContain(
        "mcp intentionally omits access_request_reference",
      );
      expect(guidance).toContain(
        "create a browser with this vault attached (KERNEL loads the 1password extension into it on demand)",
      );
      expect(guidance).not.toContain("collection url");
      expect(result.hints.invocation).toEqual([
        expect.objectContaining({
          arguments: expect.objectContaining({
            operation: "1pw_access_request_status",
          }),
          requires_user_approval: false,
        }),
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("validates and forwards paced status timeout including zero", async () => {
    const fixture = await connectVaultTest([
      Response.json(pendingCredential),
      Response.json(pendingCredential),
    ]);
    try {
      const result = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_access_request_status",
        inputs: { timeout_seconds: 0 },
      });
      expect(result.isError).toBeUndefined();
      expect(fixture.requests[1].body).toEqual({
        type: "1pw_access_request_status",
        timeout_seconds: 0,
      });
    } finally {
      await fixture.close();
    }

    const invalid = await connectVaultTest([]);
    try {
      const result = await invalid.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_access_request_status",
        inputs: { timeout_seconds: 121 },
      });
      expect(result.isError).toBe(true);
      expect(invalid.requests).toHaveLength(0);
    } finally {
      await invalid.close();
    }
  });

  test("forwards the native approval link whatever the instructions hold", async () => {
    for (const instructions of [undefined, null, 42]) {
      const fixture = await connectVaultTest([
        Response.json({
          ...pendingCredential,
          action: { ...pendingCredential.action, instructions },
        }),
      ]);
      try {
        const result = toolResultJSON(
          await fixture.call("manage_vault_items", {
            ...target,
            action: "get",
          }),
        );
        expect(result.item.action).toEqual({
          name: "1password_access_approval",
          url: approvalLink,
        });
      } finally {
        await fixture.close();
      }
    }
  });

  test.each([
    `https://api.example/vault/onepassword/approval/vi_credential/${reference}`,
    `onepassword://grant-brokered-access?access_request_reference=${reference}&access_token=secret`,
    `onepassword://grant-brokered-access?access_request_reference=${reference}&access_request_reference=${reference}`,
    `onepassword://other-host?access_request_reference=${reference}`,
    `onepassword://user:pass@grant-brokered-access?access_request_reference=${reference}`,
    `onepassword://grant-brokered-access/path?access_request_reference=${reference}`,
    `onepassword://grant-brokered-access?access_request_reference=${reference}#fragment`,
    "onepassword://grant-brokered-access?access_request_reference=not%20base64url",
  ])(
    "reduces non-native approval links to the action name: %s",
    async (url) => {
      const fixture = await connectVaultTest([
        Response.json({
          ...pendingCredential,
          action: { ...pendingCredential.action, url },
        }),
      ]);
      try {
        const result = toolResultJSON(
          await fixture.call("manage_vault_items", {
            ...target,
            action: "get",
          }),
        );
        expectNoReferences(result);
        expect(JSON.stringify(result)).not.toContain("secret");
        expect(result.item.action).toEqual({
          name: "1password_access_approval",
        });
        expect(result.guidance.join(" ")).toContain(
          "tell the owner the approval link is unavailable",
        );
      } finally {
        await fixture.close();
      }
    },
  );

  test("request access returns the pending item with its approval link", async () => {
    const requestable = {
      ...pendingCredential,
      state: { provider: "1password", status: "pending_authorization" },
      action: undefined,
      available_operations: [
        { type: "1pw_create_access_request", description: "Request access." },
      ],
    };
    const fixture = await connectVaultTest([
      Response.json(requestable),
      Response.json(pendingCredential),
    ]);
    try {
      const result = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_create_access_request",
        inputs: { reason: "Check order status" },
      });
      expect(result.isError).toBeUndefined();
      expect(fixture.requests[1].body).toEqual({
        type: "1pw_create_access_request",
        reason: "Check order status",
      });
      expectNoReferences(result, { approvalLink: true });
      expect(toolResultJSON(result).item.action.url).toBe(approvalLink);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { status: "fill_submitted", isError: undefined, advice: "check the page" },
    {
      status: "fill_failed",
      error_code: "fillFailed",
      isError: true,
      advice: "check the page before filling again",
    },
    {
      status: "fill_unknown",
      error_code: "autosubmitFailed",
      isError: true,
      advice: "do not request access again",
    },
    {
      status: "fill_failed",
      error_code: "noActiveGrant",
      isError: true,
      advice:
        'manage_vault_items action "invoke" with operation "1pw_create_access_request"',
    },
    {
      status: "fill_failed",
      error_code: "invalidToken",
      isError: true,
      advice:
        'manage_vault_credentials action "connect_account" with provider "1password"',
    },
    {
      status: "fill_failed",
      error_code: "integrationKeyInvalid",
      isError: true,
      advice:
        'only with the owner\'s approval, use manage_vault_items action "invoke" with operation "1pw_disconnect"',
    },
    {
      status: "fill_failed",
      error_code: "extensionUnavailable",
      isError: true,
      advice: 'manage_browsers action "create" with this vault in vaults',
    },
    {
      status: "fill_unknown",
      error_code: "someFutureCode",
      isError: true,
      advice: "the form may have been filled or submitted",
    },
    ...[
      "insufficientScope",
      "permissionDenied",
      "featureEntitlementMissing",
    ].map((error_code) => ({
      status: "fill_failed",
      error_code,
      isError: true,
      advice: "filling again will not help",
    })),
    {
      status: "fill_unknown",
      error_code: "constructor",
      isError: true,
      advice: "unrecognized error code",
    },
    {
      status: "fill_unknown",
      error_code: "raw text must not be shared",
      isError: true,
      advice: "inspect the page to see the result",
    },
    {
      status: "fill_unknown",
      isError: true,
      advice: "inspect the page to see the result",
    },
  ])(
    "reports 1pw_fill $status $error_code without treating it as login success",
    async ({ status, error_code, isError, advice }) => {
      const fixture = await connectVaultTest([
        Response.json(readyCredential),
        Response.json({
          type: "1pw_fill",
          status,
          ...(error_code && { error_code }),
          detail: `private ${reference} ${requestID}`,
        }),
      ]);
      try {
        const result = await fixture.call("manage_vault_items", {
          ...target,
          action: "invoke",
          operation: "1pw_fill",
          inputs: {
            browser_id: "browser-1",
            page_url: "https://example.com/login",
          },
        });
        expect(result.isError).toBe(isError);
        const body = toolResultJSON(result);
        expect(body.result).toEqual({
          type: "1pw_fill",
          status,
          ...(error_code &&
            error_code !== "raw text must not be shared" && { error_code }),
        });
        if (status === "fill_submitted") {
          expect(body.guidance).toContain("not that login succeeded");
        }
        expect(body.guidance).toContain(advice);
        expect(JSON.stringify(body)).not.toContain(
          "raw text must not be shared",
        );
        expectNoReferences(result);
      } finally {
        await fixture.close();
      }
    },
  );

  test("explains how to retry 1Password fill after disabling network telemetry", async () => {
    const fixture = await connectVaultTest([
      Response.json(readyCredential),
      Response.json(
        { code: "network_telemetry_enabled", message: `private ${reference}` },
        { status: 409 },
      ),
    ]);
    try {
      const inputs = {
        browser_id: "browser-1",
        page_url: "https://example.com/login",
      };
      const result = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_fill",
        inputs,
      });
      expect(result.isError).toBe(true);
      const message = toolResultText(result);
      expect(message).toContain(
        "network_telemetry_enabled: 1password did not fill",
      );
      expect(message).toContain(
        'manage_browsers action "update" with session_id set to inputs.browser_id',
      );
      expect(message).toContain('{"browser":{"network":{"enabled":false}}}');
      expect(message).toContain(
        'manage_vault_items action "invoke" with operation "1pw_fill"',
      );
      expectNoReferences(result);
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[1].body).toEqual({ type: "1pw_fill", ...inputs });
    } finally {
      await fixture.close();
    }
  });

  test("forwards target_id when duplicate pages share the exact URL", async () => {
    const fixture = await connectVaultTest([
      Response.json(readyCredential),
      Response.json({ type: "1pw_fill", status: "fill_submitted" }),
    ]);
    try {
      const inputs = {
        browser_id: "browser-1",
        page_url: "https://example.com/login",
        target_id: "target-page-2",
        timeout_ms: 30000,
      };
      const result = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_fill",
        inputs,
      });
      expect(result.isError).toBeUndefined();
      expect(fixture.requests[1].body).toEqual({
        type: "1pw_fill",
        ...inputs,
      });
      expect(toolResultJSON(result).guidance).toContain(
        "not that login succeeded",
      );
    } finally {
      await fixture.close();
    }
  });

  test.each([
    { target_id: "" },
    { target_id: "target-page-2", unexpected: false },
  ])(
    "rejects invalid target selection without reading the item",
    async (inputs) => {
      const fixture = await connectVaultTest([]);
      try {
        const result = await fixture.call("manage_vault_items", {
          ...target,
          action: "invoke",
          operation: "1pw_fill",
          inputs: {
            browser_id: "browser-1",
            page_url: "https://example.com/login",
            ...inputs,
          },
        });
        expect(result.isError).toBe(true);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await fixture.close();
      }
    },
  );

  test("requests several logins and fills the one the owner picks", async () => {
    const logins = [
      { website: "https://example.com/login" },
      { website: "https://example.com/login", reason: "Work account" },
      { website: "https://shop.example/signin" },
    ];
    const multiRequests = {
      version: 2,
      entries: logins.map(({ website, ...rest }) => ({
        type: "login",
        parameters: { website },
        ...rest,
      })),
    };
    const ready = {
      ...readyCredential,
      spec: {
        provider: "1password",
        account: account.key,
        requests: multiRequests,
      },
      state: {
        ...readyCredential.state,
        access_request: {
          ...readyCredential.state.access_request,
          granted_count: 3,
          entries: multiRequests.entries.map((entry, i) => ({
            ...entry,
            id: `entry-${i + 1}`,
          })),
        },
      },
    };
    const fixture = await connectVaultTest([
      Response.json({ ...pendingCredential, spec: ready.spec }),
      Response.json(ready),
      Response.json(ready),
      Response.json({ type: "1pw_fill", status: "fill_submitted" }),
    ]);
    try {
      await fixture.call("manage_vault_credentials", {
        ...target,
        action: "create",
        provider: "1password",
        spec: { account: account.key, logins },
      });
      expect(fixture.requests[0].body).toMatchObject({
        spec: {
          provider: "1password",
          account: account.key,
          requests: multiRequests,
        },
      });
      const read = toolResultJSON(
        await fixture.call("manage_vault_items", { ...target, action: "get" }),
      );
      expect(
        read.item.state.access_request.entries.map(
          (entry: { id: string }) => entry.id,
        ),
      ).toEqual(["entry-1", "entry-2", "entry-3"]);
      expect(read.guidance.join(" ")).toContain(
        "page origin does not identify exactly one",
      );
      expect(read.guidance.join(" ")).toContain(
        "ask the owner which one to use and add entry_id",
      );
      await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_fill",
        inputs: {
          browser_id: "browser-1",
          page_url: "https://example.com/login",
          entry_id: "entry-2",
        },
      });
      expect(fixture.requests[3].body).toEqual({
        type: "1pw_fill",
        browser_id: "browser-1",
        page_url: "https://example.com/login",
        entry_id: "entry-2",
      });
    } finally {
      await fixture.close();
    }
  });

  test.each([
    {
      status: "failed",
      expected: "ask the end-user before deleting and recreating",
    },
    { status: "declined", expected: "do not request again unless they ask" },
  ])(
    "tells the agent what a $status request allows",
    async ({ status, expected }) => {
      const fixture = await connectVaultTest([
        Response.json({
          ...pendingCredential,
          state: { provider: "1password", status },
          action: undefined,
          available_operations: [],
        }),
      ]);
      try {
        const read = toolResultJSON(
          await fixture.call("manage_vault_items", {
            ...target,
            action: "get",
          }),
        );
        const guidance = read.guidance.join(" ");
        expect(guidance).toContain(expected);
        expect(guidance).toContain("offer KERNEL-hosted collection");
        expect(fixture.requests).toHaveLength(1);
      } finally {
        await fixture.close();
      }
    },
  );

  test("describes stored-token credentials without exposing or accepting import data", async () => {
    const storedToken = {
      ...readyCredential,
      spec: {
        provider: "1password",
        access_request_id: requestID,
        requests: {
          ...requests,
          entries: [{ ...requests.entries[0], id: "import-entry-1" }],
        },
        resolved: [{ entryId: "import-entry-1", reference }],
        access_token_expires_at: "2026-10-01T00:00:00Z",
        access_token: "private-access-token",
        integration_key: "private-integration-key",
      },
      state: {
        ...readyCredential.state,
        access_request: {
          ...readyCredential.state.access_request,
          resolved: [{ entryId: "entry-1", reference }],
        },
      },
      available_operations: [
        ...readyCredential.available_operations,
        { type: "1pw_update_access_token", description: "Replace the token." },
      ],
    };
    const fixture = await connectVaultTest([Response.json(storedToken)]);
    try {
      const read = await fixture.call("manage_vault_items", {
        ...target,
        action: "get",
      });
      const body = toolResultJSON(read);
      expect(body.item.spec).toEqual({
        provider: "1password",
        requests,
        access_token_expires_at: "2026-10-01T00:00:00Z",
      });
      expect(body.item.spec).not.toHaveProperty("access_request_id");
      expect(body.item.spec.requests.entries[0]).not.toHaveProperty("id");
      expect(body.guidance.join(" ")).toContain(
        "1pw_update_access_token are not available through mcp",
      );
      expect(body.guidance.join(" ")).toContain(
        "may import an access request already approved",
      );
      expect(body.guidance.join(" ")).toContain("mcp intentionally omits them");
      expect(body.item.state.access_request).not.toHaveProperty("resolved");
      expectNoReferences(read);
      expect(
        body.hints.invocation.map(
          (hint: { arguments: { operation: string } }) =>
            hint.arguments.operation,
        ),
      ).toEqual(["1pw_fill"]);
      const update = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_update_access_token",
        inputs: { access_token: "private-access-token" },
      });
      expect(update.isError).toBe(true);
      for (const result of [read, update]) {
        const text = JSON.stringify(result);
        expect(text).not.toContain("private-access-token");
        expect(text).not.toContain("private-integration-key");
      }
      expect(fixture.requests).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test("lets the owner request again after an approval without a usable login", async () => {
    const statusReason =
      "1Password did not return a uniquely matched login; request access again";
    const reopened = {
      ...pendingCredential,
      state: {
        ...pendingCredential.state,
        status_reason: statusReason,
        access_request: {
          ...pendingCredential.state.access_request,
          state: "resolved",
        },
      },
      action: undefined,
      available_operations: [
        {
          type: "1pw_create_access_request",
          description: "Request access to the login.",
        },
      ],
    };
    const fixture = await connectVaultTest([Response.json(reopened)]);
    try {
      const read = toolResultJSON(
        await fixture.call("manage_vault_items", { ...target, action: "get" }),
      );
      expect(read.item.state.status_reason).toBe(statusReason);
      expect(read.item.action).toBeUndefined();
      expect(
        read.hints.invocation.map(
          (hint: { arguments: { operation: string } }) =>
            hint.arguments.operation,
        ),
      ).toEqual(["1pw_create_access_request"]);
      const guidance = read.guidance.join(" ");
      expect(guidance).toContain(
        "1pw_create_access_request is advertised again, the earlier request finished without a usable login",
      );
      expect(guidance).toContain(
        "with their approval, request access once more",
      );
      expect(fixture.requests).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test("keeps account-backed guidance free of stored-token steps", async () => {
    const fixture = await connectVaultTest([Response.json(readyCredential)]);
    try {
      const read = toolResultJSON(
        await fixture.call("manage_vault_items", { ...target, action: "get" }),
      );
      expect(read.item.spec.account).toBe(account.key);
      expect(read.guidance.join(" ")).not.toContain("customer-supplied");
    } finally {
      await fixture.close();
    }
  });

  test.each(["1pw_create_access_request", "1pw_reconcile_access"])(
    "keeps an uncertain access request blocked: %s",
    async (operation) => {
      const uncertain = {
        ...pendingCredential,
        state: { provider: "1password", status: "pending_authorization" },
        action: undefined,
        available_operations: [],
      };
      const fixture = await connectVaultTest([
        Response.json(uncertain),
        Response.json(uncertain),
      ]);
      try {
        const read = toolResultJSON(
          await fixture.call("manage_vault_items", {
            ...target,
            action: "get",
          }),
        );
        expect(read.guidance.join(" ")).toContain(
          "do not delete or recreate the item on your own to retry",
        );
        expect(read.guidance.join(" ")).toContain(
          "when the end-user asks for a new request",
        );
        expect(read.guidance.join(" ")).toContain(
          "first check that the credential_account named by spec.account is connected",
        );
        const result = await fixture.call("manage_vault_items", {
          ...target,
          action: "invoke",
          operation,
          inputs: {},
        });
        expect(result.isError).toBe(true);
        expect(fixture.requests).toHaveLength(2);
        expect(fixture.requests.every(({ method }) => method === "GET")).toBe(
          true,
        );
      } finally {
        await fixture.close();
      }
    },
  );

  test("passes 1Password operation errors through without retrying", async () => {
    const fixture = await connectVaultTest([
      Response.json({
        ...pendingCredential,
        action: undefined,
        available_operations: [
          { type: "1pw_create_access_request", description: "Request access." },
        ],
      }),
      Response.json(
        {
          code: "conflict",
          message: "1Password access request is already in progress",
        },
        { status: 409 },
      ),
    ]);
    try {
      const result = await fixture.call("manage_vault_items", {
        ...target,
        action: "invoke",
        operation: "1pw_create_access_request",
        inputs: {},
      });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result.content);
      expect(text).toContain("1Password access request is already in progress");
      expect(text).not.toContain("retry");
      expect(fixture.requests).toHaveLength(2);
    } finally {
      await fixture.close();
    }
  });
});
