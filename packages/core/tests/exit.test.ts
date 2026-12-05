import { describe, expect, it } from "vitest";
import type { ArmStrategyInput, MarketSnapshot, OddsSource, PerpExecutor, PerpPriceSource } from "../index";
import { liquidationCheck, positionPnlMicroUsd } from "../domain";
import { createHarness, FED_25BPS_CUT, FED_EVENT, scriptedOdds } from "./harness";

const MARK = 150_000_000n; // $150.00
const CLOSE = new Date("2026-12-09T00:00:00Z"); // > arm time (2026-12-08T12:00:00Z)

type Harness = Awaited<ReturnType<typeof createHarness>>;

function mutablePrice(initial: bigint) {
  let price = initial;
  return {
    source: { getMarkPrice: async () => price } satisfies PerpPriceSource,
    set(next: bigint) {
      price = next;
    },
  };
}

/** An OddsSource that can hold every reader at a barrier until two have arrived. */
function gatedOdds(initial: MarketSnapshot) {
  let snapshot = initial;
  let gated = false;
  let arrivals = 0;
  let release!: () => void;
  let gate = Promise.resolve();
  return {
    source: {
      async getMarketSnapshot() {
        if (gated) {
          arrivals += 1;
          if (arrivals === 2) release();
          await gate;
        }
        return snapshot;
      },
    } satisfies OddsSource,
    set(next: Partial<MarketSnapshot>) {
      snapshot = { ...snapshot, ...next };
    },
    enableGate() {
      gated = true;
      gate = new Promise<void>((resolve) => (release = resolve));
    },
  };
}

function arm(h: Harness, overrides: Partial<ArmStrategyInput> = {}) {
  return h.paras.armStrategy({
    wallet: "Wallet1111",
    eventId: FED_EVENT,
    marketId: FED_25BPS_CUT,
    triggerType: "PROB_ABOVE",
    thresholdPpm: 750_000,
    symbol: "SOL",
    side: "long",
    marginMicroUsd: 5_000_000n,
    leverage: 3,
    slippageBps: 100,
    oddsSource: "live",
    ...overrides,
  });
}

/** Arm and fire in one tick, leaving the Perp Leg OPEN (entry $150.75, 10 lots). */
async function open(h: Harness, overrides: Partial<ArmStrategyInput> = {}) {
  const s = await arm(h, overrides);
  await h.paras.keeperTick();
  expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");
  return s;
}

describe("close-perp command", () => {
  it("closes the Perp Leg reduce-only with close_reason USER and is scoped to the wallet", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);

    await expect(h.paras.closePerp(s.id, "OtherWallet")).rejects.toThrow(/another wallet/);
    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");

    const closed = await h.paras.closePerp(s.id, "Wallet1111");
    expect(closed).toMatchObject({ status: "CLOSED", closeReason: "USER" });

    // The paper position is closed with a timestamp.
    const position = (await h.store.getPaperPositions(s.id)).find((p) => p.kind === "perp")!;
    expect(position).toMatchObject({ status: "closed" });
    expect(position.closedAt).toEqual(h.clock.now());

    // Closing a long sells at mark − half the slippage: $149.25. PnL = −$0.15, less both fees.
    const activity = await h.store.listActivity(s.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "OPEN", "CLOSED", "CLOSE_FILLED"]);
    expect(activity.find((a) => a.type === "CLOSED")!.payload).toMatchObject({ from: "OPEN", closeReason: "USER" });
    expect(activity.find((a) => a.type === "CLOSE_FILLED")!.payload).toMatchObject({
      closeReason: "USER",
      filledBaseLots: "10",
      exitPriceMicroUsd: "149250000",
      feeMicroUsd: "5224",
      openFeeMicroUsd: "5277",
      realisedPnlMicroUsd: "-160501",
      txSignature: null,
    });

    // No second close: it is not OPEN any more.
    await expect(h.paras.closePerp(s.id, "Wallet1111")).rejects.toThrow(/not OPEN/);
    expect((await h.store.getPaperPositions(s.id)).filter((p) => p.status === "closed")).toHaveLength(1);
    expect((await h.store.listActivity(s.id)).filter((a) => a.type === "CLOSE_FILLED")).toHaveLength(1);
  });
});

