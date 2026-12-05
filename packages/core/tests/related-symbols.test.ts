import { describe, expect, it } from "vitest";
import { suggestRelatedSymbols } from "../domain";
import type { MarketInfo } from "../index";

const market = (symbol: string, volume24hMicroUsd = 0n): MarketInfo => ({
  symbol,
  baseLotsDecimals: 2,
  takerFeePpm: 350,
  maxLeverage: 25,
  maintenanceBps: 5000,
  volume24hMicroUsd,
});

const CATALOG = ["AAPL", "BTC", "ETH", "NVDA", "SOL", "SUI", "TSLA"].map((s) => market(s));

describe("Related Symbols", () => {
  it("falls back to the static category map", () => {
    expect(
      suggestRelatedSymbols(
        {
          category: "economics",
          title: "Fed Decision in December?",
          marketTitles: ["25 bps increase", "No change", "25 bps decrease"],
        },
        CATALOG,
      ).map((m) => m.symbol),
    ).toEqual(["BTC", "ETH", "SOL"]);
  });

  it("puts title matches first, then category suggestions", () => {
    expect(
      suggestRelatedSymbols({ category: "politics", title: "Will Solana hit $200?" }, CATALOG).map((m) => m.symbol),
    ).toEqual(["SOL", "BTC"]);

    expect(
      suggestRelatedSymbols({ category: "business", title: "Will Apple beat earnings?" }, CATALOG).map((m) => m.symbol),
    ).toEqual(["AAPL", "NVDA", "TSLA"]);
  });

  it("matches symbols and aliases on word boundaries only", () => {
    expect(
      suggestRelatedSymbols({ category: null, title: "A consolidated budget deal" }, CATALOG).map((m) => m.symbol),
    ).toEqual([]);

    expect(
      suggestRelatedSymbols({ category: null, title: "Bitcoin ETF inflows" }, CATALOG).map((m) => m.symbol),
    ).toEqual(["BTC"]);
  });

  it("is advisory: only suggests symbols that exist and are active", () => {
    const onlySol = [market("SOL")];
    expect(suggestRelatedSymbols({ category: "economics", title: "Fed cuts" }, onlySol).map((m) => m.symbol)).toEqual([
      "SOL",
    ]);
    expect(suggestRelatedSymbols({ category: null, title: "Dogecoin to $1" }, onlySol)).toEqual([]);
  });

  it("uses tags as category hints", () => {
    expect(
      suggestRelatedSymbols({ category: null, tags: ["crypto"], title: "ETF approval" }, CATALOG).map((m) => m.symbol),
    ).toEqual(["SOL", "BTC", "ETH"]);
  });
});
