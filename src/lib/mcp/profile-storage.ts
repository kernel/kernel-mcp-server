import { APIError } from "@onkernel/sdk";
import { apiErrorCode } from "@/lib/mcp/responses";

export function profileLoadErrorNote(error: unknown, action?: "acquire") {
  if (
    error instanceof APIError &&
    error.status === 409 &&
    apiErrorCode(error) === "profile_storage_unavailable"
  ) {
    const storage =
      action === "acquire"
        ? "paused, removed, or unreachable"
        : "paused or unreachable";
    return (
      `the profile in the organization's own bucket could not be loaded: storage is ${storage}, or the object lacks a profile-archive header or exceeds 4 GiB.` +
      (action === "acquire"
        ? " if paused or removed storage is detected before a browser is taken, no browser is leased."
        : "")
    );
  }
}

export function authConnectionCreateStorageNote(error: unknown) {
  if (!(error instanceof APIError) || error.status !== 400) return undefined;
  switch (apiErrorCode(error)) {
    case "profile_storage_unavailable":
      return "the new profile would use the organization's own bucket, and that storage is paused.";
    case "conflict":
      return "the organization's profile storage configuration changed during creation; retry the same request.";
  }
}
