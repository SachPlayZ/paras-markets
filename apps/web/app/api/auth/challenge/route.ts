import type { NextRequest } from "next/server";
import { jsonBody, respond } from "../../../../lib/http";
import { api } from "../../../../lib/server";

export async function POST(req: NextRequest) {
  return respond(await api().challenge(await jsonBody(req)));
}
