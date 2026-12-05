import { z } from "zod";
import { httpClient, type HttpOptions } from "./http";
import type {
  EventSnapshot,
  MarketResult,
  MarketSnapshot,
  OddsSource,
  ProbabilityPpm,
} from "../ports";

/** Jupiter reports USD prices in micro-USD: 968000 = $0.968. */
const microUsdSchema = z.number().int().min(0);

const pricingSchema = z.object({
  buyYesPriceUsd: microUsdSchema.nullable().optional(),
  sellYesPriceUsd: microUsdSchema.nullable().optional(),
});

export const jupiterMarketSchema = z.object({
  marketId: z.string(),
  title: z.string(),
  result: z.string().nullable().optional(),
  /** Unix seconds. */
  closeTime: z.number().nullable().optional(),
  status: z.string().nullable().optional(),
  rulesPrimary: z.string().nullable().optional(),
  pricing: pricingSchema.nullable().optional(),
});

export const jupiterEventSchema = z.object({
  eventId: z.string(),
  category: z.string().nullable().optional(),
  subcategory: z.string().nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  isActive: z.boolean().nullable().optional(),
  /** Micro-USD, as a decimal string. */
  volume24hr: z.union([z.string().regex(/^\d+$/), z.number().int().min(0)]).nullable().optional(),
  closeCondition: z.string().nullable().optional(),
  rulesPdf: z.string().nullable().optional(),
  metadata: z
    .object({
      title: z.string().nullable().optional(),
      imageUrl: z.string().nullable().optional(),
      /** ISO 8601. */
      closeTime: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  markets: z.array(jupiterMarketSchema).nullable().optional(),
});

export type JupiterMarket = z.infer<typeof jupiterMarketSchema>;
export type JupiterEvent = z.infer<typeof jupiterEventSchema>;

/**
 * Probability rule (BRIEF §5.2): mean of YES buy/sell; if either is missing or
 * zero use the other; both missing → null. Prices are already micro-USD, and a
 * Probability in ppm is numerically the same (0.968 → 968_000).
 */
export function probabilityPpmFromPricing(pricing: JupiterMarket["pricing"]): ProbabilityPpm | null {
  if (!pricing) return null;
  const sides = [pricing.buyYesPriceUsd, pricing.sellYesPriceUsd]
    .filter((p): p is number => typeof p === "number" && p > 0)
    .map((p) => Math.min(p, 1_000_000));
  if (sides.length === 0) return null;
  if (sides.length === 1) return sides[0]!;
  return Math.round((sides[0]! + sides[1]!) / 2);
}

function normalizeResult(result: string | null | undefined): MarketResult | null {
  if (result === "yes" || result === "no") return result;
  return null;
}

function closeTimeFromUnix(seconds: number | null | undefined): Date | null {
  return typeof seconds === "number" ? new Date(seconds * 1000) : null;
}

/** A YES price usable for a fill or mark: positive micro-USD, else null. */
function yesPrice(p: number | null | undefined): bigint | null {
  return typeof p === "number" && p > 0 ? BigInt(p) : null;
}

export function toMarketSnapshot(market: JupiterMarket): MarketSnapshot {
  return {
    probPpm: probabilityPpmFromPricing(market.pricing),
    result: normalizeResult(market.result),
    closeTime: closeTimeFromUnix(market.closeTime),
    buyYesPriceMicroUsd: yesPrice(market.pricing?.buyYesPriceUsd),
    sellYesPriceMicroUsd: yesPrice(market.pricing?.sellYesPriceUsd),
  };
}

export function toEventSnapshot(event: JupiterEvent): EventSnapshot {
  return {
    eventId: event.eventId,
    title: event.metadata?.title ?? null,
    category: event.category ?? null,
    subcategory: event.subcategory ?? null,
    tags: event.tags ?? [],
    markets: (event.markets ?? []).map((m) => ({ marketId: m.marketId, title: m.title, ...toMarketSnapshot(m) })),
  };
}

export interface JupiterOddsOptions extends HttpOptions {
  apiKey?: string;
  /** Cache lifetime for Event and Market reads. */
  ttlMs?: number;
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

export type JupiterOddsSource = OddsSource & { getEvent(eventId: string): Promise<EventSnapshot> };

/** Live Jupiter Prediction OddsSource: zod-validated, 10s cached, one request per Event. */
export function createJupiterOddsSource(o: JupiterOddsOptions): JupiterOddsSource {
  const ttlMs = o.ttlMs ?? 10_000;
  const { getJson, now } = httpClient(o, o.apiKey ? { "x-api-key": o.apiKey } : {});

  const eventCache = new Map<string, CacheEntry<EventSnapshot>>();
  const marketCache = new Map<string, CacheEntry<MarketSnapshot>>();
  const eventInflight = new Map<string, Promise<EventSnapshot>>();
  const marketInflight = new Map<string, Promise<MarketSnapshot>>();

  const fresh = <T>(entry: CacheEntry<T> | undefined): entry is CacheEntry<T> => !!entry && now() - entry.at < ttlMs;

  async function getEvent(eventId: string): Promise<EventSnapshot> {
    const cached = eventCache.get(eventId);
    if (fresh(cached)) return cached.value;
    const running = eventInflight.get(eventId);
    if (running) return running;

    const task = (async () => {
      try {
        const parsed = await getJson(`/events/${encodeURIComponent(eventId)}`, "jupiter.events.get", jupiterEventSchema, {
          eventId,
        });
        const snapshot = toEventSnapshot(parsed);
        const at = now();
        eventCache.set(eventId, { at, value: snapshot });
        for (const m of parsed.markets ?? []) marketCache.set(m.marketId, { at, value: toMarketSnapshot(m) });
        return snapshot;
      } finally {
        eventInflight.delete(eventId);
      }
    })();
    eventInflight.set(eventId, task);
    return task;
  }

  async function getMarketSnapshot(marketId: string): Promise<MarketSnapshot> {
    const cached = marketCache.get(marketId);
    if (fresh(cached)) return cached.value;
    const running = marketInflight.get(marketId);
    if (running) return running;

    const task = (async () => {
      try {
        const market = await getJson(`/markets/${encodeURIComponent(marketId)}`, "jupiter.markets.get", jupiterMarketSchema, {
          marketId,
        });
        const snapshot = toMarketSnapshot(market);
        marketCache.set(marketId, { at: now(), value: snapshot });
        return snapshot;
      } finally {
        marketInflight.delete(marketId);
      }
    })();
    marketInflight.set(marketId, task);
    return task;
  }

  return { getEvent, getMarketSnapshot };
}
