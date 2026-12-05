import type { NextRequest } from "next/server";
import { respond, sessionToken } from "../../../../../lib/http";
import { api } from "../../../../../lib/server";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return respond(await api().cancelStrategy(sessionToken(req), (await params).id));
}
