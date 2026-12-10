import type {
  McpServer,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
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
export const BROWSER_PROXY_LEGACY_PARAMS = [
  "proxy_id",
  "disable_default_proxy",
] as const;
export const POOL_PROXY_LEGACY_PARAMS = ["proxy_id"] as const;

export const DEPRECATED_TOOL_PARAMS = {
  manage_browsers: [
    ...BROWSER_PROXY_LEGACY_PARAMS,
    "captcha_solver",
    "captcha_solver_enabled",
  ],
  manage_browser_pools: [...POOL_PROXY_LEGACY_PARAMS, "captcha_solver"],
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
  manage_browsers: BROWSER_PROXY_LEGACY_PARAMS,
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
    clear_proxy: '`proxy: { mode: "auto" }`',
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

// Builds a tool input object that rejects the tool's removed params with their
// replacement. The object is loose so a removed key reaches the check instead of
// being stripped; other unknown keys are still ignored.
export function objectRejectingRemovedParams(toolName: RemovedParamsTool) {
  return <Shape extends z.ZodRawShape>(shape: Shape) =>
    z.looseObject(shape).superRefine((value, ctx) => {
      for (const key of Object.keys(REMOVED_TOOL_PARAMS[toolName])) {
        const message = removedParamMessage(toolName, key);
        if (message && (value as Record<string, unknown>)[key] !== undefined) {
          ctx.addIssue({ code: "custom", path: [key], message });
        }
      }
    });
}

// Leaves each tool's hidden params out of its advertised JSON schema. Calls are
// still validated against the full schema, so a hidden param keeps working. The
// advertised schema also drops additionalProperties: false, so clients that check
// arguments against it don't reject a hidden param; the tool still rejects
// unknown keys itself.
export function hideDeprecatedParams(server: McpServer) {
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: { inputSchema?: StandardSchemaWithJSON },
    ...rest: unknown[]
  ) => unknown;
  server.registerTool = ((
    name: string,
    config: { inputSchema?: StandardSchemaWithJSON },
    ...rest: unknown[]
  ) => {
    const hidden: readonly string[] = Object.prototype.hasOwnProperty.call(
      HIDDEN_TOOL_PARAMS,
      name,
    )
      ? HIDDEN_TOOL_PARAMS[name as keyof typeof HIDDEN_TOOL_PARAMS]
      : [];
    const schema = config.inputSchema;
    if (hidden.length === 0 || !schema) {
      return registerTool(name, config, ...rest);
    }
    const { jsonSchema } = schema["~standard"];
    return registerTool(
      name,
      {
        ...config,
        inputSchema: {
          "~standard": {
            ...schema["~standard"],
            jsonSchema: {
              ...jsonSchema,
              input: (options: Parameters<typeof jsonSchema.input>[0]) => {
                const { properties, additionalProperties, ...json } =
                  jsonSchema.input(options);
                return {
                  ...json,
                  ...(additionalProperties !== false && {
                    additionalProperties,
                  }),
                  properties: Object.fromEntries(
                    Object.entries(
                      properties as Record<string, unknown>,
                    ).filter(([key]) => !hidden.includes(key)),
                  ),
                };
              },
            },
          },
        },
      },
      ...rest,
    );
  }) as McpServer["registerTool"];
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
