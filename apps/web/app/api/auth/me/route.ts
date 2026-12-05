import type { NextRequest } from "next/server";
import { respond, sessionToken } from "../../../../lib/http";
import { api } from "../../../../lib/server";

export async function GET(req: NextRequest) {
  return respond(await api().me(sessionToken(req)));
}
