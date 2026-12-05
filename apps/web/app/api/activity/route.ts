import type { NextRequest } from "next/server";
import { query, respond, sessionToken } from "../../../lib/http";
import { api } from "../../../lib/server";

export async function GET(req: NextRequest) {
  return respond(await api().activity(sessionToken(req), query(req)));
}
