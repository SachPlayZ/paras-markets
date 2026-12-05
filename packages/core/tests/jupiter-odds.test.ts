import { describe, expect, it } from "vitest";
import {
  createJupiterOddsSource,
  probabilityPpmFromPricing,
  type ExternalCallLog,
  type FetchLike,
} from "../index";
import { fixtureJson, jsonResponse } from "./harness";

const EVENT_URL = "/events/POLY-770450";
const MARKET_URL = "/markets/POLY-3215006";
const EDGE_URL = "/events/POLY-EDGE-CASES";

function fixtureSource(opts: { ttlMs?: number; now?: () => number; logs?: ExternalCallLog[] } = {}) {
  const calls: string[] = [];
  const routes: Record<string, unknown> = {
    [EVENT_URL]: fixtureJson("api/jupiter/event-POLY-770450.json"),
    [MARKET_URL]: fixtureJson("api/jupiter/market-POLY-3215006.json"),
    [EDGE_URL]: fixtureJson("api/jupiter/event-prob-edge-cases.json"),
  };
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    const path = Object.keys(routes).find((k) => url.endsWith(k));
    if (!path) return jsonResponse({ error: "not found" }, 404);
    return jsonResponse(routes[path]);
  };
  const odds = createJupiterOddsSource({
    baseUrl: "https://api.jup.ag/prediction/v1/",
    fetchImpl,
    ttlMs: opts.ttlMs,
    now: opts.now,
    log: (e) => opts.logs?.push(e),
  });
  return { odds, calls };
}

describe("Jupiter OddsSource", () => {
  it("parses a recorded Event fixture and converts micro-USD to Probability ppm", async () => {
    const { odds } = fixtureSource();
    const event = await odds.getEvent("POLY-770450");

    expect(event).toMatchObject({
      eventId: "POLY-770450",
      title: "Fed Decision in December?",
      category: "economics",
    });
    expect(event.markets.map((m) => m.marketId)).toEqual([
      "POLY-3215008",
      "POLY-3215007",
      "POLY-3215009",
      "POLY-3215006",
      "POLY-3215005",
    ]);
    expect(Object.fromEntries(event.markets.map((m) => [m.marketId, m.probPpm]))).toEqual({
      "POLY-3215008": 967_500, // (968000 + 967000) / 2
      "POLY-3215007": 17_500, // (18000 + 17000) / 2
      "POLY-3215009": 13_000, // (14000 + 12000) / 2
      "POLY-3215006": 1_500, // (2000 + 1000) / 2
      "POLY-3215005": 1_000, // sell side is 0 → use buy side
    });
  });

  it("reads one Market by id and reuses the Event cache for 10s", async () => {
    let nowMs = 0;
    const { odds, calls } = fixtureSource({ now: () => nowMs });

    expect(await odds.getMarketSnapshot("POLY-3215006")).toMatchObject({
      probPpm: 1_500,
      result: null,
      closeTime: new Date(1_796_860_740 * 1000),
    });
    expect(await odds.getEvent("POLY-770450")).toMatchObject({ eventId: "POLY-770450" });
    await odds.getEvent("POLY-770450");
    await odds.getEvent("POLY-770450");
    expect(calls).toEqual([
      "https://api.jup.ag/prediction/v1/markets/POLY-3215006",
      "https://api.jup.ag/prediction/v1/events/POLY-770450",
    ]);

    nowMs += 10_001;
    await odds.getEvent("POLY-770450");
    expect(calls).toHaveLength(3);
  });

  it("handles every Probability edge case", async () => {
    const { odds } = fixtureSource();
    const event = await odds.getEvent("POLY-EDGE-CASES");
    expect(Object.fromEntries(event.markets.map((m) => [m.marketId, m.probPpm]))).toEqual({
      "EDGE-MEAN": 500_000,
      "EDGE-BUY-ONLY": 700_000,
      "EDGE-SELL-ONLY": 300_000,
      "EDGE-BOTH-ZERO": null,
      "EDGE-NULLS": null,
      "EDGE-NO-PRICING": null,
      "EDGE-MISSING-SELL": 250_000,
    });
  });

  it("returns null when both YES sides are missing or zero", () => {
    expect(probabilityPpmFromPricing(undefined)).toBeNull();
    expect(probabilityPpmFromPricing(null)).toBeNull();
    expect(probabilityPpmFromPricing({})).toBeNull();
    expect(probabilityPpmFromPricing({ buyYesPriceUsd: 0, sellYesPriceUsd: 0 })).toBeNull();
    expect(probabilityPpmFromPricing({ buyYesPriceUsd: null, sellYesPriceUsd: null })).toBeNull();
    expect(probabilityPpmFromPricing({ buyYesPriceUsd: 250_000 })).toBe(250_000);
    expect(probabilityPpmFromPricing({ sellYesPriceUsd: 300_000 })).toBe(300_000);
    expect(probabilityPpmFromPricing({ buyYesPriceUsd: 600_000, sellYesPriceUsd: 400_000 })).toBe(500_000);
  });

  it("logs latency and outcome for every external call", async () => {
    const logs: ExternalCallLog[] = [];
    const { odds } = fixtureSource({ logs });
    await odds.getEvent("POLY-770450");
    expect(logs).toEqual([
      expect.objectContaining({
        call: "jupiter.events.get",
        outcome: "ok",
        status: 200,
        detail: { eventId: "POLY-770450" },
      }),
    ]);
    expect(typeof logs[0]!.latencyMs).toBe("number");
    expect(logs[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("logs and throws on an upstream error or malformed body", async () => {
    const logs: ExternalCallLog[] = [];
    const odds = createJupiterOddsSource({
      baseUrl: "https://api.jup.ag/prediction/v1",
      fetchImpl: async () => jsonResponse({ message: "nope" }, 500),
      log: (e) => logs.push(e),
    });
    await expect(odds.getEvent("POLY-770450")).rejects.toThrow("HTTP 500");
    expect(logs).toEqual([
      expect.objectContaining({ call: "jupiter.events.get", outcome: "error", status: 500, error: "jupiter.events.get HTTP 500" }),
    ]);

    const malformed = createJupiterOddsSource({
      baseUrl: "https://api.jup.ag/prediction/v1",
      fetchImpl: async () => jsonResponse({ eventId: 42 }),
    });
    await expect(malformed.getEvent("POLY-770450")).rejects.toThrow();
  });
});
