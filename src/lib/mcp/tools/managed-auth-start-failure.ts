import type { AuthInfo } from "@modelcontextprotocol/server";
import { mcpAppsAuthSubject } from "@/lib/mcp-apps-marker";
import { connectionContextFromAuthInfo } from "@/lib/mcp/project-selection";
import type { AuthLoginStartFailure } from "@/lib/mcp/tools/managed-auth-state";
import {
  clearAuthLoginFailure,
  getAuthLoginFailure,
  setAuthLoginFailure,
} from "@/lib/redis";

// Only the App sees begin_auth_login fail, and a rejected new login leaves no
// connection for the agent's wait to observe. The reason is kept here between
// the two calls.
const FAILURE_TTL_SECONDS = 10 * 60;

export interface NewLoginSelector {
  authInfo: AuthInfo;
  project?: string;
  domain: string;
  profileName: string;
}

function attemptKey({
  authInfo,
  project,
  domain,
  profileName,
}: NewLoginSelector): string {
  const userId = authInfo.extra?.userId;
  return JSON.stringify([
    mcpAppsAuthSubject({
      token: authInfo.token,
      userId: typeof userId === "string" ? userId : null,
    }),
    connectionContextFromAuthInfo(authInfo).scope.organizationId,
    project ?? null,
    domain,
    profileName,
  ]);
}

export async function recordNewLoginFailure(
  selector: NewLoginSelector,
  failure: AuthLoginStartFailure,
): Promise<void> {
  try {
    await setAuthLoginFailure(
      attemptKey(selector),
      JSON.stringify(failure),
      FAILURE_TTL_SECONDS,
    );
  } catch (error) {
    console.error("could not record managed-auth start failure:", error);
  }
}

export async function clearNewLoginFailure(
  selector: NewLoginSelector,
): Promise<void> {
  try {
    await clearAuthLoginFailure(attemptKey(selector));
  } catch (error) {
    console.error("could not clear managed-auth start failure:", error);
  }
}

// Reads the failure, at most until the store fails once, so an outage cannot
// slow every poll of a wait.
export function newLoginFailureReader(selector: NewLoginSelector) {
  let available = true;
  return async (): Promise<AuthLoginStartFailure | null> => {
    if (!available) return null;
    try {
      const failure = await getAuthLoginFailure(attemptKey(selector));
      return failure ? (JSON.parse(failure) as AuthLoginStartFailure) : null;
    } catch (error) {
      available = false;
      console.error("could not read managed-auth start failure:", error);
      return null;
    }
  };
}
