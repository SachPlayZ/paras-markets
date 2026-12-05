import type { NextRequest } from "next/server";
import { jsonBody, respond, sessionToken } from "../../../../../lib/http";
import { api } from "../../../../../lib/server";

export async function POST(req: NextRequest) {
  return respond(await api().setupRegisterSend(sessionToken(req), await jsonBody(req)));
}