describe("Auto-close on resolution", () => {
  it("defaults auto_close on and closes an OPEN Perp Leg when the Market resolves", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);
    expect((await h.store.getStrategy(s.id))?.autoClose).toBe(true);

    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    const closed = await h.store.getStrategy(s.id);
    expect(closed).toMatchObject({ status: "CLOSED", closeReason: "RESOLVED" });
    expect((await h.store.getPaperPositions(s.id)).find((p) => p.kind === "perp")?.status).toBe("closed");

    const activity = await h.store.listActivity(s.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "OPEN", "CLOSED", "CLOSE_FILLED"]);
    expect(activity.find((a) => a.type === "CLOSED")!.payload).toMatchObject({
      from: "OPEN",
      closeReason: "RESOLVED",
      result: "yes",
    });
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "AUTO_CLOSED"]);
    expect(h.alerts[1]).toMatchObject({ strategyId: s.id, wallet: "Wallet1111", payload: { result: "yes" } });
  });

  it("leaves the position OPEN after resolution when auto_close is off", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h, { autoClose: false });

    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");
    expect((await h.store.getPaperPositions(s.id)).find((p) => p.kind === "perp")?.status).toBe("open");
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED"]);
  });

  it("forces auto_close off for RESOLVED_* Triggers", async () => {
    const odds = scriptedOdds({ closeTime: CLOSE });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await arm(h, { triggerType: "RESOLVED_YES", thresholdPpm: 0, autoClose: true });
    expect(s.autoClose).toBe(false);

    odds.set({ result: "yes" });
    await h.paras.keeperTick(); // fires → OPEN
    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");

    await h.paras.keeperTick(); // result still yes, but Auto-close is off
    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");
    expect((await h.store.getPaperPositions(s.id)).find((p) => p.kind === "perp")?.status).toBe("open");
  });

  it("two concurrent ticks Auto-close exactly once", async () => {
    const odds = gatedOdds({ probPpm: 800_000, result: null, closeTime: CLOSE, buyYesPriceMicroUsd: null, sellYesPriceMicroUsd: null });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);
    odds.set({ result: "yes" });
    odds.enableGate();

    await Promise.all([h.paras.keeperTick(), h.makeParas().keeperTick()]);

    expect((await h.store.getStrategy(s.id))?.status).toBe("CLOSED");
    const activity = await h.store.listActivity(s.id);
    expect(activity.filter((a) => a.type === "CLOSED")).toHaveLength(1);
    expect(activity.filter((a) => a.type === "CLOSE_FILLED")).toHaveLength(1);
    expect(h.alerts.filter((a) => a.type === "AUTO_CLOSED")).toHaveLength(1);
    expect((await h.store.getPaperPositions(s.id)).filter((p) => p.status === "closed")).toHaveLength(1);
  });

  it("never double-closes when a user close races Auto-close", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);
    odds.set({ result: "yes" });

    await Promise.allSettled([h.paras.closePerp(s.id, "Wallet1111"), h.paras.keeperTick()]);

    expect((await h.store.getStrategy(s.id))?.status).toBe("CLOSED");
    const activity = await h.store.listActivity(s.id);
    expect(activity.filter((a) => a.type === "CLOSED")).toHaveLength(1);
    expect(activity.filter((a) => a.type === "CLOSE_FILLED")).toHaveLength(1);
    expect((await h.store.getPaperPositions(s.id)).filter((p) => p.status === "closed")).toHaveLength(1);
  });
});

