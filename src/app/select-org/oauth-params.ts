export function buildSelectOrgRedirectUrl(
  searchParams: Pick<URLSearchParams, "toString">,
): string {
  const query = searchParams.toString();
  return query ? `/select-org?${query}` : "/select-org";
}

// Where the provider will send the user after approval, for display. The
// provider rejects a redirect_uri the client did not register, so a value
// shown here is the one that is used.
export function redirectDestination(redirectUri: string | null): string | null {
  if (!redirectUri) return null;
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "an app on this device";
  }
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return "an app on this computer";
  }
  return url.hostname;
}
