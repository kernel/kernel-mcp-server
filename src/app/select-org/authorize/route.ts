import { NextRequest, NextResponse } from "next/server";
import { authorizeSelectionRequest } from "@/app/authorize/route";

export async function POST(request: NextRequest): Promise<NextResponse> {
  return authorizeSelectionRequest(request);
}
