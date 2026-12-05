import { z } from "zod";
import type { MarketCatalog, MarketInfo } from "../ports";
import { decimalToMicro } from "./decimal";
import { httpClient, type HttpOptions } from "./http";

const exchangeMarketSchema = z.object({
  symbol: z.string(),
  marketStatus: z.string(),
  // Negative for micro-priced assets (e.g. PUMP: 1 lot = 100 base units).
  baseLotsDecimals: z.number().int(),
  takerFee: z.number().nonnegative(),
  leverageTiers: z.array(z.object({ maxLeverage: z.number().positive() })).min(1),
  riskFactors: z.object({ maintenanceBps: z.number().int().nonnegative() }),
});

const exchangeMarketsSchema = z.array(exchangeMarketSchema);

const marketStatsSchema = z.object({
  markets: z.array(
    z.object({
      symbol: z.string(),
      day_volume_usd: z.number().nonnegative().nullable().optional(),
    }),
  ),
});

export interface PhoenixCatalogOptions extends HttpOptions {
  /** Catalog cache lifetime; the symbol list changes rarely. */
  ttlMs?: number;
}

interface CacheEntry {
  at: number;
  markets: MarketInfo[];
  /** Keyed by upper-cased symbol: lookups are case-insensitive (kBONK, sol). */
  bySymbol: Map<string, MarketInfo>;
}

/** All active Phoenix markets from /exchange/markets, with 24h volume from the public stats route. */
export function createPhoenixMarketCatalog(o: PhoenixCatalogOptions): MarketCatalog {
  const ttlMs = o.ttlMs ?? 60_000;
  const { getJson, now } = httpClient(o);

  let cache: CacheEntry | undefined;
  let inflight: Promise<CacheEntry> | undefined;

  async function load(): Promise<CacheEntry> {
    const [markets, stats] = await Promise.all([
      getJson("/exchange/markets", "phoenix.exchange-markets.get", exchangeMarketsSchema),
      // Volume is advisory (Related Symbols ranking): a failed stats call is logged and volume reads 0.
      getJson("/v1/markets/stats/latest", "phoenix.markets-stats.get", marketStatsSchema).catch(() => null),
    ]);

    const volumeBySymbol = new Map<string, bigint>();
    if (stats) {
      for (const s of stats.markets) {
        volumeBySymbol.set(s.symbol, decimalToMicro(s.day_volume_usd ?? 0));
      }
    }

    const active = markets
      .filter((m) => m.marketStatus === "active")
      .map<MarketInfo>((m) => ({
        symbol: m.symbol,
        baseLotsDecimals: m.baseLotsDecimals,
        takerFeePpm: Number(decimalToMicro(m.takerFee)),
        maxLeverage: Math.max(...m.leverageTiers.map((t) => t.maxLeverage)),
        maintenanceBps: m.riskFactors.maintenanceBps,
        volume24hMicroUsd: volumeBySymbol.get(m.symbol) ?? 0n,
      }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));

    return { at: now(), markets: active, bySymbol: new Map(active.map((m) => [m.symbol.toUpperCase(), m])) };
  }

  async function current(): Promise<CacheEntry> {
    if (cache && now() - cache.at < ttlMs) return cache;
    if (inflight) return inflight;
    inflight = load()
      .then((entry) => (cache = entry))
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  }

  return {
    async getMarket(symbol) {
      return (await current()).bySymbol.get(symbol.toUpperCase()) ?? null;
    },
    async listMarkets() {
      return [...(await current()).markets];
    },
  };
}
