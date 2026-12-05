import { describe, expect, it } from "vitest";
import {
  createPhoenixMarketCatalog,
  createPhoenixPriceSource,
  decimalToMicro,
  type ExternalCallLog,
  type FetchLike,
} from "../index";
import { fixtureJson, jsonResponse } from "./harness";

const PHOENIX = "https://perp-api.phoenix.trade";

function catalogSource(opts: { statsFails?: boolean; logs?: ExternalCallLog[] } = {}) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith("/exchange/markets")) return jsonResponse(fixtureJson("api/phoenix/exchange-markets.json"));
    if (url.endsWith("/v1/markets/stats/latest")) {
      if (opts.statsFails) return jsonResponse({ error: "down" }, 503);
      return jsonResponse(fixtureJson("api/phoenix/markets-stats-latest.json"));
    }
    return jsonResponse({ error: "not found" }, 404);
  };
  const catalog = createPhoenixMarketCatalog({
    baseUrl: PHOENIX,
    fetchImpl,
    now: () => 0,
    log: (e) => opts.logs?.push(e),
  });
  return { catalog, calls };
}

describe("Phoenix mark price", () => {
  it("parses the recorded mark-price response into integer micro-USD", async () => {
    const calls: string[] = [];
    const logs: ExternalCallLog[] = [];
    const price = createPhoenixPriceSource({
      baseUrl: PHOENIX,
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse(fixtureJson("api/phoenix/mark-price-SOL.json"));
      },
      log: (e) => logs.push(e),
    });

    expect(await price.getMarkPrice("SOL")).toBe(56_940_000n);
    expect(calls).toEqual([`${PHOENIX}/v1/market/SOL/mark-price`]);
    expect(logs).toEqual([
      expect.objectContaining({ call: "phoenix.mark-price.get", outcome: "ok", status: 200, detail: { symbol: "SOL" } }),
    ]);
  });

  it("logs an error, not ok, when a 200 response fails validation", async () => {
    const logs: ExternalCallLog[] = [];
    const price = createPhoenixPriceSource({
      baseUrl: PHOENIX,
      fetchImpl: async () => jsonResponse({ unexpected: true }),
      log: (e) => logs.push(e),
    });

    await expect(price.getMarkPrice("SOL")).rejects.toThrow();
    expect(logs).toEqual([expect.objectContaining({ call: "phoenix.mark-price.get", outcome: "error", status: 200 })]);
  });

  it("converts exchange decimals without floats", () => {
    expect(decimalToMicro(0.00035)).toBe(350n);
    expect(decimalToMicro("0.11979")).toBe(119_790n);
    expect(decimalToMicro("18033819.94")).toBe(18_033_819_940_000n);
  });
});

describe("Phoenix MarketCatalog", () => {
  it("parses the recorded exchange-markets + stats fixtures and caches them", async () => {
    const logs: ExternalCallLog[] = [];
    const { catalog, calls } = catalogSource({ logs });

    const sol = await catalog.getMarket("SOL");
    expect(sol).toMatchObject({
      symbol: "SOL",
      baseLotsDecimals: 2,
      takerFeePpm: 350,
      maxLeverage: 25,
      maintenanceBps: 5000,
    });
    expect(sol!.volume24hMicroUsd).toBe(18_033_819_940_000n);

    expect(await catalog.getMarket("sol")).toMatchObject({ symbol: "SOL" });
    expect(await catalog.getMarket("kBONK")).toMatchObject({ symbol: "kBONK" });
    expect(await catalog.getMarket("NOPE")).toBeNull();

    const markets = await catalog.listMarkets();
    expect(markets).toHaveLength(115);
    expect(markets.find((m) => m.symbol === "BTC")).toMatchObject({
      baseLotsDecimals: 4,
      takerFeePpm: 350,
      maxLeverage: 40,
      maintenanceBps: 5000,
      volume24hMicroUsd: 35_242_340_850_000n,
    });

    expect(calls).toEqual([`${PHOENIX}/exchange/markets`, `${PHOENIX}/v1/markets/stats/latest`]);
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ call: "phoenix.exchange-markets.get", outcome: "ok" }),
        expect.objectContaining({ call: "phoenix.markets-stats.get", outcome: "ok" }),
      ]),
    );
    expect(logs).toHaveLength(2);
  });

  it("still serves the catalog when the 24h stats route is down", async () => {
    const logs: ExternalCallLog[] = [];
    const { catalog } = catalogSource({ statsFails: true, logs });

    expect(await catalog.getMarket("SOL")).toMatchObject({ symbol: "SOL", volume24hMicroUsd: 0n });
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ call: "phoenix.markets-stats.get", outcome: "error", status: 503 }),
        expect.objectContaining({ call: "phoenix.exchange-markets.get", outcome: "ok" }),
      ]),
    );
  });
});
