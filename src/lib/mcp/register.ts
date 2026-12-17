import type { McpServer } from "@modelcontextprotocol/server";
import {
  defaultMcpDependencies,
  type McpDependencies,
} from "@/lib/mcp/dependencies";
import { hideDeprecatedParams } from "@/lib/mcp/deprecated-params";
import { registerKernelPrompts } from "@/lib/mcp/prompts";
import { registerSkills } from "@/lib/mcp/skills";
import { registerAPIKeyCapabilities } from "@/lib/mcp/tools/api-keys";
import { registerAppCapabilities } from "@/lib/mcp/tools/apps";
import { registerAuditLogTools } from "@/lib/mcp/tools/audit-logs";
import { registerAuthConnectionTools } from "@/lib/mcp/tools/auth-connections";
import { registerAuthLoginApp } from "@/lib/mcp/tools/auth-login-app";
import { registerBrowserFileTools } from "@/lib/mcp/tools/browser-files";
import { registerBrowserPoolCapabilities } from "@/lib/mcp/tools/browser-pools";
import { registerBrowserCurlTool } from "@/lib/mcp/tools/browser-curl";
import { registerBrowserReplTool } from "@/lib/mcp/tools/browser-repl";
import { registerBrowserCapabilities } from "@/lib/mcp/tools/browsers";
import { registerComputerActionTool } from "@/lib/mcp/tools/computer-action";
import { registerConfigRegistryTools } from "@/lib/mcp/tools/config-registry";
import { registerConnectionContextTool } from "@/lib/mcp/tools/connection-context";
import { registerCredentialProviderTools } from "@/lib/mcp/tools/credential-providers";
import { registerCredentialTools } from "@/lib/mcp/tools/credentials";
import { registerDocsTools } from "@/lib/mcp/tools/docs";
import { registerExtensionTools } from "@/lib/mcp/tools/extensions";
import { registerPlaywrightTool } from "@/lib/mcp/tools/playwright";
import { registerProfileCapabilities } from "@/lib/mcp/tools/profiles";
import { registerProjectCapabilities } from "@/lib/mcp/tools/projects";
import { registerProxyTools } from "@/lib/mcp/tools/proxies";
import { registerReplayTools } from "@/lib/mcp/tools/replays";
import { registerSearchTools } from "@/lib/mcp/tools/search";
import { registerShellTool } from "@/lib/mcp/tools/shell";
import { registerTaskCapabilities } from "@/lib/mcp/tools/tasks";
import { registerTelemetryDestinationTools } from "@/lib/mcp/tools/telemetry-destinations";
import { registerWebMcpTool } from "@/lib/mcp/tools/webmcp";
import { registerVaultCapabilities } from "@/lib/mcp/tools/vaults";
import { registerWorkloadIdentityCapabilities } from "@/lib/mcp/tools/workload-identity";
type McpToolOptions = McpDependencies;
type McpRegistrationOptions = {
  mcpApps?: boolean;
  vaults?: boolean;
  search?: boolean;
  // The actions a Kernel-issued credential names. Toolsets it cannot use at
  // all are left out. Undefined means the credential names none (an API key,
  // or a token that holds its whole grant), and every toolset is listed.
  permissions?: readonly string[];
  dependencies?: McpDependencies;
};
type RegisterMcpToolset = (server: McpServer, options: McpToolOptions) => void;

function registerManagedAuthCapabilities(server: McpServer) {
  registerAuthConnectionTools(server);
}