describe("sim liquidation", () => {
  it("LIQUIDATES a long when equity falls to maintenance", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const price = mutablePrice(MARK);
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      price: price.source,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);

    // Mark $100: PnL −$5.075, equity −$0.08 against $0.20 maintenance (2% of $10 notional).
    price.set(100_000_000n);
    await h.paras.keeperTick();

    const liquidated = await h.store.getStrategy(s.id);
    expect(liquidated?.status).toBe("LIQUIDATED");
    expect(liquidated?.closeReason).toBeNull();
    expect((await h.store.getPaperPositions(s.id)).find((p) => p.kind === "perp")?.status).toBe("closed");

    const activity = await h.store.listActivity(s.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "OPEN", "LIQUIDATED", "CLOSE_FILLED"]);
    expect(activity.find((a) => a.type === "LIQUIDATED")!.payload).toMatchObject({
      from: "OPEN",
      markPriceMicroUsd: "100000000",
      unrealisedPnlMicroUsd: "-5075000",
      equityMicroUsd: "-80277",
      maintenanceMicroUsd: "200000",
    });
    expect(activity.find((a) => a.type === "CLOSE_FILLED")!.payload).toMatchObject({
      closeReason: null,
      exitPriceMicroUsd: "99500000", // mark − half the slippage
      realisedPnlMicroUsd: "-5133760",
    });

    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "LIQUIDATED"]);
    expect(h.alerts[1]).toMatchObject({
      strategyId: s.id,
      payload: { equityMicroUsd: "-80277", maintenanceMicroUsd: "200000" },
    });
  });

  it("keeps a long OPEN when equity stays above maintenance", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const price = mutablePrice(MARK);
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      price: price.source,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);

    price.set(140_000_000n); // PnL −$1.075, equity $3.92 > $0.70 maintenance
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED"]);
  });

  it("LIQUIDATES a short when the mark rises", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const price = mutablePrice(MARK);
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      price: price.source,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h, { side: "short" });

    price.set(200_000_000n); // entry $149.25, PnL −$5.075
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("LIQUIDATED");
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "LIQUIDATED"]);
  });
});

describe("venue liquidation", () => {
  it("marks an OPEN Strategy LIQUIDATED when its position is gone on read", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    let positionGone = false;
    const perp: PerpExecutor = {
      openMarket: async () => ({ filledBaseLots: 10n, priceMicroUsd: MARK, feeMicroUsd: 1n, txSignature: "sig" }),
      close: async () => {
        throw new Error("nothing to close");
      },
      getPosition: async () =>
        positionGone ? null : { side: "long", sizeBaseLots: 10n, entryPriceMicroUsd: MARK },
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      perp,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await open(h);

    positionGone = true;
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("LIQUIDATED");
    const last = (await h.store.listActivity(s.id)).at(-1)!;
    expect(last).toMatchObject({ type: "LIQUIDATED", payload: { from: "OPEN", reason: "POSITION_GONE" } });
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "LIQUIDATED"]);
  });
});

describe("liquidation rule", () => {
  it("computes PnL and the breach against Phoenix maintenance margin (initial margin × maintenance bps)", () => {
    const base = {
      sizeBaseLots: 10n,
      entryPriceMicroUsd: 150_750_000n,
      baseLotsDecimals: 2,
      marginMicroUsd: 5_000_000n,
      feesMicroUsd: 5_277n,
      // SOL: 25x max → initial margin 4% of notional; maintenance 50% of that = 2%.
      maintenanceBps: 5000,
      maxLeverage: 25,
    };
    const long = liquidationCheck({ ...base, side: "long", markPriceMicroUsd: 100_000_000n });
    expect(long).toEqual({
      unrealisedPnlMicroUsd: -5_075_000n,
      equityMicroUsd: -80_277n,
      maintenanceMicroUsd: 200_000n, // 2% of the $10 notional at $100
      breached: true,
    });

    const short = liquidationCheck({ ...base, side: "short", markPriceMicroUsd: 200_000_000n });
    expect(short.unrealisedPnlMicroUsd).toBe(-4_925_000n);
    expect(short.breached).toBe(true);

    const safe = liquidationCheck({ ...base, side: "long", markPriceMicroUsd: 140_000_000n });
    expect(safe.breached).toBe(false);

    expect(
      positionPnlMicroUsd({
        side: "long",
        sizeBaseLots: 10n,
        entryPriceMicroUsd: 150_750_000n,
        priceMicroUsd: 149_250_000n,
        baseLotsDecimals: 2,
      }),
    ).toBe(-150_000n);
  });
});
