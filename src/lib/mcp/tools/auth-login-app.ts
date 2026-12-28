import { APIError } from "@onkernel/sdk";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { browserChallengeHandlingSchema } from "@/lib/mcp/browser-config";
import { MANAGED_AUTH_APP_HTML } from "@/lib/mcp/apps/generated/managed-auth-app";
import { mcpAppsAuthSubject } from "@/lib/mcp-apps-marker";
import { managedAuthCreateBlocked } from "@/lib/mcp/entitlements";
import { createKernelClient } from "@/lib/mcp/kernel-client";
import { mcpServerOrigin } from "@/lib/oauth-discovery";
import {
  initializeDeclaresMcpApps,
  mcpAppsGateError,
  mcpTransportSessionId,
} from "@/lib/mcp/tools/mcp-apps-gate";
import {
  AuthLoginStartError,
  MANAGED_AUTH_CREATE_NOT_ENABLED,
  SIGN_IN_WITH_VAULT,
  beginAuthLogin,
  type AuthLoginInput,
  hasLiveAuthFlow,
  issueAuthWaitCheckpoint,
  toSafeAuthConnection,
  validateAuthLoginInput,
} from "@/lib/mcp/tools/managed-auth-state";
import {
  clearNewLoginFailure,
  recordNewLoginFailure,
} from "@/lib/mcp/tools/managed-auth-start-failure";
import { managedAuthBrowserTelemetrySchema } from "@/lib/mcp/tools/managed-auth-telemetry";
import {
  apiErrorCode,
  errorResponse,
  throwToolError,
} from "@/lib/mcp/responses";
import { scopeChallengeOf } from "@/lib/scope-challenge";
import {
  DEPRECATED_TOOL_PARAMS,
  deprecatedParamConflict,
  objectRejectingRemovedParams,
} from "@/lib/mcp/deprecated-params";
import { proxyConfigSchema } from "@/lib/mcp/proxy-config";
import {
  projectForOperation,
  projectSelectionInputSchema,
} from "@/lib/mcp/project-selection";

type AuthLoginParams = z.infer<ReturnType<typeof authLoginInputSchema>>;

export { initializeDeclaresMcpApps };

const MCP_APPS_GATE_DENIED_MESSAGE =
  "this tool is only available to the secure KERNEL login app on mcp apps-capable hosts and cannot be called by the model. clients without mcp apps can use manage_auth_connections create/login/get/submit/wait.";

export const MANAGED_AUTH_RESOURCE_URI =
  "ui://kernel/managed-auth-login-v10.html";
export const MANAGED_AUTH_MIME_TYPE = "text/html;profile=mcp-app";

export function managedAuthResourceMeta() {
  return {
    ui: {
      prefersBorder: true,
      csp: {
        connectDomains: [mcpServerOrigin()],
      },
    },
  };
}

