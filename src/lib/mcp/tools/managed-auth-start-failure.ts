import type { AuthInfo } from "@modelcontextprotocol/server";
import { mcpAppsAuthSubject } from "@/lib/mcp-apps-marker";
import { connectionContextFromAuthInfo } from "@/lib/mcp/project-selection";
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
  reason: string,
): Promise<void> {
  try {
    await setAuthLoginFailure(
      attemptKey(selector),
      reason,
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

// Reads the reason, at most until the store fails once, so an outage cannot
// slow every poll of a wait.
export function newLoginFailureReader(selector: NewLoginSelector) {
  let available = true;
  return async (): Promise<string | null> => {
    if (!available) return null;
    try {
      return await getAuthLoginFailure(attemptKey(selector));
    } catch (error) {
      available = false;
      console.error("could not read managed-auth start failure:", error);
      return null;
    }
  };
}
