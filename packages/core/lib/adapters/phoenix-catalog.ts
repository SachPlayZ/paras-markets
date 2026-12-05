import { z } from "zod";
import type { ExternalCallLogger, MarketCatalog, MarketInfo } from "../ports";
import { decimalToMicroUsd } from "./decimal";
import type { FetchLike } from "./jupiter-odds";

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

export interface PhoenixCatalogOptions {
  baseUrl: string;
  /** Catalog cache lifetime; the symbol list changes rarely. */
  ttlMs?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
  log?: ExternalCallLogger;
}

interface CacheEntry {
  at: number;
  markets: MarketInfo[];
  bySymbol: Map<string, MarketInfo>;
}

/** All active Phoenix markets from /exchange/markets, with 24h volume from the public stats route. */
export function createPhoenixMarketCatalog(o: PhoenixCatalogOptions): MarketCatalog {
  const base = o.baseUrl.replace(/\/+$/, "");
  const ttlMs = o.ttlMs ?? 60_000;
  const fetchImpl = o.fetchImpl ?? (fetch as FetchLike);
  const now = o.now ?? (() => Date.now());

  let cache: CacheEntry | undefined;
  let inflight: Promise<CacheEntry> | undefined;

  async function request(url: string, call: string, detail: Record<string, unknown>): Promise<unknown> {
    const started = now();
    let status: number | undefined;
    try {
      const res = await fetchImpl(url, { headers: { accept: "application/json" } });
      status = res.status;
      if (!res.ok) throw new Error(`${call} HTTP ${res.status}`);
      const body = await res.json();
      o.log?.({ call, outcome: "ok", latencyMs: now() - started, status, detail });
      return body;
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
  }

  async function load(): Promise<CacheEntry> {
    const [marketsBody, statsBody] = await Promise.all([
      request(`${base}/exchange/markets`, "phoenix.exchange-markets.get", {}),
      request(`${base}/v1/markets/stats/latest`, "phoenix.markets-stats.get", {}).catch(() => null),
    ]);

    const markets = exchangeMarketsSchema.parse(marketsBody);
    const stats = statsBody === null ? null : marketStatsSchema.safeParse(statsBody);
    const volumeBySymbol = new Map<string, bigint>();
    if (stats?.success) {
      for (const s of stats.data.markets) {
        volumeBySymbol.set(s.symbol, decimalToMicroUsd(s.day_volume_usd ?? 0));
      }
    }

    const active = markets
      .filter((m) => m.marketStatus === "active")
      .map<MarketInfo>((m) => ({
        symbol: m.symbol,
        baseLotsDecimals: m.baseLotsDecimals,
        takerFeePpm: Number(decimalToMicroUsd(m.takerFee)),
        maxLeverage: Math.max(...m.leverageTiers.map((t) => t.maxLeverage)),
        maintenanceBps: m.riskFactors.maintenanceBps,
        volume24hMicroUsd: volumeBySymbol.get(m.symbol) ?? 0n,
      }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));

    return { at: now(), markets: active, bySymbol: new Map(active.map((m) => [m.symbol, m])) };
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
