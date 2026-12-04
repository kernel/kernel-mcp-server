import { NextRequest } from "next/server";
import {
  isConsentedSite,
  oauthResourceMetadata,
  siteResourcePath,
} from "@/lib/oauth-discovery";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

type RouteContext = { params: Promise<{ site: string }> };

export async function GET(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const { site } = await context.params;
  if (!isConsentedSite(site))
    return new Response(null, { status: 404, headers: CORS_HEADERS });
  return Response.json(oauthResourceMetadata(request, siteResourcePath(site)), {
    headers: { "Cache-Control": "no-store", ...CORS_HEADERS },
  });
}

export const OPTIONS = async (): Promise<Response> =>
  new Response(null, { status: 204, headers: CORS_HEADERS });
