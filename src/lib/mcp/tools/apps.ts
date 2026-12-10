import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import {
  registerJsonResourceCollection,
  registerJsonResourceTemplate,
} from "@/lib/mcp/resource-templates";
import {
  errorResponse,
  jsonResponse,
  paginatedJsonResponse,
  rejectUnusedFields,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { apiKeyPolicySchema, paginationParams } from "@/lib/mcp/schemas";
import {
  projectForOperation,
  projectSelectionInputSchema,
} from "@/lib/mcp/project-selection";

const publicDeploymentSourceSchema = z.strictObject({
  type: z.literal("github"),
  url: z
    .string()
    .regex(/^https:\/\/github\.com\/[a-z\d-]+\/[a-z\d._-]+\/?$/i)
    .describe(
      "public repository base url; no tree/blob suffix or credentials.",
    ),
  ref: z.string().min(1).describe("git branch, tag, or commit sha."),
  path: z
    .string()
    .describe("subdirectory; omit for repository root.")
    .optional(),
  entrypoint: z.string().min(1).describe("entrypoint relative to path."),
});

const deploymentPolicySchema = apiKeyPolicySchema.refine(
  ({ statements }) =>
    statements.some(({ action }) => action === "invocations:write") &&
    statements.every(
      ({ action }) =>
        !action.includes("*") && action !== "api_keys:issue_beyond_expiry",
    ),
  "runtime_policy requires exact actions including invocations:write; api_keys:issue_beyond_expiry is not allowed.",
);

export function registerAppCapabilities(
  server: McpServer,
  dependencies: McpDependencies = defaultMcpDependencies,
) {
  registerJsonResourceCollection(
    server,
    {
      name: "apps",
      uriTemplate: "kernel://orgs/{organizationId}/projects/{projectId}/apps",
      emptyText: "no apps found",
      read: async (client) => {
        const apps = [];
        for await (const app of client.apps.list()) {
          apps.push(app);
        }
        return apps;
      },
    },
    dependencies,
  );

  registerJsonResourceTemplate(
    server,
    {
      name: "app",
      uriTemplate:
        "kernel://orgs/{organizationId}/projects/{projectId}/apps/{appName}",
      variableName: "appName",
      resourceLabel: "app",
      read: async (client, appName) => {
        const appsPage = await client.apps.list({ app_name: appName });
        return appsPage.getPaginatedItems()[0];
      },
    },
    dependencies,
  );

  // manage_apps -- List apps, invoke actions, manage deployments, check invocations
  server.registerTool(
    "manage_apps",
    {
      description:
        'manage KERNEL apps. "create_deployment" deploys public github source; use "list_deployments", "get_deployment", or "delete_deployment" for existing deployments. "list_apps" discovers deployed actions; "invoke" queues one and returns its id. use "list_invocations" or "get_invocation" for status, "cancel_invocation" to mark a run failed, "list_invocation_browsers" for its sessions, and "delete_invocation_browsers" to end all its active sessions. do not poll indefinitely.',
      inputSchema: z.strictObject({
        ...projectSelectionInputSchema(),
        action: z
          .enum([
            "list_apps",
            "invoke",
            "create_deployment",
            "get_deployment",
            "list_deployments",
            "delete_deployment",
            "get_invocation",
            "cancel_invocation",
            "list_invocations",
            "list_invocation_browsers",
            "delete_invocation_browsers",
          ])
          .describe("operation to perform."),
        app_name: z
          .string()
          .min(1)
          .describe(
            "(list_apps, invoke, list_deployments, list_invocations) app name filter or target.",
          )
          .optional(),
        version: z
          .string()
          .min(1)
          .describe(
            "(create_deployment, invoke) version, default latest. (list_apps, list_deployments, list_invocations) version filter; list_deployments also needs app_name.",
          )
          .optional(),
        source: publicDeploymentSourceSchema
          .describe(
            "(create_deployment) required public github source. deploy only user-approved code and prefer a reviewed commit sha. no tokens, private source, or archive uploads.",
          )
          .optional(),
        region: z
          .literal("aws.us-east-1a")
          .describe(
            "(create_deployment) deployment region; defaults to aws.us-east-1a.",
          )
          .optional(),
        force: z
          .boolean()
          .describe(
            "(create_deployment) overwrite the same app version; defaults to false. confirm before overwriting.",
          )
          .optional(),
        runtime_policy: deploymentPolicySchema
          .describe(
            "(create_deployment) requires scoped deployments. use exact actions within the deployment project; include container-wide invocations:write for callbacks and omit api_keys:issue_beyond_expiry. explicit ids must exist. a scoped caller may grant only its own permissions; scoped invokers must cover the policy. it outlives deployment credentials and each run gets a fresh 65-minute key. omit for an unscoped key with an unscoped caller; for a scoped caller omission grants project-wide callbacks and each of browsers:create/use/delete it holds. send only the callback grant for callback-only access.",
          )
          .optional(),
        query: z
          .string()
          .min(1)
          .describe(
            "(list_apps) search apps by name. (list_deployments) search by deployment id, app name, or version. (list_invocations) search by invocation id, app name, or action name.",
          )
          .optional(),
        action_name: z
          .string()
          .min(1)
          .describe(
            "(invoke) action to execute within the app. (list_invocations) action-name filter.",
          )
          .optional(),
        payload: z
          .string()
          .describe("(invoke) json string with action parameters.")
          .optional(),
        async_timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(3600)
          .describe(
            "(invoke) timeout for the asynchronous invocation, from 10 to 3600 seconds.",
          )
          .optional(),
        deployment_id: z
          .string()
          .min(1)
          .describe(
            "(get_deployment, delete_deployment) deployment id. (list_invocations) deployment filter.",
          )
          .optional(),
        invocation_id: z
          .string()
          .min(1)
          .describe(
            "(get_invocation, cancel_invocation, list_invocation_browsers, delete_invocation_browsers) invocation id.",
          )
          .optional(),
        invocation_status: z
          .enum(["queued", "running", "succeeded", "failed"])
          .describe("(list_invocations) invocation status filter.")
          .optional(),
        since: z
          .string()
          .min(1)
          .describe(
            "(list_invocations) include runs started since this rfc timestamp or duration such as 5m.",
          )
          .optional(),
        ...paginationParams,
      }),
      annotations: {
        title: "manage KERNEL apps and invocations",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const client = dependencies.createKernelClient(
        ctx.http.authInfo.token,
        projectForOperation(ctx.http.authInfo, params),
      );

      try {
        if (
          params.action !== "create_deployment" &&
          (params.source !== undefined ||
            params.region !== undefined ||
            params.force !== undefined ||
            params.runtime_policy !== undefined)
        ) {
          return errorResponse(
            "error: source, region, force and runtime_policy are only for create_deployment.",
          );
        }
        switch (params.action) {
          case "list_apps": {
            const page = await client.apps.list({
              ...(params.app_name && { app_name: params.app_name }),
              ...(params.version && { version: params.version }),
              ...(params.query && { query: params.query }),
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
            });
            return paginatedJsonResponse(page);
          }
          case "invoke": {
            if (!params.app_name || !params.action_name) {
              return errorResponse(
                "error: app_name and action_name are required for invoke.",
              );
            }
            const invocation = await client.invocations.create({
              app_name: params.app_name,
              action_name: params.action_name,
              payload: params.payload,
              version: params.version ?? "latest",
              async: true,
              ...(params.async_timeout_seconds !== undefined && {
                async_timeout_seconds: params.async_timeout_seconds,
              }),
            });
            if (!invocation)
              return errorResponse("failed to create invocation");

            return jsonResponse({
              ...invocation,
              invocation_id: invocation.id,
            });
          }
          case "create_deployment": {
            const unused = rejectUnusedFields(params.action, params, [
              "action",
              "project",
              "project_id",
              "source",
              "version",
              "region",
              "force",
              "runtime_policy",
            ]);
            if (unused) return unused;
            if (!params.source) {
              return errorResponse(
                "error: source is required for create_deployment.",
              );
            }
            const { env_vars: _env, ...deployment } =
              await client.deployments.create(
                {
                  source: params.source,
                  ...(params.version !== undefined && {
                    version: params.version,
                  }),
                  ...(params.region !== undefined && { region: params.region }),
                  ...(params.force !== undefined && { force: params.force }),
                  ...(params.runtime_policy !== undefined && {
                    runtime_policy: params.runtime_policy,
                  }),
                },
                { maxRetries: 0, signal: ctx.mcpReq.signal },
              );
            return jsonResponse({
              ...deployment,
              note: 'check deployment status with manage_apps action "get_deployment" and deployment_id set to id. use manage_apps action "list_apps" when the deployment is running.',
            });
          }
          case "get_deployment": {
            if (!params.deployment_id)
              return errorResponse("error: deployment_id is required.");
            const deployment = await client.deployments.retrieve(
              params.deployment_id,
            );
            if (!deployment)
              return errorResponse(
                `deployment "${params.deployment_id}" not found`,
              );
            return jsonResponse(deployment);
          }
          case "list_deployments": {
            if (params.version && !params.app_name) {
              return errorResponse(
                "error: app_name is required when filtering deployments by version.",
              );
            }
            const page = await client.deployments.list({
              ...(params.app_name && { app_name: params.app_name }),
              ...(params.version && { app_version: params.version }),
              ...(params.query !== undefined && { query: params.query }),
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
            });
            return paginatedJsonResponse(page);
          }
          case "delete_deployment": {
            if (!params.deployment_id) {
              return errorResponse(
                "error: deployment_id is required for delete_deployment.",
              );
            }
            await client.deployments.delete(params.deployment_id);
            return textResponse(
              `deployment "${params.deployment_id}" deleted successfully.`,
            );
          }
          case "get_invocation": {
            if (!params.invocation_id)
              return errorResponse("error: invocation_id is required.");
            const invocation = await client.invocations.retrieve(
              params.invocation_id,
            );
            if (!invocation)
              return errorResponse(
                `invocation "${params.invocation_id}" not found`,
              );
            return jsonResponse(invocation);
          }
          case "cancel_invocation": {
            const unused = rejectUnusedFields(params.action, params, [
              "action",
              "project",
              "project_id",
              "invocation_id",
            ]);
            if (unused) return unused;
            if (!params.invocation_id) {
              return errorResponse(
                "error: invocation_id is required for cancel_invocation.",
              );
            }
            const invocation = await client.invocations.update(
              params.invocation_id,
              { status: "failed" },
              { maxRetries: 0, signal: ctx.mcpReq.signal },
            );
            return jsonResponse({
              ...invocation,
              note: 'cancellation marks the invocation failed. use manage_apps action "list_invocation_browsers" with this invocation_id to check its browser sessions separately.',
            });
          }
          case "list_invocations": {
            const page = await client.invocations.list({
              ...(params.action_name !== undefined && {
                action_name: params.action_name,
              }),
              ...(params.app_name !== undefined && {
                app_name: params.app_name,
              }),
              ...(params.deployment_id !== undefined && {
                deployment_id: params.deployment_id,
              }),
              ...(params.query !== undefined && { query: params.query }),
              ...(params.since !== undefined && { since: params.since }),
              ...(params.invocation_status !== undefined && {
                status: params.invocation_status,
              }),
              ...(params.version !== undefined && { version: params.version }),
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
            });
            return paginatedJsonResponse(page);
          }
          case "list_invocation_browsers": {
            if (!params.invocation_id)
              return errorResponse("error: invocation_id is required.");
            const browsers = await client.invocations.listBrowsers(
              params.invocation_id,
            );
            return jsonResponse({
              browsers: browsers.browsers.map((browser) => ({
                session_id: browser.session_id,
                browser_live_view_url: browser.browser_live_view_url,
                captcha_solver: browser.captcha_solver,
                challenge_handling: browser.challenge_handling,
                standby_idle_timeout_seconds:
                  browser.standby_idle_timeout_seconds,
                ...(browser.fingerprint !== undefined && {
                  fingerprint: browser.fingerprint,
                }),
                ...(browser.platform !== undefined && {
                  platform: browser.platform,
                }),
                ...(browser.leased_at !== undefined && {
                  leased_at: browser.leased_at,
                }),
                ...(browser.location !== undefined && {
                  location: browser.location,
                }),
                ...(browser.replay !== undefined && {
                  replay: browser.replay,
                }),
              })),
              note: "leased_at is when a pooled session was last leased; replay metadata is present when recording started with the browser.",
            });
          }
          case "delete_invocation_browsers": {
            if (!params.invocation_id)
              return errorResponse("error: invocation_id is required.");
            await client.invocations.deleteBrowsers(params.invocation_id);
            return textResponse(
              `browser sessions for invocation "${params.invocation_id}" deleted successfully.`,
            );
          }
        }
      } catch (error) {
        if (params.action === "create_deployment") {
          throwToolError(
            "manage_apps",
            params.action,
            error,
            'check manage_apps action "list_deployments" in the same project before retrying an uncertain create.',
            "the deployment request did not return a result.",
          );
        }
        throwToolError("manage_apps", params.action, error);
      }
    },
  );
}
