import { z } from "zod";
import type {
  EventSnapshot,
  ExternalCallLogger,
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
  pricing: pricingSchema.nullable().optional(),
});

export const jupiterEventSchema = z.object({
  eventId: z.string(),
  category: z.string().nullable().optional(),
  subcategory: z.string().nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  metadata: z
    .object({
      title: z.string().nullable().optional(),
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

export function toMarketSnapshot(market: JupiterMarket): MarketSnapshot {
  return {
    probPpm: probabilityPpmFromPricing(market.pricing),
    result: normalizeResult(market.result),
    closeTime: closeTimeFromUnix(market.closeTime),
  };
}

export function toEventSnapshot(event: JupiterEvent): EventSnapshot {
  return {
    eventId: event.eventId,
    title: event.metadata?.title ?? null,
    category: event.category ?? null,
    subcategory: event.subcategory ?? null,
    tags: event.tags ?? [],
    markets: (event.markets ?? []).map((m) => ({
      marketId: m.marketId,
      title: m.title,
      probPpm: probabilityPpmFromPricing(m.pricing),
      result: normalizeResult(m.result),
      closeTime: closeTimeFromUnix(m.closeTime),
    })),
  };
}

export interface HttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<HttpResponseLike>;

export interface JupiterOddsOptions {
  baseUrl: string;
  apiKey?: string;
  /** Cache lifetime for Event and Market reads. */
  ttlMs?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
  log?: ExternalCallLogger;
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

export type JupiterOddsSource = OddsSource & { getEvent(eventId: string): Promise<EventSnapshot> };

/** Live Jupiter Prediction OddsSource: zod-validated, 10s cached, one request per Event. */
export function createJupiterOddsSource(o: JupiterOddsOptions): JupiterOddsSource {
  const base = o.baseUrl.replace(/\/+$/, "");
  const ttlMs = o.ttlMs ?? 10_000;
  const fetchImpl = o.fetchImpl ?? (fetch as FetchLike);
  const now = o.now ?? (() => Date.now());
  const headers: Record<string, string> = { accept: "application/json" };
  if (o.apiKey) headers["x-api-key"] = o.apiKey;

  const eventCache = new Map<string, CacheEntry<EventSnapshot>>();
  const marketCache = new Map<string, CacheEntry<MarketSnapshot>>();
  const eventInflight = new Map<string, Promise<EventSnapshot>>();
  const marketInflight = new Map<string, Promise<MarketSnapshot>>();

  async function request(url: string, call: string, detail: Record<string, unknown>): Promise<unknown> {
    const started = now();
    let status: number | undefined;
    try {
      const res = await fetchImpl(url, { headers });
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

  const fresh = <T>(entry: CacheEntry<T> | undefined): entry is CacheEntry<T> => !!entry && now() - entry.at < ttlMs;

  async function getEvent(eventId: string): Promise<EventSnapshot> {
    const cached = eventCache.get(eventId);
    if (fresh(cached)) return cached.value;
    const running = eventInflight.get(eventId);
    if (running) return running;

    const task = (async () => {
      try {
        const body = await request(`${base}/events/${encodeURIComponent(eventId)}`, "jupiter.events.get", { eventId });
        const parsed = jupiterEventSchema.parse(body);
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
        const body = await request(`${base}/markets/${encodeURIComponent(marketId)}`, "jupiter.markets.get", { marketId });
        const snapshot = toMarketSnapshot(jupiterMarketSchema.parse(body));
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
