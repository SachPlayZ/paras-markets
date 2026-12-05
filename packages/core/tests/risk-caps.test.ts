import { describe, expect, it } from "vitest";
import type { ArmStrategyInput, MarketInfo } from "../index";
import { createHarness, FED_25BPS_CUT, FED_EVENT, marketCatalog, SOL } from "./harness";

const BTC: MarketInfo = {
  symbol: "BTC",
  baseLotsDecimals: 4,
  takerFeePpm: 500,
  maxLeverage: 40,
  maintenanceBps: 5000,
  volume24hMicroUsd: 0n,
};

const armInput = (over: Partial<ArmStrategyInput> = {}): ArmStrategyInput => ({
  wallet: "Wallet1111",
  eventId: FED_EVENT,
  marketId: FED_25BPS_CUT,
  triggerType: "PROB_ABOVE",
  thresholdPpm: 750_000,
  symbol: "SOL",
  side: "long",
  marginMicroUsd: 5_000_000n,
  leverage: 3,
  oddsSource: "replay",
  replayFile: "fed-25bps-cut.json",
  expiresAt: new Date("2026-12-09T23:59:00Z"),
  ...over,
});

const liveInput = (over: Partial<ArmStrategyInput> = {}) =>
  armInput({ oddsSource: "live", replayFile: undefined, ...over });

describe("arming snapshots", () => {
  it("snapshots lot decimals and the taker fee onto the Strategy and defaults slippage to 100 bps", async () => {
    const h = await createHarness({ markPriceMicroUsd: 100_000_000_000n, catalog: marketCatalog([BTC]) });
    const s = await h.paras.armStrategy(armInput({ symbol: "BTC", marginMicroUsd: 10_000_000n, leverage: 2 }));

    expect(s).toMatchObject({
      mode: "paper",
      status: "ARMED",
      symbol: "BTC",
      baseLots: 2n,
      baseLotsDecimals: 4,
      takerFeePpm: 500,
      slippageBps: 100,
    });
  });

  it("keeps an explicit slippage within the cap", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });
    const s = await h.paras.armStrategy(armInput({ slippageBps: 300 }));
    expect(s.slippageBps).toBe(300);
  });
});

describe("arming rejections", () => {
  it("rejects an unknown or inactive symbol", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });
    await expect(h.paras.armStrategy(armInput({ symbol: "DOGE" }))).rejects.toMatchObject({
      code: "UNKNOWN_SYMBOL",
      details: { symbol: "DOGE" },
    });
  });

  it("rejects a size below one lot and reports the minimum margin needed", async () => {
    const h = await createHarness({ markPriceMicroUsd: 100_000_000_000n, catalog: marketCatalog([BTC]) });
    await expect(
      h.paras.armStrategy(armInput({ symbol: "BTC", marginMicroUsd: 5_000_000n, leverage: 1 })),
    ).rejects.toMatchObject({
      code: "ORDER_BELOW_MIN_LOT",
      details: {
        baseLots: "0",
        minimumMarginMicroUsd: "10000000", // $10 for 1 lot of 0.0001 BTC at $100k
        priceMicroUsd: "100000000000",
        leverage: 1,
        baseLotsDecimals: 4,
      },
    });
  });

  it.each([
    { name: "above the 5x cap", over: { leverage: 6 }, details: { leverage: 6, maxLeverage: 5 } },
    { name: "zero", over: { leverage: 0 }, details: { leverage: 0, maxLeverage: 5 } },
    { name: "fractional", over: { leverage: 2.5 }, details: { leverage: 2.5, maxLeverage: 5 } },
  ])("rejects leverage $name", async ({ over, details }) => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });
    await expect(h.paras.armStrategy(armInput(over))).rejects.toMatchObject({
      code: "LEVERAGE_OUT_OF_RANGE",
      details,
    });
  });

  it("caps leverage at the Market's own max when that is below 5x", async () => {
    const lowMax: MarketInfo = { ...SOL, maxLeverage: 3 };
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n, catalog: marketCatalog([lowMax]) });
    await expect(h.paras.armStrategy(armInput({ leverage: 4 }))).rejects.toMatchObject({
      code: "LEVERAGE_OUT_OF_RANGE",
      details: { leverage: 4, maxLeverage: 3 },
    });
    await expect(h.paras.armStrategy(armInput({ leverage: 3 }))).resolves.toMatchObject({ leverage: 3 });
  });

  it.each([301, -1, 50.5])("rejects slippage %s bps", async (slippageBps) => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });
    await expect(h.paras.armStrategy(armInput({ slippageBps }))).rejects.toMatchObject({
      code: "SLIPPAGE_OUT_OF_RANGE",
      details: { slippageBps, maxSlippageBps: 300 },
    });
  });
});

