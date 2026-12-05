import type { NextRequest } from "next/server";
import { respond, sessionToken } from "../../../../lib/http";
import { api } from "../../../../lib/server";

export async function POST(req: NextRequest) {
  return respond(await api().setupRegister(sessionToken(req)));
}
