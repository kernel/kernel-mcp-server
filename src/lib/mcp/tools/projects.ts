import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import {
  errorResponse,
  jsonResponse,
  paginatedJsonResponse,
  rejectUnusedFields,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import {
  connectionContextFromAuthInfo,
  projectForOperation,
  projectSelectionInputSchema,
  requestedProject,
} from "@/lib/mcp/project-selection";
import { paginationParams } from "@/lib/mcp/schemas";

const projectLimitsNote =
  'concurrent_sessions_used counts active on-demand browsers and pool reservations in this project. compare it to max_concurrent_sessions, or, when there is no override, default_project_max_concurrent_sessions from manage_projects action "get_org_limits". a null max_browser_creates_per_minute means no project rate cap; organization rate limits still apply.';
const usageNote =
  "period is the current UTC billing month: start is inclusive and end is exclusive. usd amounts are decimal strings. as_of timestamps billing figures cached for up to 5 minutes; contract rates refresh hourly and can be up to 24 hours stale if refresh fails. cap settings and reached status are live. spending_cap is null if no cap is configured; percent_used can exceed 100. a reached cap blocks billable writes until it is increased or the next UTC month begins.";

export function registerProjectCapabilities(
  server: McpServer,
  dependencies: McpDependencies = defaultMcpDependencies,
) {
  server.registerTool(
    "manage_projects",
    {
      description:
        'manage KERNEL projects: "create", "list", "get", "update" (rename/archive), or "delete" (empty projects). use "get_limits" or "update_limits" for resource limits and "get_usage" for month-to-date project usage and spending caps. for the organization, "get_org_limits" reads resource limits, "update_org_limits" sets the default project cap, "get_entitlements" reads effective access, and "get_org_usage" reads month-to-date usage, credits, and spending caps.',
      inputSchema: z.object({
        action: z
          .enum([
            "create",
            "list",
            "get",
            "update",
            "delete",
            "get_limits",
            "update_limits",
            "get_org_limits",
            "update_org_limits",
            "get_entitlements",
            "get_usage",
            "get_org_usage",
          ])
          .describe(
            "operation to perform. org actions take no project selector; get_org_usage and update_org_limits need an organization-wide connection.",
          ),
        ...projectSelectionInputSchema({
          project:
            "project name or id. required for get, update, delete, get_limits, and update_limits. (get_usage) required on an organization-wide connection; on a fixed-project connection omit or use the id from get_connection_context (no arguments).",
          project_id:
            "deprecated: use `project` instead. accepts a project id under the same rules.",
        }),
        name: z
          .string()
          .describe(
            "(create, update) project name. (list) exact-match name filter; names are unique within the organization.",
          )
          .optional(),
        status: z
          .enum(["active", "archived"])
          .describe('(update) project status. use "archived" to archive.')
          .optional(),
        query: z
          .string()
          .describe(
            "(list) case-insensitive substring match against project name.",
          )
          .optional(),
        ...paginationParams,
        max_concurrent_invocations: z
          .number()
          .int()
          .min(0)
          .describe(
            "(update_limits) maximum concurrent app invocations for this project. set 0 to remove the cap.",
          )
          .optional(),
        max_concurrent_sessions: z
          .number()
          .int()
          .min(0)
          .describe(
            "(update_limits) concurrent on-demand sessions plus pool reservations. set 0 to remove the cap.",
          )
          .optional(),
        max_browser_creates_per_minute: z
          .number()
          .int()
          .min(0)
          .nullable()
          .describe(
            "(update_limits) maximum on-demand browser creations per minute in this project. set 0 to remove the cap; omit to leave unchanged.",
          )
          .optional(),
        default_project_max_concurrent_sessions: z
          .number()
          .int()
          .min(0)
          .describe(
            "(update_org_limits) required. default cap for projects without an override. 0 removes the default; cannot exceed the org limit, which still applies.",
          )
          .optional(),
        max_pooled_sessions: z
          .number()
          .int()
          .min(0)
          .describe(
            "deprecated compatibility field. pooled browsers now count toward max_concurrent_sessions, and the api rejects attempts to set this field.",
          )
          .optional(),
      }),
      annotations: {
        title: "manage KERNEL projects",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const auth = ctx.http.authInfo;
      if (
        params.action !== "update_limits" &&
        params.max_browser_creates_per_minute !== undefined
      ) {
        return errorResponse(
          "error: max_browser_creates_per_minute is only for update_limits.",
        );
      }
      if (
        params.action !== "update_org_limits" &&
        params.default_project_max_concurrent_sessions !== undefined
      ) {
        return errorResponse(
          "error: default_project_max_concurrent_sessions is only for update_org_limits.",
        );
      }
      const client = dependencies.createKernelClient(auth.token);

      try {
        switch (params.action) {
          case "get_entitlements":
          case "get_org_limits": {
            const unused = rejectUnusedFields(params.action, params, [
              "action",
            ]);
            if (unused) return unused;
            if (params.action === "get_entitlements") {
              return jsonResponse({
                ...(await client.organization.entitlements.retrieve()),
                note: "use these effective features and limits rather than inferring access from the plan id. null constraints mean unlimited.",
              });
            }
            return jsonResponse(await client.organization.limits.retrieve());
          }
          case "get_org_usage": {
            const unused = rejectUnusedFields(params.action, params, [
              "action",
            ]);
            if (unused) return unused;
            if (
              connectionContextFromAuthInfo(auth).scope.kind !== "organization"
            ) {
              return errorResponse(
                "error: get_org_usage requires an organization-wide connection.",
              );
            }
            const usage = await client.organization.usage.retrieve({
              signal: ctx.mcpReq.signal,
            });
            return jsonResponse({
              ...usage,
              note: `${usageNote} gross usage spend is before credits and excludes subscription fees, taxes, and invoice adjustments. net spend subtracts credits applied to this month's invoices; credits.used_usd can include earlier months. spending_cap.used_usd subtracts the cap's configured credit offset from gross spend.`,
            });
          }
          case "update_org_limits": {
            const unused = rejectUnusedFields(params.action, params, [
              "action",
              "default_project_max_concurrent_sessions",
            ]);
            if (unused) return unused;
            if (
              connectionContextFromAuthInfo(auth).scope.kind !== "organization"
            ) {
              return errorResponse(
                "error: update_org_limits requires an organization-wide connection.",
              );
            }
            if (params.default_project_max_concurrent_sessions === undefined) {
              return errorResponse(
                "error: default_project_max_concurrent_sessions is required for update_org_limits.",
              );
            }
            return jsonResponse(
              await client.organization.limits.update(
                {
                  default_project_max_concurrent_sessions:
                    params.default_project_max_concurrent_sessions,
                },
                { maxRetries: 0, signal: ctx.mcpReq.signal },
              ),
            );
          }
          case "create": {
            if (!params.name) {
              return errorResponse("error: name is required for create.");
            }
            const project = await client.projects.create({ name: params.name });
            return jsonResponse(project);
          }
          case "list": {
            const page = await client.projects.list({
              ...(params.name !== undefined && { name: params.name }),
              ...(params.query && { query: params.query }),
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
            });
            return paginatedJsonResponse(page);
          }
          case "get": {
            const idOrName = requestedProject(params);
            if (!idOrName) {
              return errorResponse(
                "error: project or project_id is required for get.",
              );
            }
            const project = await client.projects.retrieve(idOrName);
            return jsonResponse(project);
          }
          case "update": {
            const idOrName = requestedProject(params);
            if (!idOrName) {
              return errorResponse(
                "error: project or project_id is required for update.",
              );
            }
            if (!params.name && !params.status) {
              return errorResponse(
                "error: name or status is required for update.",
              );
            }
            const updateParams: Parameters<typeof client.projects.update>[1] =
              {};
            if (params.name) updateParams.name = params.name;
            if (params.status) updateParams.status = params.status;
            const project = await client.projects.update(
              idOrName,
              updateParams,
            );
            return jsonResponse(project);
          }
          case "delete": {
            const idOrName = requestedProject(params);
            if (!idOrName) {
              return errorResponse(
                "error: project or project_id is required for delete.",
              );
            }
            await client.projects.delete(idOrName);
            return textResponse("project deleted successfully");
          }
          case "get_usage": {
            const unused = rejectUnusedFields(params.action, params, [
              "action",
              "project",
              "project_id",
            ]);
            if (unused) return unused;
            const idOrName = projectForOperation(auth, params);
            if (!idOrName) {
              return errorResponse(
                "error: project or project_id is required for get_usage on an organization-wide connection.",
              );
            }
            const usage = await client.projects.usage.retrieve(idOrName, {
              signal: ctx.mcpReq.signal,
            });
            return jsonResponse({
              ...usage,
              note: `${usageNote} the project cap is measured against gross spend before organization credits. if org_spending_cap_reached is true, billable writes are blocked even if the project cap has not been reached.`,
            });
          }
          case "get_limits": {
            const idOrName = requestedProject(params);
            if (!idOrName) {
              return errorResponse(
                "error: project or project_id is required for get_limits.",
              );
            }
            const limits = await client.projects.limits.retrieve(idOrName);
            return jsonResponse({ ...limits, note: projectLimitsNote });
          }
          case "update_limits": {
            const idOrName = requestedProject(params);
            if (!idOrName) {
              return errorResponse(
                "error: project or project_id is required for update_limits.",
              );
            }
            if (params.max_pooled_sessions !== undefined) {
              return errorResponse(
                "error: max_pooled_sessions is deprecated and rejected; pooled browsers count toward max_concurrent_sessions.",
              );
            }
            const updateParams: Parameters<
              typeof client.projects.limits.update
            >[1] = {};
            if (params.max_concurrent_invocations !== undefined) {
              updateParams.max_concurrent_invocations =
                params.max_concurrent_invocations;
            }
            if (params.max_concurrent_sessions !== undefined) {
              updateParams.max_concurrent_sessions =
                params.max_concurrent_sessions;
            }
            if (params.max_browser_creates_per_minute !== undefined) {
              updateParams.max_browser_creates_per_minute =
                params.max_browser_creates_per_minute;
            }
            if (Object.keys(updateParams).length === 0) {
              return errorResponse(
                "error: at least one limit field is required for update_limits.",
              );
            }
            const limits = await client.projects.limits.update(
              idOrName,
              updateParams,
            );
            return jsonResponse({ ...limits, note: projectLimitsNote });
          }
        }
      } catch (error) {
        throwToolError("manage_projects", params.action, error);
      }
    },
  );
}
