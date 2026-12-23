/// <reference types="bun-types" />
import { APIError } from "@onkernel/sdk";
import { describe, expect, test } from "bun:test";

import {
  authChallenge,
  mcpScopeChallenges,
  scopeChallengeOf,
} from "@/lib/scope-challenge";

const API_CHALLENGE =
  'Bearer error="insufficient_scope", scope="browsers:use profiles:create", resource_metadata="https://api.onkernel.com/.well-known/oauth-protected-resource", error_description="Sign in again and grant profiles:create"';
const RESOURCE_METADATA =
  "https://mcp.onkernel.com/.well-known/oauth-protected-resource/mcp";

function apiError(status: number, header?: string, body?: object) {
  return APIError.generate(
    status,
    body,
    undefined,
    new Headers(header === undefined ? {} : { "WWW-Authenticate": header }),
  );
}

describe("scopeChallengeOf", () => {
  test("reads the API's challenge and the missing scopes", () => {
    expect(
      scopeChallengeOf(
        apiError(403, API_CHALLENGE, {
          code: "insufficient_scope",
          missing_scopes: ["profiles:create", 7],
        }),
      ),
    ).toEqual({
      scope: "browsers:use profiles:create",
      description: "Sign in again and grant profiles:create",
      missing: ["profiles:create"],
    });
    expect(
      scopeChallengeOf(
        apiError(
          403,
          'bearer scope=profiles:create, error="insufficient_scope"',
        ),
      ),
    ).toEqual({
      scope: "profiles:create",
      description: undefined,
      missing: undefined,
    });
  });

  test("ignores anything else", () => {
    for (const header of [
      'Bearer error="invalid_token"',
      'Bearer resource_metadata="https://api.onkernel.com/.well-known/oauth-protected-resource"',
      'Basic realm="oauth"',
      "",
      undefined,
    ]) {
      expect(scopeChallengeOf(apiError(403, header))).toBeNull();
    }
    expect(scopeChallengeOf(apiError(401, API_CHALLENGE))).toBeNull();
    expect(scopeChallengeOf(new Error("boom"))).toBeNull();
    expect(scopeChallengeOf(undefined)).toBeNull();
  });
});

describe("challenges this server sends", () => {
  test("share one format for 401 and 403", () => {
    expect(
      authChallenge({
        scheme: "Bearer",
        error: "invalid_token",
        description: "Missing or invalid access token",
        resourceMetadataUrl: RESOURCE_METADATA,
      }),
    ).toBe(
      `Bearer realm="OAuth", error="invalid_token", resource_metadata="${RESOURCE_METADATA}", error_description="Missing or invalid access token"`,
    );
    expect(
      mcpScopeChallenges(
        {
          scope: "browsers:use profiles:create",
          description: "Sign in again and grant profiles:create",
        },
        RESOURCE_METADATA,
        false,
      ),
    ).toEqual([
      `Bearer realm="OAuth", error="insufficient_scope", scope="browsers:use profiles:create", resource_metadata="${RESOURCE_METADATA}", error_description="Sign in again and grant profiles:create"`,
    ]);
  });

  test("keep quoted values well formed", () => {
    expect(
      authChallenge({
        scheme: "Bearer",
        error: "invalid_token",
        description: 'a "quoted" \\ value',
        resourceMetadataUrl: RESOURCE_METADATA,
      }),
    ).toContain('error_description="a quoted  value"');
  });
});
