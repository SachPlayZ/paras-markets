import { respond } from "../../../../lib/http";
import { api } from "../../../../lib/server";

export async function GET() {
  return respond(await api().categories());
}
