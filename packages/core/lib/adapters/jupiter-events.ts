import { z } from "zod";
import { httpClient, type HttpOptions } from "./http";
import { jupiterEventSchema, toMarketSnapshot, type JupiterEvent } from "./jupiter-odds";
import type { EventCatalog, ListedEvent } from "../ports";

/** Events per category page; Jupiter caps a range at 100. */
const PAGE_SIZE = 50;
const PROVIDER = "polymarket";
/** Bound on cached reads (Event ids come from users). */
const MAX_CACHE_ENTRIES = 500;

const listSchema = z.object({ data: z.array(jupiterEventSchema) });
const categoriesSchema = z.object({
  data: z.array(z.object({ category: z.string(), eventCount: z.number().int().optional() })),
});

export function toListedEvent(e: JupiterEvent): ListedEvent {
  const closeTime = e.metadata?.closeTime ? new Date(e.metadata.closeTime) : null;
  return {
    eventId: e.eventId,
    title: e.metadata?.title ?? null,
    category: e.category ?? null,
    imageUrl: e.metadata?.imageUrl || null,
    closeTime: closeTime && !Number.isNaN(closeTime.getTime()) ? closeTime : null,
    volume24hMicroUsd: BigInt(e.volume24hr ?? 0),
    rules: e.closeCondition || null,
    rulesPdf: e.rulesPdf || null,
    markets: (e.markets ?? []).map((m) => {
      const { probPpm, result, closeTime } = toMarketSnapshot(m);
      return { marketId: m.marketId, title: m.title, status: m.status ?? null, probPpm, result, closeTime, rules: m.rulesPrimary || null };
    }),
  };
}

const byVolumeDesc = (a: ListedEvent, b: ListedEvent) =>
  a.volume24hMicroUsd === b.volume24hMicroUsd ? 0 : a.volume24hMicroUsd > b.volume24hMicroUsd ? -1 : 1;

export interface JupiterEventCatalogOptions extends HttpOptions {
  apiKey?: string;
  ttlMs?: number;
}

/** Jupiter Prediction Event browsing (polymarket only), zod-validated and briefly cached. */
export function createJupiterEventCatalog(o: JupiterEventCatalogOptions): EventCatalog {
  const ttlMs = o.ttlMs ?? 30_000;
  const { getJson, now } = httpClient(o, o.apiKey ? { "x-api-key": o.apiKey } : {});
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();

  /** Cache the in-flight promise too, so concurrent page loads share one request; failures are not cached. */
  function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    cache.delete(key);
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: now(), value });
    value.catch(() => cache.delete(key));
    return value;
  }

  return {
    listCategories: () =>
      cached("categories", async () => {
        const res = await getJson(`/events/categories?provider=${PROVIDER}`, "jupiter.events.categories", categoriesSchema);
        return res.data.filter((c) => (c.eventCount ?? 1) > 0).map((c) => c.category);
      }),

    listEvents: (category) =>
      cached(`events:${category}`, async () => {
        const q = new URLSearchParams({ provider: PROVIDER, category, includeMarkets: "true", start: "0", end: String(PAGE_SIZE) });
        const res = await getJson(`/events?${q}`, "jupiter.events.list", listSchema, { category });
        return res.data.filter((e) => e.isActive !== false).map(toListedEvent).sort(byVolumeDesc);
      }),

    getEvent: (eventId) =>
      cached(`event:${eventId}`, async () =>
        toListedEvent(
          await getJson(`/events/${encodeURIComponent(eventId)}`, "jupiter.events.get", jupiterEventSchema, { eventId }),
        ),
      ),
  };
}
