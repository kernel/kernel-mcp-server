import { describe, expect, test } from "bun:test";
import { APIError } from "@onkernel/sdk";
import { beginAuthLogin } from "./managed-auth-state";
import type { ManagedAuth } from "@onkernel/sdk/resources/auth/connections";
import {
  assertNoSecrets,
  connection,
  fakeClient,
  timelineEvent,
} from "./auth-connections.test-fixtures";

describe("managed-auth start/resume state machine", () => {
  test("does not restart a live unexpired flow", async () => {
    const initial = connection({
      flow_status: "IN_PROGRESS",
      flow_expires_at: "2099-01-01T00:00:00Z",
    });
    const { client, calls } = fakeClient({
      initial,
      timeline: [timelineEvent({ id: "flow_live", type: "reauth" })],
    });
    const result = await beginAuthLogin(client, {
      mode: "reauth",
      connection_id: initial.id,
    });
    expect(result.state).toBe("observing");
    expect(calls.login).toBe(0);
    expect(result.handoff_code).toBeUndefined();
    expect(result.hosted_url).toBeUndefined();
    expect(result.flow_checkpoint).toBeDefined();
    assertNoSecrets(result.connection);
  });

  test("recovers duplicate create and returns authenticated without login", async () => {
    const initial = connection({ status: "AUTHENTICATED" });
    const { client, calls } = fakeClient({
      initial,
      createError: {
        status: 409,
        error: { existing_id: initial.id },
      },
    });
    const result = await beginAuthLogin(client, {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
    });
    expect(result.state).toBe("already_authenticated");
    expect(calls.retrieve).toBe(1);
    expect(calls.login).toBe(0);
  });

  test.each([
    ["profile_storage_unavailable", "that storage is paused"],
    ["conflict", "retry the same request"],
  ])(
    "secure App explains create-time storage error %s without starting login",
    async (code, advice) => {
      const { client, calls } = fakeClient({
        initial: connection(),
        createError: APIError.generate(400, { code }, undefined, new Headers()),
      });
      await expect(
        beginAuthLogin(client, {
          mode: "new_login",
          domain: "example.com",
          profile_name: "work",
        }),
      ).rejects.toThrow(advice);
      expect(calls.retrieve).toBe(0);
      expect(calls.login).toBe(0);
    },
  );

  test("secure App points a blocked organization to vault credentials", async () => {
    const { client, calls } = fakeClient({
      initial: connection(),
      createError: APIError.generate(
        403,
        { code: "managed_auth_create_not_enabled" },
        undefined,
        new Headers(),
      ),
    });
    await expect(
      beginAuthLogin(client, {
        mode: "new_login",
        domain: "example.com",
        profile_name: "work",
      }),
    ).rejects.toThrow("sign in with a credential from your vault");
    expect(calls.retrieve).toBe(0);
    expect(calls.login).toBe(0);
  });

  test("secure App login defaults replay and operational telemetry on", async () => {
    const initial = connection();
    const { client, calls } = fakeClient({ initial });
    await beginAuthLogin(client, {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
    });
    expect(calls.createParams).toMatchObject({
      record_session: true,
      browser: { telemetry: { enabled: true } },
    });
    expect(calls.loginParams).toEqual({
      record_session: true,
      browser: { telemetry: { enabled: true } },
    });
  });

  test("secure App login forwards the selected region", async () => {
    const initial = connection({
      browser: { region: "eu-west" } as NonNullable<ManagedAuth["browser"]> & {
        region: "eu-west";
      },
    });
    const { client, calls } = fakeClient({ initial });
    const result = await beginAuthLogin(client, {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
      region: "eu-west",
    });
    expect(calls.createParams).toMatchObject({
      browser: { region: "eu-west" },
    });
    expect(calls.loginParams).toMatchObject({
      browser: { region: "eu-west" },
    });
    expect(result.connection.region).toBe("eu-west");
  });

  test("secure App login preserves explicit recording opt-outs", async () => {
    const initial = connection();
    const { client, calls } = fakeClient({ initial });
    await beginAuthLogin(client, {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
      record_session: false,
      browser_telemetry: { enabled: false },
    });
    expect(calls.createParams).toMatchObject({
      record_session: false,
      browser: { telemetry: { enabled: false } },
    });
    expect(calls.loginParams).toEqual({
      record_session: false,
      browser: { telemetry: { enabled: false } },
    });
  });

  test("secure App login forwards the selected proxy and challenge handling", async () => {
    const initial = connection();
    const { client, calls } = fakeClient({ initial });
    const browser = {
      proxy: { mode: "auto" as const },
      challenge_handling: { enabled: false },
      stealth: false,
    };
    await beginAuthLogin(client, {
      mode: "new_login",
      domain: "example.com",
      profile_name: "work",
      ...browser,
    });
    expect(calls.createParams).toMatchObject({ browser });
    expect(calls.loginParams).toMatchObject({ browser });
  });

  test("explicit reauth starts login even when authenticated", async () => {
    const initial = connection({ status: "AUTHENTICATED" });
    const { client, calls } = fakeClient({ initial });
    const result = await beginAuthLogin(client, {
      mode: "reauth",
      connection_id: initial.id,
    });
    expect(calls.login).toBe(1);
    expect(result.started_new_flow).toBe(true);
    expect(result.state).toBe("embedded_ready");
  });

  test("surfaces pending-session conflicts instead of observing an orphan", async () => {
    const initial = connection({
      flow_status: "IN_PROGRESS",
      flow_expires_at: "2000-01-01T00:00:00Z",
    });
    const { client, calls } = fakeClient({
      initial,
      loginError: {
        status: 409,
        error: { code: "too_many_pending_sessions" },
      },
    });
    await expect(
      beginAuthLogin(client, {
        mode: "reauth",
        connection_id: initial.id,
      }),
    ).rejects.toThrow("too many managed-auth sessions are pending");
    expect(calls.login).toBe(1);
    expect(calls.retrieve).toBe(1);
  });
});
