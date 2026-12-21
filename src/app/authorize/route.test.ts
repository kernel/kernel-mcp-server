import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import type { AuthorizeDependencies } from "./route";
import { OAuthProjectsError } from "@/lib/oauth-projects";

process.env.KERNEL_CLI_PROD_CLIENT_ID ??= "cli_prod";
process.env.KERNEL_CLI_STAGING_CLIENT_ID ??= "cli_staging";
process.env.KERNEL_CLI_DEV_CLIENT_ID ??= "cli_dev";
process.env.OAUTH_LEGACY_NON_PKCE_CLIENT_IDS = "legacy_client";
process.env.NEXT_PUBLIC_CLERK_DOMAIN ??= "clerk.example.test";

const { authorizeRequest, authorizeSelectionRequest } = await import("./route");

function request(query: string) {
  return new NextRequest(`https://auth.example.test/authorize?${query}`);
}

function selection(
  query: string,
  choice: { org_id?: string; access_scope?: string; project_id?: string },
  headers: Record<string, string> = {},
) {
  return new NextRequest("https://auth.example.test/select-org/authorize", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ query, ...choice }),
  });
}

function dependencies({
  userId = "user_1",
  orgId = "org_1",
  projectError,
}: {
  userId?: string | null;
  orgId?: string | null;
  projectError?: Error;
} = {}) {
  const requestContexts: Parameters<
    AuthorizeDependencies["setRequestContext"]
  >[0][] = [];
  const clientContexts: Parameters<
    AuthorizeDependencies["setClientContext"]
  >[0][] = [];
  const projects: Parameters<AuthorizeDependencies["requireProject"]>[0][] = [];
  return {
    requestContexts,
    clientContexts,
    projects,
    value: {
      getAuth: async () => ({
        userId,
        orgId,
        getToken: async () => "session-token",
      }),
      setRequestContext: async (value) => {
        requestContexts.push(value);
      },
      setClientContext: async (value) => {
        clientContexts.push(value);
      },
      requireProject: async (value) => {
        projects.push(value);
        if (projectError) throw projectError;
        return { id: value.projectId, name: "project", status: "active" };
      },
    } satisfies AuthorizeDependencies,
  };
}

describe("GET /authorize", () => {
  test("redirects to selection and preserves OAuth parameters", () => {
    const response = authorizeRequest(
      request(
        "client_id=client_1&state=opaque&resource=https%3A%2F%2Fmcp.example.test%2Fmcp&code_challenge=challenge&code_challenge_method=S256",
      ),
    );

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/select-org");
    expect(location.searchParams.get("state")).toBe("opaque");
    expect(location.searchParams.get("resource")).toBe(
      "https://mcp.example.test/mcp",
    );
  });

  test("sends a link that names the organization and project to selection", () => {
    const response = authorizeRequest(
      request(
        "client_id=client_1&org_id=org_1&access_scope=project&project_id=proj_1&state=opaque&code_challenge=challenge&code_challenge_method=S256",
      ),
    );

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.host).toBe("auth.example.test");
    expect(location.pathname).toBe("/select-org");
    expect(location.searchParams.get("org_id")).toBeNull();
    expect(location.searchParams.get("access_scope")).toBeNull();
    expect(location.searchParams.get("project_id")).toBeNull();
    expect(location.searchParams.get("client_id")).toBe("client_1");
    expect(location.searchParams.get("state")).toBe("opaque");
  });

  test("requires a client", async () => {
    const response = authorizeRequest(request("state=opaque"));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
  });
});

