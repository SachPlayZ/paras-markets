import { z } from "zod";
import type { ExternalCallLogger, PerpPriceSource } from "../ports";
import { decimalToMicroUsd } from "./decimal";
import type { FetchLike } from "./jupiter-odds";

const markPriceSchema = z.object({
  symbol: z.string().optional(),
  markPrice: z.object({
    price: z.union([z.number(), z.string()]),
    slot: z.number().optional(),
  }),
});

export interface PhoenixPriceOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  log?: ExternalCallLogger;
}

/** Live Phoenix mark price: GET /v1/market/{symbol}/mark-price. */
export function createPhoenixPriceSource(o: PhoenixPriceOptions): PerpPriceSource {
  const base = o.baseUrl.replace(/\/+$/, "");
  const fetchImpl = o.fetchImpl ?? (fetch as FetchLike);
  const now = o.now ?? (() => Date.now());

  return {
    async getMarkPrice(symbol) {
      const call = "phoenix.mark-price.get";
      const detail = { symbol };
      const started = now();
      let status: number | undefined;
      try {
        const res = await fetchImpl(`${base}/v1/market/${encodeURIComponent(symbol)}/mark-price`, {
          headers: { accept: "application/json" },
        });
        status = res.status;
        if (!res.ok) throw new Error(`${call} HTTP ${res.status}`);
        const parsed = markPriceSchema.parse(await res.json());
        o.log?.({ call, outcome: "ok", latencyMs: now() - started, status, detail });
        return decimalToMicroUsd(parsed.markPrice.price);
      } catch (err) {
        o.log?.({
          call,
          outcome: "error",
          latencyMs: now() - started,
          status,
          error: err instanceof Error ? err.message : String(err),
          detail,
        });
        throw err;
      }
    },
  };
}
