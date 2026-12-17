import type { McpServer } from "@modelcontextprotocol/server";
import { APIError } from "@onkernel/sdk";
import type { AuditLogExportDestination } from "@onkernel/sdk/resources/audit-logs/export-destinations";
import { z } from "zod";
import type { McpDependencies } from "@/lib/mcp/dependencies";
import { connectionContextFromAuthInfo } from "@/lib/mcp/project-selection";
import {
  errorResponse,
  jsonResponse,
  paginatedJsonResponse,
  rejectUnusedFields,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { paginationParams } from "@/lib/mcp/schemas";

const toolName = "manage_audit_log_export_destinations";
const destinationFields = [
  "bucket",
  "region",
  "prefix",
  "role_arn",
  "kms_key_id",
];

function summarizeDestination(destination: AuditLogExportDestination) {
  const {
    id,
    type,
    format,
    status,
    bucket,
    region,
    prefix,
    role_arn,
    kms_key_id,
    external_id,
    kernel_role_arn,
    consecutive_failures,
    created_at,
    updated_at,
    last_error,
    last_error_at,
    last_exported_cursor,
    last_success_at,
    next_attempt_at,
  } = destination;
  return {
    id,
    type,
    format,
    status,
    bucket,
    region,
    prefix,
    role_arn,
    kms_key_id,
    external_id,
    kernel_role_arn,
    consecutive_failures,
    created_at,
    updated_at,
    last_error,
    last_error_at,
    last_exported_cursor,
    last_success_at,
    next_attempt_at,
  };
}

const trustNote =
  'set the aws role trust principal to kernel_role_arn and require external_id as sts:ExternalId. recreating the destination changes external_id. then use manage_audit_log_export_destinations action "test" with destination_id.';
const deliveryNote =
  "delivery is forward-only from activation or resume; it never backfills. paused windows are skipped, and an upload in progress can finish after pause. deduplicate by event_id; a window commits after ten minutes and later rows can be missed. last_exported_cursor is a delivery checkpoint, not a list_audit_logs page_token.";

export function registerAuditLogExportDestinationTool(
  server: McpServer,
  dependencies: McpDependencies,
) {
  server.registerTool(
    toolName,
    {
      description:
        'manage audit-log delivery to approved s3 storage from an organization-wide connection. "create" a paused gzip json lines export, "list" or "get" settings, "test" with a probe upload, "update" settings or status, or "delete". create, update and test require an active paid plan.',
      inputSchema: z.strictObject({
        action: z
          .enum(["create", "list", "get", "test", "update", "delete"])
          .describe(
            "get user confirmation before creating, changing, or deleting a destination or writing a test probe. create requires bucket, region, prefix, and role_arn.",
          ),
        destination_id: z
          .string()
          .min(1)
          .max(128)
          .describe("(get, test, update, delete) required destination id.")
          .optional(),
        bucket: z
          .string()
          .min(3)
          .max(63)
          .describe("(create, update) approved s3 bucket name (3-63 chars).")
          .optional(),
        region: z
          .string()
          .min(1)
          .max(128)
          .describe(
            "(create, update) aws region of that bucket (1-128 chars).",
          )
          .optional(),
        prefix: z
          .string()
          .max(512)
          .describe(
            "(create, update) s3 key prefix, up to 512 chars. use an empty string for no prefix.",
          )
          .optional(),
        role_arn: z
          .string()
          .min(1)
          .max(2048)
          .describe(
            "(create, update) aws role arn for delivery, not credentials.",
          )
          .optional(),
        kms_key_id: z
          .string()
          .max(2048)
          .describe(
            "(create, update) kms key id, alias, or arn. on update, empty clears it; omit to keep it.",
          )
          .optional(),
        status: z
          .enum(["active", "paused"])
          .describe(
            "(update) pause new uploads or activate after a successful test.",
          )
          .optional(),
        limit: paginationParams.limit.describe(
          "(list) page size, 1-100; default 20.",
        ),
        offset: paginationParams.offset.describe(
          "(list) skip results; default 0.",
        ),
      }),
      annotations: {
        title: "manage KERNEL audit log export destinations",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, ctx) => {
      const auth = ctx.http?.authInfo;
      if (!auth) throw new Error("authentication required");
      if (connectionContextFromAuthInfo(auth).scope.kind !== "organization") {
        return errorResponse(
          `error: ${toolName} requires an organization-wide connection.`,
        );
      }
      const { action, destination_id, limit, offset, status, ...settings } =
        params;
      const options = { signal: ctx.mcpReq.signal };
      const noRetry = { ...options, maxRetries: 0 };
      const destinations = dependencies.createKernelClient(auth.token)
        .auditLogs.exportDestinations;
      try {
        switch (action) {
          case "list": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "limit",
              "offset",
            ]);
            if (unused) return unused;
            const page = await destinations.list(
              {
                ...(limit !== undefined && { limit }),
                ...(offset !== undefined && { offset }),
              },
              options,
            );
            return paginatedJsonResponse(page, {
              mapItem: summarizeDestination,
            });
          }
          case "create": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              ...destinationFields,
            ]);
            if (unused) return unused;
            const { bucket, region, prefix, role_arn } = settings;
            if (!bucket || !region || prefix === undefined || !role_arn) {
              return errorResponse(
                "error: create requires bucket, region, prefix, and role_arn.",
              );
            }
            const destination = await destinations.create(
              {
                ...settings,
                bucket,
                region,
                prefix,
                role_arn,
                type: "s3",
                format: "jsonl.gz",
              },
              noRetry,
            );
            return jsonResponse({
              ...summarizeDestination(destination),
              note: trustNote,
            });
          }
          case "get":
          case "test":
          case "update":
          case "delete": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "destination_id",
              ...(action === "update"
                ? [...destinationFields, "status"]
                : []),
            ]);
            if (unused) return unused;
            if (!destination_id)
              return errorResponse(
                `error: destination_id is required for ${action}.`,
              );
            if (action === "get") {
              const destination = await destinations.retrieve(
                destination_id,
                options,
              );
              return jsonResponse({
                ...summarizeDestination(destination),
                note: deliveryNote,
              });
            }
            if (action === "test") {
              const result = await destinations.test(destination_id, noRetry);
              const note = result.success
                ? 'with user approval, use manage_audit_log_export_destinations action "update" with destination_id and status "active" to start delivery.'
                : result.stage === "assume_role"
                  ? trustNote
                  : "check the bucket, region, prefix, and the role's s3 write and configured kms permissions before retesting.";
              return jsonResponse({
                success: result.success,
                stage: result.stage,
                error_code: result.error?.code,
                note,
              });
            }
            if (action === "delete") {
              await destinations.delete(destination_id, noRetry);
              return textResponse(
                "destination deleted. an s3 upload already in progress may still complete.",
              );
            }
            const update = { ...settings, status };
            if (!Object.values(update).some((value) => value !== undefined))
              return errorResponse(
                "error: update requires a setting or status change.",
              );
            const destination = await destinations.update(
              destination_id,
              update,
              noRetry,
            );
            return jsonResponse({
              ...summarizeDestination(destination),
              note: deliveryNote,
            });
          }
        }
      } catch (error) {
        const apiStatus =
          error instanceof APIError ? error.status : undefined;
        const requiresPaidPlan =
          action === "create" || action === "update" || action === "test";
        const note =
          apiStatus === 409 && action === "update"
            ? 'read fresh state with manage_audit_log_export_destinations action "get" and destination_id before retrying the update.'
            : apiStatus === 403
              ? requiresPaidPlan
                ? "check organization permissions and whether the organization has an active paid plan."
                : "check organization permissions for audit log export destinations."
              : undefined;
        throwToolError(
          toolName,
          action,
          error,
          note,
          "the API did not complete the destination operation.",
        );
      }
    },
  );
}
