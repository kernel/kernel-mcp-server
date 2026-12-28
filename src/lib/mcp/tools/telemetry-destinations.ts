import type { McpServer } from "@modelcontextprotocol/server";
import { APIError } from "@onkernel/sdk";
import type { OtlpDestination } from "@onkernel/sdk/resources/telemetry/destinations";
import { z } from "zod";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import {
  connectionContextFromAuthInfo,
  projectForOperation,
} from "@/lib/mcp/project-selection";
import {
  errorResponse,
  jsonResponse,
  paginatedJsonResponse,
  rejectUnusedFields,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { paginationParams } from "@/lib/mcp/schemas";

const endpointSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !/[?#]/.test(value) &&
        !/\/v1\/(logs|traces|metrics)\/?$/.test(url.pathname)
      );
    } catch {
      return false;
    }
  }, "use an http(s) base URL without credentials, query, fragment, or signal path.");

function summarizeDestination(destination: OtlpDestination) {
  const {
    id,
    name,
    endpoint,
    description,
    headers,
    created_at,
    updated_at,
    last_export_at,
    last_error_at,
    last_error,
    consecutive_failures,
  } = destination;
  return {
    id,
    name,
    endpoint,
    description,
    header_names: Object.keys(headers ?? {}),
    created_at,
    updated_at,
    last_export_at,
    last_error_at,
    last_error,
    consecutive_failures,
  };
}

const destinationNote =
  'use manage_browsers action "create" with telemetry.export.otlp.enabled=true and telemetry.export.otlp.destination.id set to the destination id. read consecutive_failures for current delivery health; last_error can be from before the latest success.';

export function registerTelemetryDestinationTools(
  server: McpServer,
  dependencies: McpDependencies = defaultMcpDependencies,
) {
  server.registerTool(
    "manage_telemetry_destinations",
    {
      description:
        'manage organization otlp export destinations. "list" or "get" to select one, "create" for a collector without auth headers, "update" its metadata, or "delete" when unused. writes need an organization-wide connection. configure or rotate credentials and replace protected collector endpoints outside mcp.',
      inputSchema: z.strictObject({
        action: z.enum(["list", "get", "create", "update", "delete"]),
        id_or_name: z
          .string()
          .min(1)
          .describe("(get, update, delete) destination id or name.")
          .optional(),
        name: z
          .string()
          .regex(/^[a-zA-Z0-9._-]{1,255}$/)
          .describe(
            "(create, update) unique org name, not shaped like an id. (list) exact name.",
          )
          .optional(),
        description: z
          .string()
          .max(1024)
          .describe("(create, update) destination description.")
          .optional(),
        endpoint: endpointSchema
          .describe(
            "(create) approved http(s) otlp collector base url that resolves to a public address. omit username, password, query, fragment, and signal paths such as /v1/logs.",
          )
          .optional(),
        query: z
          .string()
          .min(1)
          .describe("(list) case-insensitive destination name search.")
          .optional(),
        ...paginationParams,
      }),
      annotations: {
        title: "manage KERNEL telemetry destinations",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, ctx) => {
      const auth = ctx.http?.authInfo;
      if (!auth) throw new Error("authentication required");
      const writes = params.action !== "list" && params.action !== "get";
      if (
        writes &&
        connectionContextFromAuthInfo(auth).scope.kind !== "organization"
      ) {
        return errorResponse(
          "error: destination writes require an organization-wide connection.",
        );
      }
      const client = dependencies.createKernelClient(
        auth.token,
        projectForOperation(auth),
      );
      const destinations = client.telemetry.destinations;
      const options = { maxRetries: 0, signal: ctx.mcpReq.signal };
      const {
        action,
        id_or_name,
        name,
        query,
        limit,
        offset,
        description,
        endpoint,
      } = params;
      if (action !== "list" && action !== "create" && !id_or_name) {
        return errorResponse(`error: id_or_name is required for ${action}.`);
      }
      try {
        switch (action) {
          case "list": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "name",
              "query",
              "limit",
              "offset",
            ]);
            if (unused) return unused;
            const page = await destinations.list(
              {
                ...(name !== undefined && { name }),
                ...(query !== undefined && { query }),
                ...(limit !== undefined && { limit }),
                ...(offset !== undefined && { offset }),
              },
              { signal: ctx.mcpReq.signal },
            );
            return paginatedJsonResponse(page, {
              mapItem: summarizeDestination,
              note: destinationNote,
            });
          }
          case "get": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "id_or_name",
            ]);
            if (unused) return unused;
            const destination = await destinations.retrieve(id_or_name!, {
              signal: ctx.mcpReq.signal,
            });
            return jsonResponse({
              ...summarizeDestination(destination),
              note: destinationNote,
            });
          }
          case "create": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "name",
              "endpoint",
              "description",
            ]);
            if (unused) return unused;
            if (!name || !endpoint)
              return errorResponse(
                "error: name and endpoint are required for create.",
              );
            const destination = await destinations.create(
              {
                name,
                endpoint,
                ...(description !== undefined && { description }),
              },
              options,
            );
            return jsonResponse({
              ...summarizeDestination(destination),
              note: destinationNote,
            });
          }
          case "update": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "id_or_name",
              "name",
              "description",
            ]);
            if (unused) return unused;
            if (name === undefined && description === undefined) {
              return errorResponse(
                "error: name or description is required for update.",
              );
            }
            const destination = await destinations.update(
              id_or_name!,
              {
                ...(name !== undefined && { name }),
                ...(description !== undefined && { description }),
              },
              options,
            );
            return jsonResponse({
              ...summarizeDestination(destination),
              note: destinationNote,
            });
          }
          case "delete": {
            const unused = rejectUnusedFields(action, params, [
              "action",
              "id_or_name",
            ]);
            if (unused) return unused;
            await destinations.delete(id_or_name!, options);
            return textResponse("telemetry destination deleted");
          }
        }
      } catch (error) {
        let note: string | undefined;
        if (error instanceof APIError && error.status === 409) {
          if (action === "update" && name !== undefined) {
            note =
              "names must be unique; a hosted login agent connection selecting this destination by name also blocks renaming it.";
          } else if (action === "delete") {
            note =
              "deletion is blocked while browsers or connection logins are using this destination, or a hosted login agent connection still selects it.";
          }
        }
        throwToolError(
          "manage_telemetry_destinations",
          action,
          error,
          note,
          "the API did not complete the destination operation.",
        );
      }
    },
  );
}
