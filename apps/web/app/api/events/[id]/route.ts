import type { NextRequest } from "next/server";
import { respond } from "../../../../lib/http";
import { api } from "../../../../lib/server";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return respond(await api().event((await params).id));
}