const authLoginInputSchema = (
  toolName: "open_auth_login" | "begin_auth_login",
) =>
  objectRejectingRemovedParams(toolName)({
    ...projectSelectionInputSchema(),
    mode: z.enum(["new_login", "reauth"]),
    connection_id: z.string().min(1).optional(),
    domain: z.string().optional(),
    profile_name: z.string().optional(),
    save_credentials: z.boolean().optional(),
    record_session: z
      .boolean()
      .describe(
        "record replay video for this login and make it the connection default for new connections. defaults to true in the secure app.",
      )
      .default(true),
    browser: z
      .object({
        challenge_handling: browserChallengeHandlingSchema
          .describe(
            "automatic handling of challenges such as captchas for authorized logins. supplying it alone suppresses the legacy site-compatibility default. enabling it keeps direct egress; turning it off switches KERNEL's default compatibility proxy to direct egress. omit on reauth to inherit.",
          )
          .optional(),
        proxy: proxyConfigSchema()
          .describe(
            "egress with exactly one of mode, id, or name. omit for egress based on the compatibility settings on a new connection or to inherit on reauth.",
          )
          .optional(),
        region: z
          .enum(["us-east", "us-west", "eu-west", "ap-southeast"])
          .describe("region for the login browser session.")
          .optional(),
        stealth: z
          .boolean()
          .describe(
            "deprecated: use browser.challenge_handling and browser.proxy instead. on a new connection, enables challenge handling and KERNEL's default compatibility proxy unless proxy is set; defaults to true when neither this flag nor challenge_handling is set. it does not change an existing proxy, and cannot combine with challenge_handling.enabled=false.",
          )
          .optional(),
        telemetry: managedAuthBrowserTelemetrySchema
          .describe(
            "defaults to { enabled: true }, which captures the operational categories (control, connection, system, captcha).",
          )
          .optional(),
      })
      .describe(
        "browser settings for this login. they become the connection defaults for a new login or override them for this reauth.",
      )
      .optional(),
    browser_telemetry: managedAuthBrowserTelemetrySchema
      .describe(
        "deprecated: use `browser.telemetry` instead. browser telemetry for this login and the connection default for new connections. defaults to { enabled: true }, which captures the operational categories (control, connection, system, captcha).",
      )
      .optional(),
    region: z
      .enum(["us-east", "us-west", "eu-west", "ap-southeast"])
      .describe(
        "deprecated: use `browser.region` instead. region for the login browser session. sets the connection default for a new login or overrides it for this reauth.",
      )
      .optional(),
  });

function waitAction(
  connectionId: string,
  flowCheckpoint: string,
  waitSeconds: number,
  project?: string,
) {
  return {
    tool: "manage_auth_connections" as const,
    arguments: {
      action: "wait" as const,
      id: connectionId,
      flow_checkpoint: flowCheckpoint,
      wait_seconds: waitSeconds,
      ...(project && { project }),
    },
  };
}

function browserParamConflict(params: AuthLoginParams) {
  return params.browser
    ? deprecatedParamConflict(
        "browser",
        params,
        DEPRECATED_TOOL_PARAMS.open_auth_login,
      )
    : undefined;
}

function inputFromParams(params: AuthLoginParams): AuthLoginInput {
  const { browser } = params;
  const telemetry = browser ? browser.telemetry : params.browser_telemetry;
  const region = browser ? browser.region : params.region;
  const stealth = browser?.stealth;
  const proxy = browser?.proxy;
  return {
    mode: params.mode,
    ...(params.connection_id && { connection_id: params.connection_id }),
    ...(params.domain && { domain: params.domain }),
    ...(params.profile_name && { profile_name: params.profile_name }),
    ...(params.save_credentials !== undefined && {
      save_credentials: params.save_credentials,
    }),
    record_session: params.record_session ?? true,
    browser_telemetry: telemetry ?? { enabled: true },
    ...(region && { region }),
    ...(browser?.challenge_handling !== undefined && {
      challenge_handling: browser.challenge_handling,
    }),
    ...(stealth !== undefined && { stealth }),
    ...(proxy && { proxy }),
  };
}

const SCOPE_CHALLENGE_MESSAGE =
  "managed authentication needs a permission this connection lacks.";

// A refusal signing in again can fix keeps the API error, so the tool result
// carries its challenge (see returnScopeChallenges) instead of retry text.
function throwIfScopeChallenged(tool: string, mode: string, error: unknown) {
  if (scopeChallengeOf(error)) {
    throwToolError(tool, mode, error, undefined, SCOPE_CHALLENGE_MESSAGE);
  }
}

// A denial without a challenge is one that signing in again cannot fix.
function permissionError(error: unknown): AuthLoginStartError | null {
  return error instanceof APIError &&
    apiErrorCode(error) === "insufficient_scope" &&
    !scopeChallengeOf(error)
    ? new AuthLoginStartError(
        "this mcp connection doesn't have permission to start this login. close the panel and sign in with a credential from your vault instead.",
        "insufficient_scope",
      )
    : null;
}