const mcpToolRegistrations = [
  ["profiles", registerProfileCapabilities],
  ["tasks", registerTaskCapabilities],
  ["docs", registerDocsTools],
  ["browsers", registerBrowserCapabilities],
  ["projects", registerProjectCapabilities],
  ["api_keys", registerAPIKeyCapabilities],
  ["audit_logs", registerAuditLogTools],
  ["workload_identity", registerWorkloadIdentityCapabilities],
  ["browser_pools", registerBrowserPoolCapabilities],
  ["telemetry_destinations", registerTelemetryDestinationTools],
  ["config_registry", registerConfigRegistryTools],
  ["browser_curl", registerBrowserCurlTool],
  ["browser_files", registerBrowserFileTools],
  ["proxies", registerProxyTools],
  ["extensions", registerExtensionTools],
  ["apps", registerAppCapabilities],
  ["computer", registerComputerActionTool],
  ["shell", registerShellTool],
  ["playwright", registerPlaywrightTool],
  ["repl", registerBrowserReplTool],
  ["webmcp", registerWebMcpTool],
  ["replays", registerReplayTools],
  ["auth_connections", registerManagedAuthCapabilities],
  ["credentials", registerCredentialTools],
  ["credential_providers", registerCredentialProviderTools],
  ["vaults", registerVaultCapabilities],
  ["search", registerSearchTools],
] as const satisfies readonly (readonly [string, RegisterMcpToolset])[];

type McpToolset = (typeof mcpToolRegistrations)[number][0];

// The KERNEL API resource kinds the toolsets act on; an action is named
// "<kind>:<verb>".
type McpResourceKind =
  | "auth_connections"
  | "browser_pools"
  | "browsers"
  | "config_registry"
  | "credential_providers"
  | "credentials"
  | "deployments"
  | "extensions"
  | "invocations"
  | "organizations"
  | "profiles"
  | "projects"
  | "proxies"
  | "searches"
  | "tasks"
  | "vault_provider_configs"
  | "vaults";

// What a credential that names its actions needs for each toolset to be
// listed: any action on one of the listed resource kinds, nothing ("any"), or
// a permission no such credential can hold ("never"). The API still
// authorizes every call.
const mcpToolsetRequirements: Record<
  McpToolset,
  readonly McpResourceKind[] | "any" | "never"
> = {
  profiles: ["profiles"],
  tasks: ["tasks"],
  docs: "any",
  browsers: ["browsers"],
  projects: ["projects", "organizations"],
  api_keys: "never",
  audit_logs: "never",
  workload_identity: "never",
  browser_pools: ["browser_pools"],
  telemetry_destinations: ["browsers", "browser_pools", "auth_connections"],
  config_registry: ["config_registry"],
  browser_curl: ["browsers"],
  browser_files: ["browsers"],
  proxies: ["proxies"],
  extensions: ["extensions"],
  apps: ["deployments", "invocations"],
  computer: ["browsers"],
  shell: ["browsers"],
  playwright: ["browsers"],
  repl: ["browsers"],
  webmcp: ["browsers"],
  replays: ["browsers"],
  auth_connections: ["auth_connections"],
  credentials: ["credentials"],
  credential_providers: ["credential_providers"],
  vaults: ["vaults", "vault_provider_configs"],
  search: ["searches"],
};

function toolsetPermitted(
  permissions: readonly string[] | undefined,
  toolset: McpToolset,
) {
  const required = mcpToolsetRequirements[toolset];
  if (permissions === undefined || required === "any") return true;
  if (required === "never") return false;
  const kinds: readonly string[] = required;
  return permissions.some((action) => kinds.includes(action.split(":")[0]));
}

const mcpToolsets = mcpToolRegistrations.map(([toolset]) => toolset);
const mcpToolsetSet: ReadonlySet<string> = new Set(mcpToolsets);

const standaloneToolsetAliases: Partial<Record<string, McpToolset>> = {
  computer_action: "computer",
  search_docs: "docs",
  web_search: "search",
  list_audit_logs: "audit_logs",
  audit_log_export_destinations: "audit_logs",
  execute_playwright_code: "playwright",
  manage_playwright_executors: "playwright",
  browser_repl: "repl",
  exec_command: "shell",
  browser_utilities: "browser_curl",
  browser_fs: "browser_files",
  manage_browser_files: "browser_files",
  open_auth_login: "auth_connections",
};

function isMcpToolset(value: string): value is McpToolset {
  return mcpToolsetSet.has(value);
}

function resolveMcpToolset(token: string): McpToolset | undefined {
  if (isMcpToolset(token)) return token;
  return standaloneToolsetAliases[token];
}

