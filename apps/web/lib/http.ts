import { NextResponse, type NextRequest } from "next/server";
import type { ApiResponse } from "@paras/core";

export const SESSION_COOKIE = "paras_session";

/** The session cookie, if any. */
export const sessionToken = (req: NextRequest) => req.cookies.get(SESSION_COOKIE)?.value;

/** The JSON body, or undefined when it is not JSON (core validation then answers 400). */
export const jsonBody = (req: NextRequest): Promise<unknown> => req.json().catch(() => undefined);

/** Query string as a plain object. */
export const query = (req: NextRequest) => Object.fromEntries(req.nextUrl.searchParams);

/** Send a core API answer; sign-in also sets the httpOnly session cookie. */
export function respond(res: ApiResponse): NextResponse {
  const out = NextResponse.json(res.body, { status: res.status });
  if (res.session)
    out.cookies.set(SESSION_COOKIE, res.session.token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      expires: res.session.expiresAt,
    });
  return out;
}
