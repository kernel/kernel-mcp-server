import { z } from "zod";

// Retiring a tool param takes three steps, about a month apart:
// 1. Deprecate: add it to DEPRECATED_TOOL_PARAMS and start its description with
//    "deprecated: use <replacement> instead.". It is still accepted and advertised.
// 2. Hide: also add it to HIDDEN_TOOL_PARAMS. It is still accepted but no longer
//    advertised in tools/list.
// 3. Remove: move it to REMOVED_TOOL_PARAMS once it has had near-zero use for about
//    four weeks. Calls that still send it fail with its replacement.
// Tool-call analytics records deprecated and hidden params in
// $mcp_deprecated_params and removed ones in $mcp_removed_params.

// Flat inputs kept as aliases for the nested fields that mirror the KERNEL api.
const AUTH_LOGIN_DEPRECATED_PARAMS = ["region", "browser_telemetry"] as const;

export const DEPRECATED_TOOL_PARAMS = {
  manage_browsers: ["proxy_id", "disable_default_proxy"],
  manage_browser_pools: ["proxy_id"],
  manage_auth_connections: [
    "proxy_mode",
    "browser_region",
    "browser_stealth",
    "browser_telemetry",
  ],
  open_auth_login: AUTH_LOGIN_DEPRECATED_PARAMS,
  begin_auth_login: AUTH_LOGIN_DEPRECATED_PARAMS,
} as const satisfies Record<string, readonly string[]>;

export const HIDDEN_TOOL_PARAMS = {
  manage_browsers: DEPRECATED_TOOL_PARAMS.manage_browsers,
  manage_auth_connections: DEPRECATED_TOOL_PARAMS.manage_auth_connections,
  open_auth_login: AUTH_LOGIN_DEPRECATED_PARAMS,
  begin_auth_login: AUTH_LOGIN_DEPRECATED_PARAMS,
} as const satisfies {
  [Tool in keyof typeof DEPRECATED_TOOL_PARAMS]?: readonly (typeof DEPRECATED_TOOL_PARAMS)[Tool][number][];
};

// Flat inputs that were removed, mapped to their replacement. A call that still
// sends one is rejected with the replacement instead of having it silently
// dropped, and analytics records the attempt.
const AUTH_LOGIN_REMOVED_PARAMS = {
  proxy_id: "`browser.proxy.id`",
  proxy_name: "`browser.proxy.name`",
} as const;

export const REMOVED_TOOL_PARAMS = {
  manage_browsers: {
    clear_proxy: '`proxy: { mode: "default" }`',
    proxy_routes: "`network.proxy_routes`",
  },
  manage_auth_connections: AUTH_LOGIN_REMOVED_PARAMS,
  open_auth_login: AUTH_LOGIN_REMOVED_PARAMS,
  begin_auth_login: AUTH_LOGIN_REMOVED_PARAMS,
  manage_proxies: {
    country: "`config.country`",
    city: "`config.city`",
    state: "`config.state`",
    custom_host: "`config.host`",
    custom_port: "`config.port`",
    custom_username: "`config.username`",
    custom_password: "`config.password`",
  },
} as const satisfies Record<string, Readonly<Record<string, string>>>;

type RemovedParamsTool = keyof typeof REMOVED_TOOL_PARAMS;

export function removedParamMessage(
  toolName: RemovedParamsTool,
  key: string,
): string | undefined {
  const replacements: Readonly<Record<string, string>> =
    REMOVED_TOOL_PARAMS[toolName];
  return Object.prototype.hasOwnProperty.call(replacements, key)
    ? `${key} was removed; use ${replacements[key]} instead.`
    : undefined;
}

// Leaves the tool's hidden params out of its advertised JSON schema. Validation
// still uses the full schema, so calls that send them keep working.
function withoutHiddenParams<Schema extends z.ZodType>(
  toolName: string,
  schema: Schema,
): Schema {
  const hidden = new Set<string>(
    Object.prototype.hasOwnProperty.call(HIDDEN_TOOL_PARAMS, toolName)
      ? HIDDEN_TOOL_PARAMS[toolName as keyof typeof HIDDEN_TOOL_PARAMS]
      : [],
  );
  if (hidden.size === 0) return schema;
  const { jsonSchema } = schema["~standard"];
  Object.assign(schema["~standard"], {
    jsonSchema: {
      ...jsonSchema,
      input: (options: Parameters<typeof jsonSchema.input>[0]) => {
        const { properties, required, ...json } = jsonSchema.input(options);
        return {
          ...json,
          properties: Object.fromEntries(
            Object.entries(properties as Record<string, unknown>).filter(
              ([key]) => !hidden.has(key),
            ),
          ),
          ...(Array.isArray(required) && {
            required: required.filter((key) => !hidden.has(key)),
          }),
        };
      },
    },
  });
  return schema;
}

// Builds a tool input object that rejects the tool's removed params with their
// replacement and doesn't advertise its hidden params. The object is loose so a
// removed key reaches the check instead of being stripped; other unknown keys
// are still ignored.
export function toolInputObject(toolName: RemovedParamsTool) {
  return <Shape extends z.ZodRawShape>(shape: Shape) =>
    withoutHiddenParams(
      toolName,
      z.looseObject(shape).superRefine((value, ctx) => {
        for (const key of Object.keys(REMOVED_TOOL_PARAMS[toolName])) {
          const message = removedParamMessage(toolName, key);
          if (
            message &&
            (value as Record<string, unknown>)[key] !== undefined
          ) {
            ctx.addIssue({ code: "custom", path: [key], message });
          }
        }
      }),
    );
}

// A strict object that doesn't advertise the tool's hidden params.
export function strictToolInputObject(
  toolName: keyof typeof HIDDEN_TOOL_PARAMS,
) {
  return <Shape extends z.ZodRawShape>(
    shape: Shape,
    params?: Parameters<typeof z.strictObject>[1],
  ) => withoutHiddenParams(toolName, z.strictObject(shape, params));
}

export function deprecatedParamsUsed(
  params: Record<string, unknown>,
  deprecated: readonly string[],
): string[] {
  return deprecated.filter((key) => params[key] !== undefined);
}

export function deprecatedParamConflict(
  field: string,
  params: Record<string, unknown>,
  deprecated: readonly string[],
): string | undefined {
  const used = deprecatedParamsUsed(params, deprecated);
  return used.length > 0
    ? `${field} cannot be combined with ${used.join(", ")}.`
    : undefined;
}
