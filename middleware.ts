import { NextResponse, type NextRequest } from "next/server";

export function middleware(req: NextRequest) {
  const requestHeaders = new Headers(req.headers);
  let id = requestHeaders.get("x-request-id");
  if (!id) {
    id = crypto.randomUUID();
    requestHeaders.set("x-request-id", id);
  }
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set("x-request-id", id);
  return res;
}

// Shorts uploads are excluded: middleware would buffer (and cap) multi-GB video bodies.
export const config = { matcher: "/api/((?!v1/shorts/sources$).*)" };