describe("POST /select-org/authorize", () => {
  const pkce = "code_challenge=challenge&code_challenge_method=S256";

  async function redirectUrl(response: Response): Promise<URL> {
    expect(response.status).toBe(200);
    const body = (await response.json()) as { redirect_url: string };
    return new URL(body.redirect_url);
  }

  test("stores PKCE-bound organization scope and strips internal parameters", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection(
        `client_id=client_1&org_id=org_9&access_scope=project&project_id=proj_9&state=opaque&${pkce}`,
        { org_id: "org_1", access_scope: "organization" },
      ),
      deps.value,
    );

    const location = await redirectUrl(response);
    expect(deps.requestContexts).toHaveLength(1);
    expect(deps.requestContexts[0]).toMatchObject({
      clientId: "client_1",
      codeChallenge: "challenge",
      authorizationContext: {
        version: 1,
        clerk_user_id: "user_1",
        clerk_org_id: "org_1",
        access_scope: "organization",
      },
    });
    expect(location.host).toBe("clerk.example.test");
    expect(location.searchParams.get("org_id")).toBeNull();
    expect(location.searchParams.get("access_scope")).toBeNull();
    expect(location.searchParams.get("project_id")).toBeNull();
    expect(location.searchParams.get("state")).toBe("opaque");
  });

  test("validates and stores project scope", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection(`client_id=client_1&${pkce}`, {
        org_id: "org_1",
        access_scope: "project",
        project_id: "proj_1",
      }),
      deps.value,
    );

    expect(response.status).toBe(200);
    expect(deps.projects).toEqual([
      { clerkSessionToken: "session-token", projectId: "proj_1" },
    ]);
    expect(deps.requestContexts[0].authorizationContext).toMatchObject({
      access_scope: "project",
      project_id: "proj_1",
    });
  });

  test("reports project API failures as temporarily unavailable", async () => {
    const deps = dependencies({
      projectError: new OAuthProjectsError("upstream unavailable", 502),
    });
    const response = await authorizeSelectionRequest(
      selection(`client_id=client_1&${pkce}`, {
        org_id: "org_1",
        access_scope: "project",
        project_id: "proj_1",
      }),
      deps.value,
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "server_error" });
  });

  test("rejects project scope without S256 PKCE", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection("client_id=client_1", {
        org_id: "org_1",
        access_scope: "project",
        project_id: "proj_1",
      }),
      deps.value,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
    expect(deps.requestContexts).toHaveLength(0);
  });

  test("rejects incomplete or unsupported PKCE parameters", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection(
        "client_id=client_1&code_challenge=challenge&code_challenge_method=plain",
        { org_id: "org_1", access_scope: "organization" },
      ),
      deps.value,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
    expect(deps.clientContexts).toHaveLength(0);
    expect(deps.requestContexts).toHaveLength(0);
  });

  test("requires PKCE outside the legacy client allowlist", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection("client_id=client_1", {
        org_id: "org_1",
        access_scope: "organization",
      }),
      deps.value,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
    expect(deps.clientContexts).toHaveLength(0);
  });

  test("stores organization scope for an allowlisted legacy client", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection("client_id=legacy_client", {
        org_id: "org_1",
        access_scope: "organization",
      }),
      deps.value,
    );

    expect(response.status).toBe(200);
    expect(deps.clientContexts).toEqual([
      expect.objectContaining({
        clientId: "legacy_client",
        authorizationContext: expect.objectContaining({
          clerk_user_id: "user_1",
          clerk_org_id: "org_1",
          access_scope: "organization",
        }),
      }),
    ]);
  });

  test("rejects an organization that is not active for the user", async () => {
    const deps = dependencies({ orgId: "org_2" });
    const response = await authorizeSelectionRequest(
      selection(`client_id=client_1&${pkce}`, {
        org_id: "org_1",
        access_scope: "organization",
      }),
      deps.value,
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "access_denied" });
  });

  test("rejects a signed-out caller", async () => {
    const deps = dependencies({ userId: null, orgId: null });
    const response = await authorizeSelectionRequest(
      selection(`client_id=client_1&${pkce}`, {
        org_id: "org_1",
        access_scope: "organization",
      }),
      deps.value,
    );

    expect(response.status).toBe(403);
    expect(deps.requestContexts).toHaveLength(0);
  });

  test("ignores an organization named only in the query", async () => {
    const deps = dependencies();
    const response = await authorizeSelectionRequest(
      selection(`client_id=client_1&org_id=org_1&${pkce}`, {}),
      deps.value,
    );

    expect(response.status).toBe(400);
    expect(deps.requestContexts).toHaveLength(0);
  });

  test("rejects requests another site could send", async () => {
    const choice = { org_id: "org_1", access_scope: "organization" };
    const query = `client_id=client_1&${pkce}`;
    const crossSite = dependencies();
    const form = dependencies();

    const crossSiteResponse = await authorizeSelectionRequest(
      selection(query, choice, { "sec-fetch-site": "cross-site" }),
      crossSite.value,
    );
    const formResponse = await authorizeSelectionRequest(
      selection(query, choice, { "content-type": "text/plain" }),
      form.value,
    );

    expect(crossSiteResponse.status).toBe(400);
    expect(formResponse.status).toBe(400);
    expect(crossSite.requestContexts).toHaveLength(0);
    expect(form.requestContexts).toHaveLength(0);
  });

  test("keeps shared-client state compatible and includes scope", async () => {
    const deps = dependencies();
    const originalState = Buffer.from(
      JSON.stringify({ csrf: "csrf_1" }),
    ).toString("base64");
    const response = await authorizeSelectionRequest(
      selection(
        `client_id=cli_prod&state=${encodeURIComponent(originalState)}&${pkce}`,
        { org_id: "org_1", access_scope: "project", project_id: "proj_1" },
      ),
      deps.value,
    );

    const location = await redirectUrl(response);
    const state = JSON.parse(
      Buffer.from(location.searchParams.get("state")!, "base64").toString(),
    );
    expect(state).toEqual({
      csrf: "csrf_1",
      org_id: "org_1",
      access_scope: "project",
      project_id: "proj_1",
    });
  });
});