function normalizeMcpToolset(value: string): McpToolset | undefined {
  const token = value.trim().toLowerCase().replace(/-/g, "_");
  const toolset = resolveMcpToolset(token);
  if (toolset) return toolset;

  const managePrefix = "manage_";
  if (token.startsWith(managePrefix)) {
    return resolveMcpToolset(token.slice(managePrefix.length));
  }

  return undefined;
}

function enabledMcpToolsetsFromEnv() {
  const raw = process.env.KERNEL_MCP_ENABLED_TOOLSETS;
  if (!raw?.trim()) return undefined;

  const enabled = new Set<McpToolset>();
  const unknown: string[] = [];
  for (const value of raw.split(/[,\s]+/)) {
    const token = value.trim().toLowerCase();
    if (!token || token === "none") continue;
    if (token === "all") return new Set<McpToolset>(mcpToolsets);

    const toolset = normalizeMcpToolset(token);
    if (toolset) {
      enabled.add(toolset);
    } else {
      unknown.push(value);
    }
  }

  if (unknown.length > 0) {
    throw new Error(
      `Unknown KERNEL_MCP_ENABLED_TOOLSETS value(s): ${unknown.join(", ")}. Supported toolsets: ${mcpToolsets.join(", ")}.`,
    );
  }
  return enabled;
}

function disabledMcpToolsetsFromEnv() {
  const raw = process.env.KERNEL_MCP_DISABLED_TOOLSETS;
  if (!raw?.trim()) return new Set<McpToolset>();

  const disabled = new Set<McpToolset>();
  let disableAll = false;
  const unknown: string[] = [];

  for (const value of raw.split(/[,\s]+/)) {
    const token = value.trim().toLowerCase();
    if (!token || token === "none") continue;
    if (token === "all") {
      disableAll = true;
      continue;
    }

    const toolset = normalizeMcpToolset(token);
    if (toolset) {
      disabled.add(toolset);
    } else {
      unknown.push(value);
    }
  }

  if (unknown.length > 0) {
    throw new Error(
      `Unknown KERNEL_MCP_DISABLED_TOOLSETS value(s): ${unknown.join(", ")}. Supported toolsets: ${mcpToolsets.join(", ")}.`,
    );
  }

  if (disableAll) return new Set<McpToolset>(mcpToolsets);

  return disabled;
}

function toolsetEnabled(
  enabledToolsets: Set<McpToolset> | undefined,
  disabledToolsets: Set<McpToolset>,
  toolset: McpToolset,
) {
  return (
    (enabledToolsets === undefined || enabledToolsets.has(toolset)) &&
    !disabledToolsets.has(toolset)
  );
}

export function mcpToolsetEnabledByConfig(toolset: McpToolset) {
  return toolsetEnabled(
    enabledMcpToolsetsFromEnv(),
    disabledMcpToolsetsFromEnv(),
    toolset,
  );
}

export function registerMcpCapabilities(
  server: McpServer,
  {
    mcpApps = false,
    vaults = false,
    search = false,
    permissions,
    dependencies = defaultMcpDependencies,
  }: McpRegistrationOptions = {},
) {
  const enabledToolsets = enabledMcpToolsetsFromEnv();
  const disabledToolsets = disabledMcpToolsetsFromEnv();

  hideDeprecatedParams(server);
  registerKernelPrompts(server);
  registerSkills(server);
  // Connection metadata remains available so clients can select the correct
  // project target even when other toolsets are disabled.
  registerConnectionContextTool(server);

  for (const [toolset, registerToolset] of mcpToolRegistrations) {
    if (
      (toolset !== "vaults" || vaults) &&
      (toolset !== "search" || search) &&
      toolsetEnabled(enabledToolsets, disabledToolsets, toolset) &&
      toolsetPermitted(permissions, toolset)
    ) {
      registerToolset(server, dependencies);
    }
  }

  // Managed Auth remains fully programmatic for every client. MCP Apps support
  // adds one interactive launcher (plus its app-only implementation tools and
  // resource) without replacing or narrowing manage_auth_connections.
  if (
    mcpApps &&
    toolsetEnabled(enabledToolsets, disabledToolsets, "auth_connections") &&
    toolsetPermitted(permissions, "auth_connections")
  ) {
    registerAuthLoginApp(server);
  }
}
