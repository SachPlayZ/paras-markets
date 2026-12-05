import { describe, expect, it } from "vitest";
import {
  createJupiterOddsSource,
  createPhoenixMarketCatalog,
  createPhoenixPriceSource,
  type FetchLike,
} from "../index";
import { createHarness, FED_25BPS_CUT, FED_EVENT, fixtureJson, jsonResponse } from "./harness";

const JUP = "https://api.jup.ag/prediction/v1";
const PHOENIX = "https://perp-api.phoenix.trade";

async function liveHarness() {
  let nowMs = 0;
  const calls: string[] = [];
  const fedEvent = fixtureJson<{ markets: { marketId: string }[] }>("api/jupiter/event-POLY-770450.json");
  const edgeEvent = fixtureJson<{ markets: { marketId: string }[] }>("api/jupiter/event-prob-edge-cases.json");
  const routes: Record<string, unknown> = {
    "/events/POLY-770450": fedEvent,
    "/events/POLY-EDGE-CASES": edgeEvent,
    "/exchange/markets": fixtureJson("api/phoenix/exchange-markets.json"),
    "/v1/markets/stats/latest": fixtureJson("api/phoenix/markets-stats-latest.json"),
    "/v1/market/SOL/mark-price": fixtureJson("api/phoenix/mark-price-SOL.json"),
  };
  for (const m of [...fedEvent.markets, ...edgeEvent.markets]) routes[`/markets/${m.marketId}`] = m;
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    const path = Object.keys(routes).find((k) => url.endsWith(k));
    return path ? jsonResponse(routes[path]) : jsonResponse({ error: "not found" }, 404);
  };

  const liveOdds = createJupiterOddsSource({ baseUrl: JUP, fetchImpl, now: () => nowMs });
  const price = createPhoenixPriceSource({ baseUrl: PHOENIX, fetchImpl });
  const catalog = createPhoenixMarketCatalog({ baseUrl: PHOENIX, fetchImpl, now: () => nowMs });

  const h = await createHarness({ liveOdds, price, catalog });
  return { ...h, calls, advanceApi: (ms: number) => (nowMs += ms) };
}

const armLive = (h: Awaited<ReturnType<typeof liveHarness>>, marketId: string, thresholdPpm: number) =>
  h.paras.armStrategy({
    wallet: "Wallet1111",
    eventId: FED_EVENT,
    marketId,
    triggerType: "PROB_ABOVE",
    thresholdPpm,
    symbol: "SOL",
    side: "long",
    marginMicroUsd: 5_000_000n,
    leverage: 3,
    slippageBps: 100,
    oddsSource: "live",
    expiresAt: new Date("2026-12-09T23:59:00Z"),
  });

describe("paper Strategy on live odds", () => {
  it("arms, writes an odds snapshot per tick, and opens after 2 confirmations", async () => {
    const h = await liveHarness();

    const armed = await h.paras.armStrategy({
      wallet: "Wallet1111",
      eventId: FED_EVENT,
      marketId: FED_25BPS_CUT,
      triggerType: "PROB_ABOVE",
      thresholdPpm: 1_000,
      symbol: "SOL",
      side: "long",
      marginMicroUsd: 5_000_000n,
      leverage: 3,
      slippageBps: 100,
      oddsSource: "live",
      expiresAt: new Date("2026-12-09T23:59:00Z"),
    });
    expect(armed).toMatchObject({ status: "ARMED", mode: "paper", oddsSource: "live", baseLots: 26n });

    await h.paras.keeperTick();
    expect((await h.store.getStrategy(armed.id))?.confirmationsSeen).toBe(1);
    expect((await h.store.getOddsSnapshots(FED_25BPS_CUT)).map((r) => r.probPpm)).toEqual([1_500]);

    h.advanceApi(15_000);
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(armed.id))?.status).toBe("OPEN");
    expect((await h.store.getExecution(armed.id))?.fillPriceMicroUsd).toBe(57_224_700n);
    expect((await h.store.getOddsSnapshots(FED_25BPS_CUT)).map((r) => r.probPpm)).toEqual([1_500, 1_500]);
    expect(h.alerts).toEqual([expect.objectContaining({ type: "PERP_OPENED", strategyId: armed.id })]);
  });

  it("fetches an Event once per loop for several watched Markets", async () => {
    const h = await liveHarness();
    const a = await armLive(h, FED_25BPS_CUT, 1_000_000); // never fires
    const b = await armLive(h, "POLY-3215008", 1_000_000);

    await h.paras.keeperTick();
    expect(h.calls.filter((u) => u.endsWith("/events/POLY-770450"))).toHaveLength(1);
    expect((await h.store.getOddsSnapshots(FED_25BPS_CUT)).map((r) => r.probPpm)).toEqual([1_500]);
    expect((await h.store.getOddsSnapshots("POLY-3215008")).map((r) => r.probPpm)).toEqual([967_500]);

    h.advanceApi(15_000);
    await h.paras.keeperTick();
    expect(h.calls.filter((u) => u.endsWith("/events/POLY-770450"))).toHaveLength(2);
    expect(await h.store.getOddsSnapshots(FED_25BPS_CUT)).toHaveLength(2);
    expect(await h.store.getOddsSnapshots("POLY-3215008")).toHaveLength(2);
    expect((await h.store.getStrategy(a.id))?.status).toBe("ARMED");
    expect((await h.store.getStrategy(b.id))?.status).toBe("ARMED");
  });

  it("does not write a snapshot or fire when Probability is null", async () => {
    const h = await liveHarness();
    const s = await h.paras.armStrategy({
      wallet: "Wallet1111",
      eventId: "POLY-EDGE-CASES",
      marketId: "EDGE-BOTH-ZERO",
      triggerType: "PROB_BELOW",
      thresholdPpm: 1_000_000,
      symbol: "SOL",
      side: "short",
      marginMicroUsd: 5_000_000n,
      leverage: 1,
      slippageBps: 100,
      oddsSource: "live",
      expiresAt: new Date("2026-12-09T23:59:00Z"),
    });

    await h.paras.keeperTick();
    expect((await h.store.getStrategy(s.id))?.confirmationsSeen).toBe(0);
    expect(await h.store.getOddsSnapshots("EDGE-BOTH-ZERO")).toEqual([]);
  });

  it("suggests Related Symbols for an Event", async () => {
    const h = await liveHarness();
    expect((await h.paras.relatedSymbols(FED_EVENT)).map((m) => m.symbol)).toEqual(["BTC", "ETH", "SOL"]);
  });
});
