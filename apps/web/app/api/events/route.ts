import type { NextRequest } from "next/server";
import { query, respond } from "../../../lib/http";
import { api } from "../../../lib/server";

export async function GET(req: NextRequest) {
  return respond(await api().events(query(req)));
}
