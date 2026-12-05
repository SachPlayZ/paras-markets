import { z } from "zod";
import type { PerpPriceSource } from "../ports";
import { decimalToMicro } from "./decimal";
import { httpClient, type HttpOptions } from "./http";

const markPriceSchema = z.object({
  symbol: z.string().optional(),
  markPrice: z.object({
    price: z.union([z.number(), z.string()]),
    slot: z.number().optional(),
  }),
});

export type PhoenixPriceOptions = HttpOptions;

/** Live Phoenix mark price: GET /v1/market/{symbol}/mark-price. */
export function createPhoenixPriceSource(o: PhoenixPriceOptions): PerpPriceSource {
  const { getJson } = httpClient(o);
  return {
    async getMarkPrice(symbol) {
      const body = await getJson(`/v1/market/${encodeURIComponent(symbol)}/mark-price`, "phoenix.mark-price.get", markPriceSchema, {
        symbol,
      });
      return decimalToMicro(body.markPrice.price);
    },
  };
}
