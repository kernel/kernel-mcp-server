import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CredentialUpdateParams } from "@onkernel/sdk/resources/credentials";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import {
  errorResponse,
  jsonResponse,
  paginatedJsonResponse,
  textResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { paginationParams } from "@/lib/mcp/schemas";
import {
  projectForOperation,
  projectSelectionInputSchema,
} from "@/lib/mcp/project-selection";

export function registerCredentialTools(
  server: McpServer,
  dependencies: McpDependencies = defaultMcpDependencies,
) {
  // manage_credentials -- Manage stored credentials for managed auth
  server.registerTool(
    "manage_credentials",
    {
      description:
        'manage credentials stored in KERNEL for hosted login agent connections. "list" discovers credentials (optionally filtered by domain), "get" returns a credential\'s metadata (values are never returned), "totp_code" returns the current totp for credentials with a configured totp_secret, "create" stores a new credential, "update" changes its name/values/sso_provider/totp_secret; values are merged and remove_value_keys deletes selected stored fields. "delete" removes a credential by id or name. totp secrets accept a base32 secret (16-128 characters) or an otpauth:// uri; algorithm, digits, and period are optional settings.',
      inputSchema: z.object({
        ...projectSelectionInputSchema(),
        action: z
          .enum(["list", "get", "totp_code", "create", "update", "delete"])
          .describe("operation to perform."),
        id_or_name: z
          .string()
          .describe("(get, totp_code, update, delete) credential id or name.")
          .optional(),
        ...paginationParams,
        domain: z
          .string()
          .describe(
            "(list) filter by domain. (create) target domain this credential is for.",
          )
          .optional(),
        query: z
          .string()
          .describe(
            "(list) case-insensitive search over credential name and domain; ids match exactly.",
          )
          .optional(),
        name: z
          .string()
          .describe(
            "(create) unique name for the credential within the organization. (update) new name.",
          )
          .optional(),
        values: z
          .record(z.string(), z.string())
          .describe(
            "(create, update) field name to value mapping (e.g. username, password). on update, merged with existing values.",
          )
          .optional(),
        remove_value_keys: z
          .array(z.string().min(1))
          .min(1)
          .describe(
            "(update) stored value keys to delete. can be combined with values to remove old keys and set replacements atomically.",
          )
          .optional(),
        sso_provider: z
          .string()
          .nullable()
          .describe(
            "(create, update) sso provider, e.g. google, github, microsoft. on update, null or empty string removes it; omission preserves it.",
          )
          .optional(),
        totp_secret: z
          .string()
          .describe(
            "(create, update) base32 secret (16-128 characters) or otpauth:// uri. uri parameters override explicit settings. on update, empty string clears it.",
          )
          .optional(),
        totp_algorithm: z
          .enum(["SHA1", "SHA256", "SHA512"])
          .describe(
            "(create, update) totp algorithm; update requires a replacement totp_secret.",
          )
          .optional(),
        totp_digits: z
          .number()
          .int()
          .min(6)
          .max(9)
          .describe(
            "(create, update) totp code digits; update requires a replacement totp_secret.",
          )
          .optional(),
        totp_period: z
          .number()
          .int()
          .min(15)
          .max(300)
          .describe(
            "(create, update) totp period in seconds; update requires a replacement totp_secret.",
          )
          .optional(),
      }),
      annotations: {
        title: "manage KERNEL credentials",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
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
          params.remove_value_keys !== undefined &&
          params.action !== "update"
        ) {
          return errorResponse("error: remove_value_keys is update-only.");
        }
        if (params.sso_provider === null && params.action !== "update") {
          return errorResponse("error: null sso_provider is update-only.");
        }
        switch (params.action) {
          case "list": {
            const page = await client.credentials.list({
              ...(params.limit !== undefined && { limit: params.limit }),
              ...(params.offset !== undefined && { offset: params.offset }),
              ...(params.domain !== undefined && { domain: params.domain }),
              ...(params.query !== undefined && { query: params.query }),
            });
            return paginatedJsonResponse(page);
          }
          case "get": {
            if (!params.id_or_name)
              return errorResponse("error: id_or_name is required for get.");
            const credential = await client.credentials.retrieve(
              params.id_or_name,
            );
            return jsonResponse(credential);
          }
          case "totp_code": {
            if (!params.id_or_name)
              return errorResponse(
                "error: id_or_name is required for totp_code.",
              );
            const response = await client.credentials.totpCode(
              params.id_or_name,
            );
            return jsonResponse(response);
          }
          case "create": {
            if (
              !params.domain ||
              !params.name ||
              !params.values ||
              Object.keys(params.values).length === 0
            ) {
              return errorResponse(
                "error: domain, name, and non-empty values are required for create.",
              );
            }
            if (
              !params.totp_secret &&
              (params.totp_algorithm ||
                params.totp_digits !== undefined ||
                params.totp_period !== undefined)
            ) {
              return errorResponse("error: totp settings require totp_secret.");
            }
            const credential = await client.credentials.create({
              domain: params.domain,
              name: params.name,
              values: params.values,
              ...(params.sso_provider != null && {
                sso_provider: params.sso_provider,
              }),
              ...(params.totp_secret !== undefined && {
                totp_secret: params.totp_secret,
              }),
              ...(params.totp_algorithm !== undefined && {
                totp_algorithm: params.totp_algorithm,
              }),
              ...(params.totp_digits !== undefined && {
                totp_digits: params.totp_digits,
              }),
              ...(params.totp_period !== undefined && {
                totp_period: params.totp_period,
              }),
            });
            if (!credential)
              return errorResponse("failed to create credential");
            return jsonResponse(credential);
          }
          case "update": {
            if (
              !params.totp_secret &&
              (params.totp_algorithm ||
                params.totp_digits !== undefined ||
                params.totp_period !== undefined)
            ) {
              return errorResponse(
                "error: totp settings require a new totp_secret.",
              );
            }
            if (!params.id_or_name)
              return errorResponse("error: id_or_name is required for update.");
            const updateParams: CredentialUpdateParams = {
              ...(params.name !== undefined && { name: params.name }),
              ...(params.values !== undefined && { values: params.values }),
              ...(params.remove_value_keys !== undefined && {
                remove_value_keys: params.remove_value_keys,
              }),
              ...(params.sso_provider !== undefined && {
                sso_provider: params.sso_provider,
              }),
              ...(params.totp_secret !== undefined && {
                totp_secret: params.totp_secret,
              }),
              ...(params.totp_algorithm !== undefined && {
                totp_algorithm: params.totp_algorithm,
              }),
              ...(params.totp_digits !== undefined && {
                totp_digits: params.totp_digits,
              }),
              ...(params.totp_period !== undefined && {
                totp_period: params.totp_period,
              }),
            };
            if (Object.keys(updateParams).length === 0) {
              return errorResponse(
                "error: at least one update field is required.",
              );
            }
            const credential = await client.credentials.update(
              params.id_or_name,
              updateParams,
            );
            return jsonResponse(credential);
          }
          case "delete": {
            if (!params.id_or_name)
              return errorResponse("error: id_or_name is required for delete.");
            await client.credentials.delete(params.id_or_name);
            return textResponse(`credential ${params.id_or_name} deleted.`);
          }
        }
      } catch (error) {
        throwToolError("manage_credentials", params.action, error);
      }
    },
  );
}
