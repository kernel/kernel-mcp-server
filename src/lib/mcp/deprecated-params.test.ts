import { describe, expect, test } from "bun:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import {
  McpServer,
  type JsonSchemaType,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import {
  DEPRECATED_TOOL_PARAMS,
  HIDDEN_TOOL_PARAMS,
  REMOVED_TOOL_PARAMS,
  removedParamMessage,
} from "@/lib/mcp/deprecated-params";
import { connectTestMcp, toolResultText } from "@/lib/mcp/mcp-test-fixtures";
import { registerMcpCapabilities } from "@/lib/mcp/register";

const hiddenToolArgs: Record<keyof typeof HIDDEN_TOOL_PARAMS, object> = {
  manage_browsers: { action: "create" },
  manage_auth_connections: { action: "list" },
  open_auth_login: { mode: "new_login", domain: "example.com" },
  begin_auth_login: { mode: "new_login", domain: "example.com" },
};

const hiddenParamValues: Record<string, unknown> = {
  proxy_id: "proxy_1",
  disable_default_proxy: true,
  proxy_mode: "direct",
  browser_region: "us-west",
  region: "us-west",
  browser_stealth: true,
  browser_telemetry: { enabled: false },
};

describe("deprecated tool params", () => {
  test("tracked tools advertise each deprecated param unless it is hidden", async () => {
    const mcp = await connectTestMcp((server) => {
      registerMcpCapabilities(server, {
        mcpApps: true,
        vaults: true,
        search: true,
      });
    }, {});
    try {
      const { tools } = await mcp.client.listTools();
      for (const [toolName, params] of Object.entries(DEPRECATED_TOOL_PARAMS)) {
        const hidden: readonly string[] =
          HIDDEN_TOOL_PARAMS[toolName as keyof typeof HIDDEN_TOOL_PARAMS] ?? [];
        const properties = tools.find((tool) => tool.name === toolName)
          ?.inputSchema.properties as
          | Record<string, { description?: string }>
          | undefined;
        expect(
          JSON.stringify(properties),
          `${toolName} input schema`,
        ).not.toContain('"$ref"');
        for (const param of params) {
          if (hidden.includes(param)) {
            expect(properties, `${toolName}.${param}`).not.toHaveProperty(
              param,
            );
          } else {
            expect(
              properties?.[param]?.description,
              `${toolName}.${param}`,
            ).toStartWith("deprecated: ");
          }
        }
      }
    } finally {
      await mcp.close();
    }
  });

  test("advertised schemas still allow hidden params", async () => {
    const mcp = await connectTestMcp((server) => {
      registerMcpCapabilities(server, {
        mcpApps: true,
        vaults: true,
        search: true,
      });
    }, {});
    const validator = new AjvJsonSchemaValidator();
    try {
      const { tools } = await mcp.client.listTools();
      for (const [toolName, hidden] of Object.entries(HIDDEN_TOOL_PARAMS)) {
        const name = toolName as keyof typeof HIDDEN_TOOL_PARAMS;
        const tool = tools.find((candidate) => candidate.name === name);
        const validate = validator.getValidator(
          tool?.inputSchema as JsonSchemaType,
        );
        for (const param of hidden) {
          const result = validate({
            ...hiddenToolArgs[name],
            [param]: hiddenParamValues[param],
          });
          expect(result.errorMessage, `${name}.${param}`).toBeUndefined();
        }
      }
    } finally {
      await mcp.close();
    }
  });

  test("tool descriptions don't point to hidden params", async () => {
    const mcp = await connectTestMcp((server) => {
      registerMcpCapabilities(server, {
        mcpApps: true,
        vaults: true,
        search: true,
      });
    }, {});
    const descriptions = (value: unknown): string[] =>
      typeof value !== "object" || value === null
        ? []
        : Object.entries(value).flatMap(([key, child]) =>
            key === "description" && typeof child === "string"
              ? [child]
              : descriptions(child),
          );
    try {
      const { tools } = await mcp.client.listTools();
      for (const [toolName, hidden] of Object.entries(HIDDEN_TOOL_PARAMS)) {
        const tool = tools.find((candidate) => candidate.name === toolName);
        const text = descriptions(tool).join("\n");
        // region is also the name of the advertised browser.region field.
        for (const param of hidden.filter((name) => name !== "region")) {
          expect(text, `${toolName}.${param}`).not.toMatch(
            new RegExp(`\\b${param}\\b`),
          );
        }
      }
    } finally {
      await mcp.close();
    }
  });

  test("hidden params are still validated and accepted", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const schemas = new Map<string, StandardSchemaWithJSON>();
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
      if (config.inputSchema) schemas.set(name, config.inputSchema);
      return registerTool(name, config, ...rest);
    }) as McpServer["registerTool"];
    registerMcpCapabilities(server, {
      mcpApps: true,
      vaults: true,
      search: true,
    });

    for (const [toolName, hidden] of Object.entries(HIDDEN_TOOL_PARAMS)) {
      const name = toolName as keyof typeof HIDDEN_TOOL_PARAMS;
      const schema = schemas.get(name)!;
      for (const param of hidden) {
        expect(hiddenParamValues, `${name}.${param}`).toHaveProperty(param);
        const validate = async (value: unknown) =>
          await schema["~standard"].validate({
            ...hiddenToolArgs[name],
            [param]: value,
          });
        const valid = await validate(hiddenParamValues[param]);
        expect(valid.issues, `${name}.${param}`).toBeUndefined();
        const invalid = await validate(5);
        expect(invalid.issues?.[0]?.path, `${name}.${param}`).toEqual([param]);
      }
    }
  });

  test("removed params are not advertised and fail with their replacement", async () => {
    const mcp = await connectTestMcp((server) => {
      registerMcpCapabilities(server, {
        mcpApps: true,
        vaults: true,
        search: true,
      });
    }, {});
    const validArgs: Record<keyof typeof REMOVED_TOOL_PARAMS, object> = {
      manage_browsers: { action: "create" },
      manage_auth_connections: { action: "list" },
      open_auth_login: { mode: "new_login", domain: "example.com" },
      begin_auth_login: { mode: "new_login", domain: "example.com" },
      manage_proxies: { action: "create", type: "isp" },
    };
    try {
      const { tools } = await mcp.client.listTools();
      for (const [toolName, removed] of Object.entries(REMOVED_TOOL_PARAMS)) {
        const name = toolName as keyof typeof REMOVED_TOOL_PARAMS;
        const properties = tools.find((tool) => tool.name === name)?.inputSchema
          .properties;
        for (const param of Object.keys(removed)) {
          expect(properties, `${name} input schema`).not.toHaveProperty(param);
          const result = await mcp.client.callTool({
            name,
            arguments: { ...validArgs[name], [param]: "removed" },
          });
          expect(result.isError, `${name}.${param}`).toBe(true);
          expect(toolResultText(result)).toContain(
            removedParamMessage(name, param)!,
          );
        }
      }
    } finally {
      await mcp.close();
    }
  });
});
