import { NextResponse, type NextRequest } from "next/server";

/** API writes must come from this site: reject a cross-origin Origin (CSRF guard on top of SameSite=Lax). */
export function middleware(req: NextRequest) {
  if (req.method === "GET" || req.method === "HEAD") return NextResponse.next();
  const origin = req.headers.get("origin");
  if (origin && originHost(origin) !== req.headers.get("host"))
    return NextResponse.json({ error: "FORBIDDEN_ORIGIN" }, { status: 403 });
  return NextResponse.next();
}

/** Host of an Origin header; null for "null" or garbage (never matches). */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

export const config = { matcher: "/api/:path*" };