describe("live caps", () => {
  it("rejects replay odds in live mode as a hard error", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n, env: { PARAS_MODE: "live" } });
    await expect(h.paras.armStrategy(armInput({ oddsSource: "replay" }))).rejects.toMatchObject({
      code: "ODDS_SOURCE_NOT_ALLOWED",
      details: { mode: "live", oddsSource: "replay", allowedOddsSources: ["live"] },
    });
  });

  it("allows margin up to PARAS_LIVE_MAX_MARGIN_USD and rejects one micro-USD above", async () => {
    const h = await createHarness({
      markPriceMicroUsd: 150_000_000n,
      env: { PARAS_MODE: "live", PARAS_LIVE_MAX_MARGIN_USD: "10" },
    });
    await expect(h.paras.armStrategy(liveInput({ marginMicroUsd: 10_000_000n, leverage: 1 }))).resolves.toMatchObject({
      marginMicroUsd: 10_000_000n,
      mode: "live",
    });
    await expect(
      h.paras.armStrategy(liveInput({ wallet: "Wallet2222", marginMicroUsd: 10_000_001n, leverage: 1 })),
    ).rejects.toMatchObject({
      code: "MARGIN_ABOVE_MAX",
      details: { marginMicroUsd: "10000001", maxMarginMicroUsd: "10000000" },
    });
  });

  it("allows at most 3 open Strategies per wallet in live mode", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n, env: { PARAS_MODE: "live" } });
    for (let i = 0; i < 3; i++) await h.paras.armStrategy(liveInput({ leverage: 1 }));

    await expect(h.paras.armStrategy(liveInput({ leverage: 1 }))).rejects.toMatchObject({
      code: "TOO_MANY_OPEN_STRATEGIES",
      details: { openStrategies: 3, maxOpenStrategies: 3 },
    });

    // The cap is per wallet.
    await expect(h.paras.armStrategy(liveInput({ wallet: "Wallet2222", leverage: 1 }))).resolves.toMatchObject({
      status: "ARMED",
    });
  });

  it("counts EXECUTING and OPEN Strategies toward the live cap", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n, env: { PARAS_MODE: "live" } });
    const a = await h.paras.armStrategy(liveInput({ leverage: 1 }));
    const b = await h.paras.armStrategy(liveInput({ leverage: 1 }));
    await h.paras.armStrategy(liveInput({ leverage: 1 }));

    const at = h.clock.now();
    await h.store.transition(a.id, "ARMED", "EXECUTING", at);
    await h.store.transition(a.id, "EXECUTING", "OPEN", at);
    await h.store.transition(b.id, "ARMED", "EXECUTING", at);

    expect(await h.store.countOpenStrategies("Wallet1111", "live")).toBe(3);
    await expect(h.paras.armStrategy(liveInput({ leverage: 1 }))).rejects.toMatchObject({
      code: "TOO_MANY_OPEN_STRATEGIES",
    });
  });

  it("does not cap paper Strategies", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });
    for (let i = 0; i < 4; i++) await h.paras.armStrategy(armInput());
    expect(await h.store.countOpenStrategies("Wallet1111", "paper")).toBe(4);
  });
});

describe("keeper kill switch", () => {
  it("stops all executions when PARAS_KEEPER_ENABLED=false", async () => {
    const h = await createHarness({
      markPriceMicroUsd: 150_000_000n,
      env: { PARAS_KEEPER_ENABLED: "false" },
    });
    const armed = await h.paras.armStrategy(armInput());

    for (let i = 0; i < 5; i++) {
      const tick = await h.paras.keeperTick();
      expect(tick).toEqual({ armedCount: 1, fired: [], errors: [] });
      h.clock.advance(15_000);
    }

    const s = await h.store.getStrategy(armed.id);
    expect(s).toMatchObject({ status: "ARMED", confirmationsSeen: 0 });
    expect(await h.store.getExecution(armed.id)).toBeNull();
    expect((await h.store.listActivity(armed.id)).map((a) => a.type)).toEqual(["ARMED"]);
    expect(h.alerts).toEqual([]);
  });
});
