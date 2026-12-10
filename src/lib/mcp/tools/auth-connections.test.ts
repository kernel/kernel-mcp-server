import { afterEach, describe, expect, test } from "bun:test";
import { APIError } from "@onkernel/sdk";
import { organizationWideAuthInfo } from "@/lib/mcp/auth-context.test-fixtures";
import { connectTestMcp } from "@/lib/mcp/mcp-test-fixtures";
import { registerAuthConnectionTools } from "./auth-connections";
import { toSafeAuthConnection } from "./managed-auth-state";
import {
  assertNoSecrets,
  captureHandler,
  connection,
  kernelClientMock,
  resetKernelClientFactory,
  unusedKernelClient,
} from "./auth-connections.test-fixtures";

describe("manage_auth_connections programmatic surface", () => {
  afterEach(resetKernelClientFactory);

  test("exposes every managed-auth action and current input", () => {
    const { schema } = captureHandler();
    expect(schema?.action.safeParse("list").success).toBe(true);
    expect(schema?.action.safeParse("get").success).toBe(true);
    expect(schema?.action.safeParse("create").success).toBe(true);
    expect(schema?.action.safeParse("update").success).toBe(true);
    expect(schema?.action.safeParse("delete").success).toBe(true);
    expect(schema?.action.safeParse("login").success).toBe(true);
    expect(schema?.action.safeParse("submit").success).toBe(true);
    expect(schema?.action.safeParse("timeline").success).toBe(true);
    expect(schema?.action.safeParse("wait").success).toBe(true);
    expect(schema?.interaction_id).toBeDefined();
    expect(schema?.field_values).toBeDefined();
    expect(schema?.selected_choice_id).toBeDefined();
    expect(schema?.fields).toBeDefined();
    expect(schema?.mfa_option_id).toBeDefined();
    expect(schema?.sso_button_selector).toBeDefined();
    expect(schema?.allowed_domains).toBeDefined();
    expect(schema?.login_url).toBeDefined();
    expect(schema?.health_checks).toBeDefined();
    expect(schema?.hitl).toBeDefined();
    expect(schema?.auto_reauth).toBeDefined();
    expect(schema?.browser_region.safeParse("eu-west").success).toBe(true);
    expect(schema?.browser_region.safeParse("us-west").success).toBe(true);
    expect(schema?.browser_region.safeParse("emea").success).toBe(false);
    expect(schema?.browser_stealth).toBeDefined();
    expect(
      schema?.browser.safeParse({ location: { locale: "sv-SE" } }).success,
    ).toBe(true);
    expect(
      schema?.browser.safeParse({ location: { locale: null } }).success,
    ).toBe(true);
    expect(
      schema?.browser.safeParse({ captcha_solver: { enabled: false } })
        .success,
    ).toBe(true);
    expect(schema?.query).toBeDefined();
    expect(schema?.timeline_type).toBeDefined();
    expect(schema?.record_session).toBeDefined();
    expect(schema?.skill_mode.safeParse("disabled").success).toBe(true);
    expect(schema?.flow_checkpoint).toBeDefined();
    expect(schema?.proxy_id).toBeUndefined();
    expect(schema?.proxy_name).toBeUndefined();
    expect(schema?.proxy_mode.safeParse("direct").success).toBe(true);
    expect(schema?.browser_telemetry.safeParse({ enabled: true }).success).toBe(
      true,
    );
    expect(
      schema?.browser_telemetry.safeParse({
        enabled: true,
        browser: {
          platform: { enabled: true },
          control: {
            cdp: { excluded_methods: ["Input.dispatchMouseEvent"] },
          },
        },
        export: {
          otlp: { destination: { name: "managed-auth-telemetry" } },
        },
        storage: { enabled: false },
      }).success,
    ).toBe(true);
    expect(
      schema?.browser_telemetry.safeParse({
        enabled: false,
        browser: { network: { enabled: true } },
      }).success,
    ).toBe(false);
    expect(schema?.selected_choice_id.safeParse("").success).toBe(false);
    expect(schema?.sign_in_option_id.safeParse("").success).toBe(false);
    expect(schema?.sso_provider).toBeDefined();
  });

  test("explains a conflict creating a managed-auth profile", async () => {
    const { handler } = captureHandler();
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          create: async () => {
            throw APIError.generate(
              400,
              { code: "conflict" },
              undefined,
              new Headers(),
            );
          },
        },
      },
    });
    await expect(
      handler(
        { action: "create", domain: "example.com", profile_name: "work" },
        { authInfo: { token: "test-token" } },
      ),
    ).rejects.toThrow(
      "storage configuration changed during creation; retry the same request",
    );
  });

  test("publishes browser telemetry categories without JSON Schema references", async () => {
    const { client, close } = await connectTestMcp(
      registerAuthConnectionTools,
      unusedKernelClient,
    );

    try {
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "manage_auth_connections",
      );
      const browser = tool?.inputSchema.properties?.browser as
        | { properties?: Record<string, unknown> }
        | undefined;
      expect(tool?.inputSchema.properties?.hitl).toMatchObject({
        description: expect.stringContaining("AWAITING_HUMAN_INTERVENTION"),
      });
      expect(tool?.inputSchema.properties?.selected_choice_id).toMatchObject({
        description: expect.stringContaining("human_intervention"),
      });
      for (const field of [
        "credential_name",
        "credential_provider",
        "credential_path",
        "credential_auto",
      ]) {
        expect(tool?.inputSchema.properties?.[field]).toMatchObject({
          description: expect.stringContaining("create, update"),
        });
      }

      expect(browser?.properties?.challenge_handling).toMatchObject({
        required: ["enabled"],
        properties: { enabled: { type: "boolean" } },
      });
      expect(browser?.properties?.telemetry).toMatchObject({
        properties: {
          browser: {
            properties: {
              network: {
                description: expect.stringContaining(
                  "stays off on browsers linked to a vault with 1password items",
                ),
              },
            },
          },
        },
      });
      expect(JSON.stringify(tool?.inputSchema)).not.toContain('"$ref"');
    } finally {
      await close();
    }
  });

  test("passes the optional project selector through to the client", async () => {
    const { handler, schema } = captureHandler();
    let selectedProject: string | undefined;
    kernelClientMock.factory = (_token, projectID) => {
      selectedProject = projectID;
      return {
        auth: {
          connections: {
            list: async () => ({
              getPaginatedItems: () => [],
              has_more: false,
              next_offset: null,
            }),
          },
        },
      };
    };

    expect(schema?.project).toBeDefined();
    expect(schema?.project_id).toBeDefined();
    await handler(
      { action: "list", project_id: "proj_123" },
      { authInfo: { token: "test-token" } },
    );
    expect(selectedProject).toBe("proj_123");

    await handler(
      { action: "list", project: "billing" },
      { authInfo: { token: "test-token" } },
    );
    expect(selectedProject).toBe("billing");

    await handler({ action: "list" }, { authInfo: organizationWideAuthInfo() });
    expect(selectedProject).toBeUndefined();
  });

  test("forwards browser settings on create and login", async () => {
    const { handler } = captureHandler();
    let createBody: unknown;
    let loginBody: unknown;
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          create: async (body: unknown) => {
            createBody = body;
            return connection();
          },
          login: async (_id: string, body: unknown) => {
            loginBody = body;
            return {
              id: "conn_1",
              flow_type: "LOGIN",
              flow_expires_at: "2099-01-01T00:00:00Z",
              hosted_url: "https://managed-auth.example/login",
            };
          },
        },
      },
    });
    try {
      const extra = { authInfo: { token: "test-token" } };
      await handler(
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
        },
        extra,
      );
      expect(createBody).not.toHaveProperty("record_session");
      expect(createBody).not.toHaveProperty("browser");

      await handler({ action: "login", id: "conn_1" }, extra);
      expect(loginBody).toBeUndefined();

      await handler(
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
          record_session: true,
          hitl: true,
          browser_region: "eu-west",
          browser_telemetry: {
            enabled: true,
            browser: { network: { enabled: true } },
          },
        },
        extra,
      );
      expect(createBody).toMatchObject({
        record_session: true,
        hitl: true,
        browser: {
          region: "eu-west",
          telemetry: {
            enabled: true,
            browser: { network: { enabled: true } },
          },
        },
      });

      await handler(
        {
          action: "login",
          id: "conn_1",
          record_session: false,
          skill_mode: "disabled",
          browser_region: "ap-southeast",
          browser_telemetry: { enabled: false },
        },
        extra,
      );
      expect(loginBody).toEqual({
        record_session: false,
        skill_mode: "disabled",
        browser: {
          region: "ap-southeast",
          telemetry: { enabled: false },
        },
      });
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("forwards the nested browser object on create, update, and login", async () => {
    const { handler } = captureHandler();
    const bodies: unknown[] = [];
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          create: async (body: unknown) => {
            bodies.push(body);
            return connection();
          },
          update: async (_id: string, body: unknown) => {
            bodies.push(body);
            return connection();
          },
          login: async (_id: string, body: unknown) => {
            bodies.push(body);
            return { id: "conn_1" };
          },
        },
      },
    });
    try {
      const extra = { authInfo: { token: "test-token" } };
      const browser = {
        challenge_handling: { enabled: false },
        captcha_solver: { enabled: false },
        proxy: { name: "residential" },
        region: "eu-west",
        stealth: false,
        telemetry: { enabled: true },
      };
      await handler(
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
          browser,
        },
        extra,
      );
      await handler(
        {
          action: "update",
          id: "conn_1",
          browser: {
            challenge_handling: { enabled: false },
            proxy: { mode: "auto" },
          },
        },
        extra,
      );
      await handler(
        {
          action: "login",
          id: "conn_1",
          browser: {
            challenge_handling: { enabled: false },
            proxy: { id: "proxy_1" },
          },
        },
        extra,
      );
      expect(bodies).toEqual([
        { domain: "example.com", profile_name: "work", browser },
        {
          browser: {
            challenge_handling: { enabled: false },
            proxy: { mode: "auto" },
          },
        },
        {
          browser: {
            challenge_handling: { enabled: false },
            proxy: { id: "proxy_1" },
          },
        },
      ]);
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("forwards managed-auth locale on create/update and rejects login overrides", async () => {
    const { handler } = captureHandler();
    const bodies: unknown[] = [];
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          create: async (body: unknown) => {
            bodies.push(body);
            return connection();
          },
          update: async (_id: string, body: unknown) => {
            bodies.push(body);
            return connection();
          },
          login: async () => ({ id: "conn_1" }),
        },
      },
    });
    try {
      const extra = { authInfo: { token: "test-token" } };
      await handler(
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
          browser: { location: { locale: "sv-SE" } },
        },
        extra,
      );
      await handler(
        {
          action: "update",
          id: "conn_1",
          browser: { location: { locale: null } },
        },
        extra,
      );
      expect(bodies).toEqual([
        {
          domain: "example.com",
          profile_name: "work",
          browser: { location: { locale: "sv-SE" } },
        },
        { browser: { location: { locale: null } } },
      ]);

      const login = await handler(
        {
          action: "login",
          id: "conn_1",
          browser: { location: { locale: "fr-FR" } },
        },
        extra,
      );
      expect(login.isError).toBe(true);
      expect(login.content[0].text).toContain(
        "browser.location is not supported for login",
      );

      const createNull = await handler(
        {
          action: "create",
          domain: "example.com",
          profile_name: "other",
          browser: { location: { locale: null } },
        },
        extra,
      );
      expect(createNull.isError).toBe(true);
      expect(createNull.content[0].text).toContain("update-only");
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("rejects a nested browser object mixed with deprecated or conflicting fields", async () => {
    const { handler } = captureHandler();
    const extra = { authInfo: { token: "test-token" } };
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        {
          action: "login",
          id: "conn_1",
          browser: { region: "eu-west" },
          proxy_mode: "direct",
        },
        "browser cannot be combined with proxy_mode",
      ],
      [
        {
          action: "update",
          id: "conn_1",
          browser: { proxy: { id: "proxy_1", mode: "direct" } },
        },
        "browser.proxy requires exactly one of id, name, or mode",
      ],
      [
        {
          action: "login",
          id: "conn_1",
          browser: {
            stealth: true,
            captcha_solver: { enabled: false },
          },
        },
        "browser.stealth=true cannot be combined",
      ],
      [
        {
          action: "login",
          id: "conn_1",
          browser: {
            challenge_handling: { enabled: false },
            captcha_solver: { enabled: true },
          },
        },
        "browser.captcha_solver cannot be combined with a different browser.challenge_handling value",
      ],
    ];
    for (const [params, message] of cases) {
      const result = await handler(params, extra);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(message);
    }
  });

  test("forwards current connection settings on update", async () => {
    const { handler } = captureHandler();
    let updateBody: unknown;
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          update: async (_id: string, body: unknown) => {
            updateBody = body;
            return connection();
          },
        },
      },
    });
    try {
      await handler(
        {
          action: "update",
          id: "conn_1",
          allowed_domains: [],
          credential_provider: "team-1password",
          credential_path: "Vault/Login",
          login_url: "",
          health_check_interval: 1200,
          health_checks: false,
          hitl: false,
          auto_reauth: false,
          save_credentials: false,
          record_session: true,
          browser_region: "eu-west",
          browser_stealth: false,
          proxy_mode: "direct",
          browser_telemetry: {
            enabled: true,
            browser: { platform: { enabled: true } },
            export: {
              otlp: { destination: { name: "managed-auth-telemetry" } },
            },
          },
        },
        { authInfo: { token: "test-token" } },
      );
      expect(updateBody).toEqual({
        allowed_domains: [],
        credential: {
          provider: "team-1password",
          path: "Vault/Login",
        },
        login_url: "",
        health_check_interval: 1200,
        health_checks: false,
        hitl: false,
        auto_reauth: false,
        save_credentials: false,
        record_session: true,
        browser: {
          region: "eu-west",
          stealth: false,
          proxy: { mode: "direct" },
          telemetry: {
            enabled: true,
            browser: { platform: { enabled: true } },
            export: {
              otlp: { destination: { name: "managed-auth-telemetry" } },
            },
          },
        },
      });
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("submits canonical fields and choices with interaction identity", async () => {
    const { handler } = captureHandler();
    const submitBodies: unknown[] = [];
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          submit: async (_id: string, body: unknown) => {
            submitBodies.push(body);
            return { accepted: true };
          },
        },
      },
    });
    try {
      const extra = { authInfo: { token: "test-token" } };
      await handler(
        {
          action: "submit",
          id: "conn_1",
          interaction_id: "mai_1",
          field_values: { field_email: "user@example.com" },
        },
        extra,
      );
      await handler(
        {
          action: "submit",
          id: "conn_1",
          interaction_id: "mai_2",
          selected_choice_id: "work-account",
        },
        extra,
      );
      await handler(
        {
          action: "submit",
          id: "conn_1",
          interaction_id: "mai_3",
          field_values: { field_email: "user@example.com" },
          selected_choice_id: "work-account",
        },
        extra,
      );
      expect(submitBodies).toEqual([
        {
          interaction_id: "mai_1",
          field_values: { field_email: "user@example.com" },
        },
        {
          interaction_id: "mai_2",
          selected_choice_id: "work-account",
        },
        {
          interaction_id: "mai_3",
          field_values: { field_email: "user@example.com" },
          selected_choice_id: "work-account",
        },
      ]);

      const missingInteraction = await handler(
        {
          action: "submit",
          id: "conn_1",
          selected_choice_id: "work-account",
        },
        extra,
      );
      expect(missingInteraction.isError).toBe(true);
      expect(missingInteraction.content[0].text).toContain(
        "interaction_id is required",
      );
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test.each([
    [
      { interaction_id: "mai_1", fields: { email: "user@example.com" } },
      "interaction_id requires field_values or selected_choice_id",
    ],
    [
      {
        interaction_id: "mai_1",
        field_values: { field_email: "user@example.com" },
        fields: { email: "user@example.com" },
      },
      "field_values and selected_choice_id cannot be combined with legacy input fields",
    ],
    [
      {
        interaction_id: "mai_1",
        selected_choice_id: "work-account",
        sso_button_selector: "xpath=//button",
      },
      "field_values and selected_choice_id cannot be combined with legacy input fields",
    ],
    [
      {
        interaction_id: "mai_1",
        selected_choice_id: "work-account",
        sso_provider: "google",
      },
      "field_values and selected_choice_id cannot be combined with legacy input fields",
    ],
    [
      {
        interaction_id: "mai_1",
        selected_choice_id: "work-account",
        mfa_option_id: "sms",
      },
      "field_values and selected_choice_id cannot be combined with legacy input fields",
    ],
    [
      {
        interaction_id: "mai_1",
        selected_choice_id: "work-account",
        sign_in_option_id: "personal-account",
      },
      "field_values and selected_choice_id cannot be combined with legacy input fields",
    ],
    [
      { sso_button_selector: "xpath=//button", sso_provider: "google" },
      "sso_button_selector cannot be combined with other input types",
    ],
    [
      { sso_button_selector: "xpath=//button", mfa_option_id: "sms" },
      "sso_button_selector cannot be combined with other input types",
    ],
    [
      { sso_provider: "google", mfa_option_id: "sms" },
      "sso_provider cannot be combined with mfa_option_id or sign_in_option_id",
    ],
    [
      { sign_in_option_id: "work-account", fields: { email: "value" } },
      "sign_in_option_id cannot be combined with fields or mfa_option_id",
    ],
    [
      { sign_in_option_id: "work-account", mfa_option_id: "sms" },
      "sign_in_option_id cannot be combined with fields or mfa_option_id",
    ],
  ])(
    "rejects incompatible submit shapes",
    async (submitParams, expectedError) => {
      const { handler } = captureHandler();
      const result = await handler(
        { action: "submit", id: "conn_1", ...submitParams },
        { authInfo: { token: "test-token" } },
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(expectedError);
    },
  );

  test("legacy actions keep their established raw response shapes", async () => {
    const { handler } = captureHandler();
    const calls = { create: 0, login: 0, submit: 0, delete: 0, retrieve: 0 };
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          create: async () => {
            calls.create++;
            return connection();
          },
          retrieve: async () => {
            calls.retrieve++;
            return connection({
              status: "AUTHENTICATED",
              hitl: true,
              flow_status: "IN_PROGRESS",
              flow_step: "AWAITING_HUMAN_INTERVENTION",
              choices: [
                {
                  id: "captcha-complete",
                  label: "I completed the challenge",
                  type: "human_intervention",
                },
              ],
            });
          },
          login: async () => {
            calls.login++;
            return {
              id: "conn_1",
              flow_type: "LOGIN",
              flow_expires_at: "2099-01-01T00:00:00Z",
              hosted_url: "https://managed-auth.example/login",
              live_view_url: "https://live.example/view",
            };
          },
          submit: async () => {
            calls.submit++;
            return { accepted: true };
          },
          delete: async () => {
            calls.delete++;
          },
        },
      },
    });
    try {
      const extra = { authInfo: { token: "test-token" } };

      // create returns the raw connection JSON (established main behavior).
      const created = await handler(
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
          credential_name: "stored-login",
        },
        extra,
      );
      expect(created.structuredContent).toBeUndefined();
      expect(JSON.parse(created.content[0].text).id).toBe("conn_1");

      // get returns the full raw connection, including programmatic
      // interaction metadata (discovered_fields, mfa_options, ...).
      const got = await handler({ action: "get", id: "conn_1" }, extra);
      const gotJson = JSON.parse(got.content[0].text);
      expect(gotJson.status).toBe("AUTHENTICATED");
      expect(gotJson.hitl).toBe(true);
      expect(gotJson.flow_step).toBe("AWAITING_HUMAN_INTERVENTION");
      expect(gotJson.interaction_id).toBe("mai_secret");
      expect(gotJson.fields).toHaveLength(1);
      expect(gotJson.choices).toEqual([
        {
          id: "captcha-complete",
          label: "I completed the challenge",
          type: "human_intervention",
        },
      ]);
      expect(gotJson.discovered_fields).toHaveLength(1);

      // login returns the raw hosted flow response.
      const login = await handler({ action: "login", id: "conn_1" }, extra);
      const loginJson = JSON.parse(login.content[0].text);
      expect(loginJson.hosted_url).toBe("https://managed-auth.example/login");
      expect(loginJson.live_view_url).toBe("https://live.example/view");

      // submit returns the raw acceptance response.
      const submitted = await handler(
        { action: "submit", id: "conn_1", fields: { mfa_code: "123456" } },
        extra,
      );
      expect(JSON.parse(submitted.content[0].text)).toEqual({
        accepted: true,
      });

      // delete returns the established plain-text confirmation.
      const deleted = await handler({ action: "delete", id: "conn_1" }, extra);
      expect(deleted.content[0].text).toBe(
        "auth connection deleted successfully",
      );

      expect(calls).toEqual({
        create: 1,
        login: 1,
        submit: 1,
        delete: 1,
        retrieve: 1,
      });
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("list returns the established paginated shape", async () => {
    const { handler } = captureHandler();
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          list: async (params: Record<string, unknown>) => {
            expect(params.domain).toBe("example.com");
            expect(params.query).toBe("work");
            return {
              getPaginatedItems: () => [connection()],
              has_more: false,
              next_offset: null,
            };
          },
        },
      },
    });
    try {
      const result = await handler(
        {
          action: "list",
          domain_filter: "example.com",
          query: "work",
        },
        { authInfo: { token: "test-token" } },
      );
      const json = JSON.parse(result.content[0].text);
      expect(json.items).toHaveLength(1);
      expect(json.items[0].id).toBe("conn_1");
      expect(json.has_more).toBe(false);
      expect(json.next_offset).toBeNull();
      // No discovery steering is injected into the programmatic list shape.
      expect(json.selection).toBeUndefined();
      expect(json.next_action).toBeUndefined();
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("get preserves diagnostics and distinguishes health verdict from status", async () => {
    const { handler } = captureHandler();
    const latest = connection({
      flow_status: "EXPIRED",
      phase: "log_in",
      error_code: "session_expired",
      error_detail: "The sign-in prompt expired.",
      page_url: "https://example.com/login",
      last_health_check: {
        id: "check_1",
        at: "2026-08-31T00:00:00Z",
        status: "AUTHENTICATED",
        result: "INCONCLUSIVE",
        evidence: "none",
      },
    });
    kernelClientMock.factory = () => ({
      auth: { connections: { retrieve: async () => latest } },
    });
    try {
      const result = await handler(
        { action: "get", id: latest.id },
        { authInfo: { token: "test-token" } },
      );
      const { note, ...body } = JSON.parse(result.content[0].text);
      expect(body).toEqual(latest);
      expect(note).toContain(
        "INCONCLUSIVE and transient FAILED checks retain the prior status",
      );
      expect(note).toContain("failed or expired attempts");
      const safe = toSafeAuthConnection(latest);
      expect(safe).not.toHaveProperty("error_detail");
      expect(safe).not.toHaveProperty("page_url");
      expect(safe).not.toHaveProperty("last_health_check");
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("timeline returns health check results with paginated event history", async () => {
    const { handler } = captureHandler();
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          timeline: async (id: string, params: Record<string, unknown>) => {
            expect(id).toBe("conn_1");
            expect(params).toEqual({
              type: "health_check",
              limit: 10,
              offset: 20,
            });
            return {
              getPaginatedItems: () => [
                {
                  id: "check_1",
                  type: "health_check",
                  status: "AUTHENTICATED",
                  timestamp: "2026-08-31T00:00:00Z",
                  result: "INCONCLUSIVE",
                  evidence: "none",
                  page_url: "https://example.com/account",
                },
              ],
              has_more: false,
              next_offset: null,
            };
          },
        },
      },
    });
    try {
      const result = await handler(
        {
          action: "timeline",
          id: "conn_1",
          timeline_type: "health_check",
          limit: 10,
          offset: 20,
        },
        { authInfo: { token: "test-token" } },
      );
      const json = JSON.parse(result.content[0].text);
      expect(json).toMatchObject({
        has_more: false,
        next_offset: null,
        note: expect.stringContaining("use result for the verdict"),
        items: [
          {
            id: "check_1",
            status: "AUTHENTICATED",
            result: "INCONCLUSIVE",
            evidence: "none",
            page_url: "https://example.com/account",
          },
        ],
      });
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("legacy validation errors are preserved", async () => {
    const { handler } = captureHandler();
    const extra = { authInfo: { token: "test-token" } };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ action: "create", domain: "example.com" }, "domain and profile_name"],
      [
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
          credential_name: "x",
          credential_auto: true,
        },
        "credential_name cannot be combined",
      ],
      [
        {
          action: "create",
          domain: "example.com",
          profile_name: "work",
          credential_path: "Vault/Item",
        },
        "require credential_provider",
      ],
      [{ action: "get" }, "id is required for get"],
      [{ action: "update" }, "id is required for update"],
      [{ action: "update", id: "conn_1" }, "at least one connection setting"],
      [{ action: "delete" }, "id is required for delete"],
      [{ action: "login" }, "id is required for login"],
      [{ action: "timeline" }, "id is required for timeline"],
      [{ action: "submit", id: "conn_1" }, "submit requires at least one of"],
    ];
    for (const [params, message] of cases) {
      const result = await handler(params, extra);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(message);
    }
  });

  test("legacy action errors throw classified tool errors", async () => {
    const { handler } = captureHandler();
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          retrieve: async () => {
            throw new Error("upstream boom");
          },
        },
      },
    });
    try {
      await expect(
        handler(
          { action: "get", id: "conn_1" },
          { authInfo: { token: "test-token" } },
        ),
      ).rejects.toThrow(
        "error in manage_auth_connections (get): upstream boom",
      );
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("wait requires an id or an exact domain and profile", async () => {
    const { handler } = captureHandler();
    const result = await handler(
      { action: "wait", domain_filter: "example.com" },
      { authInfo: { token: "test-token" } },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      "wait requires id, or both domain_filter and profile_name",
    );
  });

  test("wait long-polls and returns a sanitized state plus connection", async () => {
    const { handler } = captureHandler();
    const states = [
      connection({ flow_status: "IN_PROGRESS" }),
      connection({ status: "AUTHENTICATED", flow_status: "SUCCESS" }),
    ];
    let calls = 0;
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          retrieve: async () => states[Math.min(calls++, states.length - 1)],
        },
      },
    });
    try {
      const result = await handler(
        { action: "wait", id: "conn_1", wait_seconds: 2 },
        { authInfo: { token: "test-token" } },
      );
      expect(result.structuredContent.state).toBe("authenticated");
      expect(result.structuredContent.connection.id).toBe("conn_1");
      expect(result.structuredContent.instruction).toContain("verified");
      expect(calls).toBe(2);
      assertNoSecrets(result.structuredContent);
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("wait returns human-intervention guidance without polling", async () => {
    const { handler } = captureHandler();
    let calls = 0;
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          retrieve: async () => {
            calls++;
            return connection({
              hitl: true,
              flow_status: "IN_PROGRESS",
              flow_step: "AWAITING_HUMAN_INTERVENTION",
            });
          },
        },
      },
    });
    try {
      const result = await handler(
        { action: "wait", id: "conn_1", wait_seconds: 30 },
        { authInfo: { token: "test-token" } },
      );
      expect(result.structuredContent.state).toBe("pending");
      expect(result.structuredContent.connection.flow_step).toBe(
        "AWAITING_HUMAN_INTERVENTION",
      );
      expect(result.structuredContent.instruction).toContain("action=get");
      expect(result.structuredContent.instruction).toContain(
        "human_intervention",
      );
      expect(calls).toBe(1);
      assertNoSecrets(result.structuredContent);
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("flow checkpoint waits require the checkpoint's connection id", async () => {
    const { handler } = captureHandler();
    const result = await handler(
      {
        action: "wait",
        domain_filter: "example.com",
        profile_name: "work",
        flow_checkpoint: "checkpoint",
      },
      { authInfo: { token: "test-token" } },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      "flow_checkpoint wait requires its connection id",
    );
  });

  test("ambiguous wait selectors fail with a safe message", async () => {
    const { handler } = captureHandler();
    kernelClientMock.factory = () => ({
      auth: {
        connections: {
          list: async () => ({
            getPaginatedItems: () => [
              connection(),
              connection({ id: "conn_2" }),
            ],
            hasNextPage: () => false,
          }),
        },
      },
    });
    try {
      const result = await handler(
        {
          action: "wait",
          domain_filter: "example.com",
          profile_name: "work",
          wait_seconds: 1,
        },
        { authInfo: { token: "test-token" } },
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        "multiple managed-auth connections matched",
      );
      expect(result.content[0].text).not.toContain("secret");
    } finally {
      kernelClientMock.factory = () => unusedKernelClient;
    }
  });

  test("allowlists fields and replaces raw errors", () => {
    const safe = toSafeAuthConnection(
      connection({
        flow_status: "FAILED",
        error_code: "login_failed",
        error_message: "raw site/API failure with secret",
      }),
    );
    expect(safe.error_code).toBe("login_failed");
    expect(safe.error_message).toBe(
      "managed authentication failed. retry the secure login flow.",
    );
    assertNoSecrets(safe);
  });
});
