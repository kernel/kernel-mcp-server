import type { McpServer } from "@modelcontextprotocol/server";
import type { AuditLogEntry } from "@onkernel/sdk/resources/audit-logs";
import { z } from "zod";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import { connectionContextFromAuthInfo } from "@/lib/mcp/project-selection";
import {
  errorResponse,
  itemsJsonResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { registerAuditLogExportDestinationTool } from "@/lib/mcp/tools/audit-log-export-destinations";

const MAX_RANGE_MS = 30 * 24 * 60 * 60 * 1_000;

function summarizeChangeValues({
  bucket,
  kms_key_id,
  prefix,
  project_ids,
  region,
  role_arn,
  scope,
  status,
}: NonNullable<AuditLogEntry.Change["new"]>) {
  return {
    bucket,
    kms_key_id,
    prefix,
    project_ids,
    region,
    role_arn,
    scope,
    status,
  };
}

export function registerAuditLogTools(
  server: McpServer,
  dependencies: McpDependencies = defaultMcpDependencies,
) {
  server.registerTool(
    "list_audit_logs",
    {
      description:
        "inspect a page of organization audit activity from an organization-wide connection. returns request metadata and committed changes, not personal details or raw request paths. not a bulk export.",
      inputSchema: z.strictObject({
        start: z
          .string()
          .datetime({ offset: true })
          .describe("inclusive start; at most 30 days before end."),
        end: z
          .string()
          .datetime({ offset: true })
          .describe("exclusive end, later than start."),
        auth_strategy: z
          .string()
          .min(1)
          .describe(
            "authentication strategy filter; kernel_staff matches support changes.",
          )
          .optional(),
        service: z.string().min(1).describe("service name filter.").optional(),
        method: z.string().min(1).describe("http method filter.").optional(),
        exclude_method: z
          .array(z.string().min(1))
          .max(10)
          .describe("http methods to exclude.")
          .optional(),
        search: z
          .string()
          .min(1)
          .describe(
            "free-text search over path, user id, email, client ip, or status. do not include secrets.",
          )
          .optional(),
        search_user_id: z
          .array(z.string().min(1))
          .max(100)
          .describe(
            "include matches for any of these user ids in addition to search matches.",
          )
          .optional(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .describe("page size, default 100.")
          .optional(),
        page_token: z
          .string()
          .min(1)
          .describe(
            "next_page_token from an earlier result for the same time range and filters.",
          )
          .optional(),
      }),
      annotations: {
        title: "list KERNEL organization audit logs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, ctx) => {
      const auth = ctx.http?.authInfo;
      if (!auth) throw new Error("authentication required");
      if (connectionContextFromAuthInfo(auth).scope.kind !== "organization") {
        return errorResponse(
          "error: list_audit_logs requires an organization-wide connection.",
        );
      }
      const range = Date.parse(params.end) - Date.parse(params.start);
      if (!(range > 0 && range <= MAX_RANGE_MS)) {
        return errorResponse(
          "error: end must be later than start, with at most 30 days between them.",
        );
      }
      const client = dependencies.createKernelClient(auth.token);
      try {
        const page = await client.auditLogs.list(params, {
          signal: ctx.mcpReq.signal,
        });
        const items = page
          .getPaginatedItems()
          .map(
            ({
              timestamp,
              route,
              method,
              status,
              duration_ms,
              auth_strategy,
              change,
            }) => ({
              timestamp,
              route,
              method,
              status,
              duration_ms,
              auth_strategy,
              change: change && {
                action: change.action,
                resource_id: change.resource_id,
                resource_type: change.resource_type,
                old: change.old && summarizeChangeValues(change.old),
                new: change.new && summarizeChangeValues(change.new),
              },
            }),
          );
        return itemsJsonResponse(items, {
          has_more: page.has_more,
          next_page_token: page.next_page_token,
          note: items.some(({ change }) => change)
            ? "api changes appear on the request record; KERNEL support changes appear separately with auth_strategy=kernel_staff and no request context. change.old and change.new show only recorded fields; creation has no old side and deletion has no new side."
            : undefined,
        });
      } catch (error) {
        throwToolError(
          "list_audit_logs",
          "list",
          error,
          undefined,
          "the API did not return audit records; check access and search filters.",
        );
      }
    },
  );
  registerAuditLogExportDestinationTool(server, dependencies);
}