export function registerAuthLoginApp(server: McpServer) {
  const resourceMeta = managedAuthResourceMeta();

  server.registerResource(
    "kernel-managed-auth-login",
    MANAGED_AUTH_RESOURCE_URI,
    {
      title: "KERNEL managed authentication",
      description:
        "secure interactive KERNEL login panel. credentials and mfa stay inside the panel and never enter the mcp conversation.",
      mimeType: MANAGED_AUTH_MIME_TYPE,
      _meta: resourceMeta,
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.toString(),
          mimeType: MANAGED_AUTH_MIME_TYPE,
          text: MANAGED_AUTH_APP_HTML,
          _meta: resourceMeta,
        },
      ],
    }),
  );

  server.registerTool(
    "open_auth_login",
    {
      title: "open secure hosted login",
      description:
        'open KERNEL\'s secure interactive login panel so the user can enter credentials and mfa without exposing them to the conversation. this creates a hosted login agent connection, the older flow. default to fill from vault; see manage_auth_connections for when to create a connection. use this when a user directly asks to log in/sign in, or after a protected browser task discovers authentication is needed and the user consents. a direct request to log in is already consent; do not ask again. first list manage_auth_connections for the exact domain across all pages. reuse an authenticated connection, ask the user to choose only when multiple relevant accounts exist, or call this tool with mode="reauth" and connection_id for an existing connection that needs authentication. for a new connection, call with mode="new_login", domain, and a concise stable profile_name derived from the service (for example "hacker-news") unless the user supplied one; do not ask solely for a profile name. replay recording and default operational browser telemetry are enabled unless explicitly disabled with record_session=false or browser.telemetry={enabled:false}. this launcher never creates or starts a flow—the app does that only after the user clicks continue. immediately follow the returned next_action, repeat its read-only wait while pending, then resume the original task using the authenticated profile_name. never ask for passwords, credentials, otps, or mfa values in chat.',
      inputSchema: authLoginInputSchema("open_auth_login"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: {
          resourceUri: MANAGED_AUTH_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "ui/resourceUri": MANAGED_AUTH_RESOURCE_URI,
      },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const project = projectForOperation(ctx.http.authInfo, params);
      const conflict = browserParamConflict(params);
      if (conflict) return errorResponse(`error: ${conflict}`);
      const input = inputFromParams(params);
      const validationError = validateAuthLoginInput(input);
      if (validationError) return errorResponse(`error: ${validationError}`);
      const client = createKernelClient(ctx.http.authInfo.token, project);

      if (input.mode === "new_login") {
        if (await managedAuthCreateBlocked(client)) {
          return errorResponse(
            `error: this organization can't create hosted login agent connections [code: ${MANAGED_AUTH_CREATE_NOT_ENABLED}]. do not retry or wait for a login. ${SIGN_IN_WITH_VAULT}`,
          );
        }
        await clearNewLoginFailure({
          authInfo: ctx.http.authInfo,
          project,
          domain: input.domain!,
          profileName: input.profile_name!,
        });
      }

      try {
        const reauthConnection =
          input.mode === "reauth"
            ? toSafeAuthConnection(
                await client.auth.connections.retrieve(input.connection_id!),
              )
            : null;
        const connection = reauthConnection ?? {
          domain: input.domain!,
          profile_name: input.profile_name!,
        };
        const nextAction = reauthConnection
          ? waitAction(
              reauthConnection.id,
              await issueAuthWaitCheckpoint(
                client,
                reauthConnection.id,
                hasLiveAuthFlow(reauthConnection) ? "event" : "after",
              ),
              25,
              project,
            )
          : {
              tool: "manage_auth_connections" as const,
              arguments: {
                action: "wait" as const,
                domain_filter: input.domain!,
                profile_name: input.profile_name!,
                wait_seconds: 25,
                ...(project && { project }),
              },
            };
        const waitArguments = nextAction.arguments;
        return {
          content: [
            {
              type: "text" as const,
              text: `a secure KERNEL login panel was requested. do not claim that it rendered or that authentication succeeded. never ask for credentials in conversation. immediately call manage_auth_connections with ${JSON.stringify(waitArguments)}. while it returns state=pending, call it again with the same arguments instead of asking the user to report completion. continue the pending task only after it returns state=authenticated.`,
            },
          ],
          structuredContent: {
            kind: "kernel.managed_auth.launcher",
            version: 1,
            mode: input.mode,
            connection,
            next_action: nextAction,
          },
        };
      } catch (error) {
        throwIfScopeChallenged("open_auth_login", input.mode, error);
        return errorResponse(
          error instanceof AuthLoginStartError
            ? error.safeMessage
            : "managed authentication could not be prepared. retry the secure login flow.",
        );
      }
    },
  );

  server.registerTool(
    "begin_auth_login",
    {
      title: "begin secure managed authentication (app-only)",
      description:
        "start or resume the secure managed-auth flow after the app user clicks continue.",
      inputSchema: authLoginInputSchema("begin_auth_login"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async (params, ctx) => {
      if (!ctx.http?.authInfo) throw new Error("authentication required");
      const authExtra = ctx.http.authInfo.extra as
        | { userId?: unknown }
        | undefined;
      const authSubject = mcpAppsAuthSubject({
        token: ctx.http.authInfo.token,
        userId: typeof authExtra?.userId === "string" ? authExtra.userId : null,
      });
      const gateError = await mcpAppsGateError(
        server,
        authSubject,
        mcpTransportSessionId(ctx.http?.req?.headers),
        MCP_APPS_GATE_DENIED_MESSAGE,
        ctx,
      );
      if (gateError) return errorResponse(gateError);
      const project = projectForOperation(ctx.http.authInfo, params);
      const conflict = browserParamConflict(params);
      if (conflict) return errorResponse(`error: ${conflict}`);
      const input = inputFromParams(params);
      const validationError = validateAuthLoginInput(input);
      if (validationError) return errorResponse(`error: ${validationError}`);
      const client = createKernelClient(ctx.http.authInfo.token, project);

      try {
        const result = await beginAuthLogin(client, input);
        const appPrivate = {
          ...(result.handoff_code && {
            handoff_code: result.handoff_code,
          }),
          ...(result.hosted_url && { hosted_url: result.hosted_url }),
          relay_base_url: `${mcpServerOrigin()}/managed-auth-proxy`,
        };
        return {
          content: [
            {
              type: "text" as const,
              text: "secure managed authentication is ready.",
            },
          ],
          structuredContent: {
            kind: "kernel.managed_auth.begin",
            version: 1,
            state: result.state,
            connection: result.connection,
            started_new_flow: result.started_new_flow,
            resume_id: result.resume_id,
            // The App forwards this exact server-issued wait action. It does
            // not infer flow identity or terminal state in the browser.
            ...(result.flow_checkpoint && {
              next_action: waitAction(
                result.connection.id,
                result.flow_checkpoint,
                5,
                project,
              ),
            }),
            // Execution is gated on the client's MCP Apps capability, so
            // this result only reaches hosts that deliver visibility:["app"]
            // tool results to the View rather than the model. The
            // structuredContent duplicate exists because Claude may omit
            // tool-result _meta.
            app_private: appPrivate,
          },
          _meta: {
            auth_login: appPrivate,
          },
        };
      } catch (error) {
        const startError =
          error instanceof AuthLoginStartError ? error : permissionError(error);
        const message =
          startError?.safeMessage ??
          "managed authentication could not start. close the panel and retry.";
        if (input.mode === "new_login") {
          await recordNewLoginFailure(
            {
              authInfo: ctx.http.authInfo,
              project,
              domain: input.domain!,
              profileName: input.profile_name!,
            },
            {
              message: scopeChallengeOf(error)
                ? `${SCOPE_CHALLENGE_MESSAGE} the user can grant it by reconnecting this mcp server.`
                : message,
              ...(startError?.code && { code: startError.code }),
            },
          );
        }
        throwIfScopeChallenged("begin_auth_login", input.mode, error);
        return errorResponse(message);
      }
    },
  );
}
