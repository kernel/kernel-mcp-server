import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "@onkernel/sdk";
import { scopeChallengeOf, type ScopeChallenge } from "@/lib/scope-challenge";

type PaginatedPage<T> = {
  getPaginatedItems(): T[];
  has_more?: boolean | null;
  next_offset?: number | null;
  next_page_token?: string | null;
};

type JsonItemsResponseOptions<T, U = T> = {
  mapItem?: (item: T) => U;
  note?: string;
};

type PaginatedJsonResponseOptions<T, U = T> = JsonItemsResponseOptions<T, U> & {
  emptyText?: string;
};

type ItemsJsonResponseOptions<T, U = T> = JsonItemsResponseOptions<T, U> & {
  emptyText?: string;
  has_more?: boolean | null;
  next_offset?: number | null;
  next_page_token?: string | null;
};

export function textResponse(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function jsonResponse(value: unknown) {
  return textResponse(JSON.stringify(value) ?? String(value));
}

export function itemsJsonResponse<T, U = T>(
  items: T[],
  options: ItemsJsonResponseOptions<T, U> = {},
) {
  // Keep the response shape uniform JSON for every list outcome. When empty,
  // surface emptyText as a `note` (e.g. setup guidance) rather than swapping to
  // a plain-text body, so agents always get { items, has_more, next_offset }.
  // Lists paged by token return next_page_token instead of next_offset.
  const note =
    items.length === 0 ? (options.emptyText ?? options.note) : options.note;

  return jsonResponse({
    items: options.mapItem ? items.map(options.mapItem) : items,
    has_more: options.has_more,
    next_offset: options.next_offset,
    next_page_token: options.next_page_token,
    ...(note && { note }),
  });
}

export function paginatedJsonResponse<T, U = T>(
  page: PaginatedPage<T>,
  options: PaginatedJsonResponseOptions<T, U> = {},
) {
  return itemsJsonResponse(page.getPaginatedItems(), {
    ...options,
    has_more: page.has_more,
    next_offset: page.next_offset,
    next_page_token: page.next_page_token,
  });
}

export function errorResponse(text: string) {
  return { ...textResponse(text), isError: true as const };
}

// Rejects inputs the current action does not read, so a misplaced field fails
// instead of being silently ignored. Call it from each action's branch with the
// fields that branch forwards.
export function rejectUnusedFields(
  action: string,
  params: Record<string, unknown>,
  used: readonly string[],
) {
  const unused = Object.entries(params)
    .filter(([key, value]) => value !== undefined && !used.includes(key))
    .map(([key]) => key);
  if (unused.length === 0) return undefined;
  return errorResponse(
    `error: ${unused.join(", ")} ${unused.length === 1 ? "does" : "do"} not apply to ${action}.`,
  );
}

export function apiErrorCode(error: APIError) {
  if (
    error.error &&
    typeof error.error === "object" &&
    "code" in error.error &&
    typeof error.error.code === "string"
  ) {
    return error.error.code;
  }
}

function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof APIError)) return message;

  const code = apiErrorCode(error);
  return code ? `${message} [code: ${code}]` : message;
}

// Named after what the API said, so a stale session id (404) is distinguishable from an
// org hitting its limits (429) or a fault on our side (5xx). Status codes only; the
// message stays out.
export class ToolCallError extends Error {
  // The Kernel API's insufficient_scope challenge, when the error that caused
  // this one carries it (see returnScopeChallenges).
  readonly scopeChallenge: ScopeChallenge | null;

  constructor(name: string, message: string, cause: unknown) {
    super(message, { cause });
    this.name = name;
    this.scopeChallenge = scopeChallengeOf(cause);
  }
}

function errorName(error: unknown) {
  if (error instanceof APIError) {
    if (typeof error.status === "number") {
      return `KernelApiError${error.status}`;
    }
    // No status means the request never got a response. Classified by instance
    // rather than class name, which the production bundle minifies.
    if (error instanceof APIConnectionTimeoutError) return "KernelApiTimeout";
    if (error instanceof APIConnectionError) return "KernelApiConnectionError";
    if (error instanceof APIUserAbortError) return "KernelApiAborted";
    return "KernelApiError";
  }
  return error instanceof Error ? error.name : "Error";
}

/**
 * Fails a tool call that a Kernel API request rejected.
 *
 * Throws rather than returning an isError result: analytics reads the error category
 * from a thrown error's name, while a returned result only ever coerces to a generic
 * "Error". The MCP SDK turns the throw back into the same isError text result the client
 * saw before, so agents see no difference. The exception is a refusal carrying a scope
 * challenge: returnScopeChallenges returns it as an isError result with the challenge in
 * _meta, which a throw cannot carry, so analytics records that call as a generic "Error".
 * safeMessage replaces upstream diagnostics when they may contain secrets, without
 * changing the error category.
 */
export function throwToolError(
  toolName: string,
  action: string,
  error: unknown,
  note?: string,
  safeMessage?: string,
): never {
  throw new ToolCallError(
    errorName(error),
    `error in ${toolName} (${action}): ${safeMessage ?? errorMessage(error)}${note ? ` ${note}` : ""}`,
    error,
  );
}

export function throwToolErrorWithApiBody(
  toolName: string,
  action: string,
  error: unknown,
  fallbackNote?: string,
): never {
  const body = error instanceof APIError ? error.error : undefined;
  const structuredBody = body && typeof body === "object";
  const detail = structuredBody ? JSON.stringify(body) : errorMessage(error);
  const note = !structuredBody && fallbackNote ? ` ${fallbackNote}` : "";
  throw new ToolCallError(
    errorName(error),
    `error in ${toolName} (${action}): ${detail}${note}`,
    error,
  );
}
