import { describe, expect, it } from "vitest";
import { yesPositionValueMicroUsd, yesSettlementMicroUsd } from "../domain";
import type { ArmStrategyInput, MarketSnapshot, OddsSource, PredictionExecutor } from "../index";
import { createHarness, FED_25BPS_CUT, FED_EVENT, scriptedOdds } from "./harness";

const MARK = 150_000_000n; // $150.00 SOL
const CLOSE = new Date("2026-12-09T00:00:00Z");
const BUY_YES = 600_000n; // $0.60
const SELL_YES = 580_000n; // $0.58
const YES_USD = 3_000_000n; // $3.00
const SHARES = 5_000_000n; // $3 / $0.60 = 5 shares (micro-shares)

function armInput(over: Partial<ArmStrategyInput> = {}): ArmStrategyInput {
  return {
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
    yesMicroUsd: YES_USD,
    oddsSource: "live",
    ...over,
  };
}

function yesOdds(initial: Partial<MarketSnapshot> = {}) {
  return scriptedOdds({
    probPpm: 600_000,
    buyYesPriceMicroUsd: BUY_YES,
    sellYesPriceMicroUsd: SELL_YES,
    closeTime: CLOSE,
    ...initial,
  });
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function yesPosition(h: Harness, strategyId: string) {
  return (await h.store.getPaperPositions(strategyId)).find((p) => p.kind === "yes")!;
}

describe("YES Leg value", () => {
  it("marks at the sell price and settles at $1 / $0", () => {
    expect(yesPositionValueMicroUsd(SHARES, SELL_YES)).toBe(2_900_000n); // $2.90
    expect(yesSettlementMicroUsd(SHARES, "yes")).toBe(5_000_000n); // $5.00
    expect(yesSettlementMicroUsd(SHARES, "no")).toBe(0n);
  });
});

describe("arming with a YES Leg", () => {
  it("buys at the YES buy price, stores the order with its Mode, and marks at the sell price", async () => {
    const odds = yesOdds();
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });

    const s = await h.paras.armStrategy(armInput());

    expect(s).toMatchObject({ status: "ARMED", mode: "paper", yesMicroUsd: YES_USD });

    // usd / price = 3_000_000 × 1e6 / 600_000 = 5_000_000 micro-shares.
    expect(await h.store.getPredictionOrders(s.id)).toEqual([
      expect.objectContaining({
        strategyId: s.id,
        mode: "paper",
        jupiterOrderId: null,
        txSignature: null,
        shares: SHARES,
        avgPriceMicroUsd: BUY_YES,
        status: "filled",
      }),
    ]);
    expect(await yesPosition(h, s.id)).toMatchObject({
      kind: "yes",
      side: "long",
      size: SHARES,
      entryPriceMicroUsd: BUY_YES,
      status: "open",
    });

    const activity = await h.store.listActivity(s.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "YES_OPENED"]);
    expect(activity[1]!.payload).toMatchObject({
      usdMicroUsd: "3000000",
      shares: "5000000",
      avgPriceMicroUsd: "600000",
      markPriceMicroUsd: "580000",
      markValueMicroUsd: "2900000",
    });
  });

  it("defaults the mark to the buy price when the source has no sell price", async () => {
    const odds = yesOdds({ sellYesPriceMicroUsd: null });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const s = await h.paras.armStrategy(armInput());

    const opened = (await h.store.listActivity(s.id)).find((a) => a.type === "YES_OPENED")!;
    expect(opened.payload).toMatchObject({ markPriceMicroUsd: "600000", markValueMicroUsd: "3000000" });
  });

  it("arms without a YES Leg when none is requested", async () => {
    const odds = yesOdds();
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const s = await h.paras.armStrategy(armInput({ yesMicroUsd: undefined }));

    expect(s.yesMicroUsd).toBeNull();
    expect(await h.store.getPredictionOrders(s.id)).toEqual([]);
    expect((await h.store.getPaperPositions(s.id)).filter((p) => p.kind === "yes")).toEqual([]);
    expect((await h.store.listActivity(s.id)).map((a) => a.type)).toEqual(["ARMED"]);
  });

  it("rejects a non-positive YES amount before arming", async () => {
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: yesOdds().source });
    await expect(h.paras.armStrategy(armInput({ yesMicroUsd: 0n }))).rejects.toMatchObject({
      code: "INVALID_YES_AMOUNT",
      details: { yesMicroUsd: "0" },
    });
  });
});

describe("YES Leg failures never block arming", () => {
  it("logs a missing YES buy price to activity and leaves the Strategy ARMED", async () => {
    const odds = yesOdds({ buyYesPriceMicroUsd: null });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });

    const s = await h.paras.armStrategy(armInput());

    expect(s.status).toBe("ARMED");
    expect(s.yesMicroUsd).toBe(YES_USD);
    expect(await h.store.getPredictionOrders(s.id)).toEqual([]);
    expect((await h.store.getPaperPositions(s.id)).filter((p) => p.kind === "yes")).toEqual([]);

    const activity = await h.store.listActivity(s.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "YES_LEG_FAILED"]);
    expect(activity[1]!.payload).toMatchObject({ usdMicroUsd: "3000000" });
    expect(activity[1]!.payload.error).toMatch(/NO_YES_BUY_PRICE/);
  });

  it("logs an executor error and keeps arming", async () => {
    const prediction: PredictionExecutor = {
      async buyYes() {
        throw new Error("jupiter order rejected");
      },
    };
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: yesOdds().source, prediction });

    const s = await h.paras.armStrategy(armInput());

    expect(s.status).toBe("ARMED");
    const failed = (await h.store.listActivity(s.id)).find((a) => a.type === "YES_LEG_FAILED")!;
    expect(failed.payload).toMatchObject({ error: "jupiter order rejected", usdMicroUsd: "3000000" });
  });

  it("a live YES Leg rejects but arming still succeeds (live executor lands in #13)", async () => {
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: yesOdds().source,
      env: { PARAS_MODE: "live" },
    });

    const s = await h.paras.armStrategy(armInput());

    expect(s).toMatchObject({ status: "ARMED", mode: "live" });
    expect(await h.store.getPredictionOrders(s.id)).toEqual([]);
    const failed = (await h.store.listActivity(s.id)).find((a) => a.type === "YES_LEG_FAILED")!;
    expect(failed.payload.error).toMatch(/Live YES execution not implemented/);
  });
});

describe("YES Leg settlement", () => {
  it.each([
    { result: "yes" as const, settlementPriceMicroUsd: "1000000", payoutMicroUsd: "5000000" },
    { result: "no" as const, settlementPriceMicroUsd: "0", payoutMicroUsd: "0" },
  ])("settles at $1 / $0 on a $result result, exactly once", async ({ result, settlementPriceMicroUsd, payoutMicroUsd }) => {
    const odds = yesOdds();
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const s = await h.paras.armStrategy(armInput());

    await h.paras.keeperTick(); // unresolved: nothing settles
    expect((await yesPosition(h, s.id)).status).toBe("open");

    odds.set({ result });
    await h.paras.keeperTick();

    const position = await yesPosition(h, s.id);
    expect(position).toMatchObject({ status: "closed", closedAt: h.clock.now() });
    expect((await h.store.getPredictionOrders(s.id))[0]).toMatchObject({ status: "settled" });

    const settled = (await h.store.listActivity(s.id)).filter((a) => a.type === "YES_SETTLED");
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({ result, settlementPriceMicroUsd, payoutMicroUsd });

    // Idempotent: a later tick neither re-closes nor re-logs.
    h.clock.advance(15_000);
    await h.paras.keeperTick();
    expect((await h.store.listActivity(s.id)).filter((a) => a.type === "YES_SETTLED")).toHaveLength(1);
  });

  it("settles while the Perp Leg is OPEN", async () => {
    const odds = yesOdds({ probPpm: 800_000 });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    // Auto-close off so the Perp Leg stays OPEN through resolution.
    const s = await h.paras.armStrategy(armInput({ autoClose: false }));

    await h.paras.keeperTick(); // Trigger fires: Perp Leg OPEN
    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");

    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("OPEN");
    expect((await yesPosition(h, s.id)).status).toBe("closed");
    expect((await h.store.getPredictionOrders(s.id))[0]).toMatchObject({ status: "settled" });
  });

  it("settles for a CANCELLED Strategy", async () => {
    const odds = yesOdds();
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const s = await h.paras.armStrategy(armInput());
    await h.paras.cancelStrategy(s.id, "Wallet1111");

    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("CANCELLED");
    expect((await yesPosition(h, s.id)).status).toBe("closed");
    expect((await h.store.listActivity(s.id)).map((a) => a.type)).toEqual([
      "ARMED",
      "YES_OPENED",
      "CANCELLED",
      "YES_SETTLED",
    ]);
  });

  it("settles for an EXPIRED Strategy", async () => {
    const odds = yesOdds({ probPpm: 100_000, closeTime: new Date("2026-12-08T12:10:00Z") });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const s = await h.paras.armStrategy(armInput());

    h.clock.advance(10 * 60_000); // past closeTime, no trigger
    await h.paras.keeperTick();
    expect((await h.store.getStrategy(s.id))?.status).toBe("EXPIRED");

    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(s.id))?.status).toBe("EXPIRED");
    expect((await yesPosition(h, s.id)).status).toBe("closed");
  });

  it("two concurrent ticks settle the YES Leg exactly once", async () => {
    // Both ticks must list the open position before either claims it.
    let gated = false;
    let arrivals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const snapshot = {
      probPpm: 600_000,
      buyYesPriceMicroUsd: BUY_YES,
      sellYesPriceMicroUsd: SELL_YES,
      result: "yes" as const,
      closeTime: CLOSE,
    };
    const odds: OddsSource = {
      async getMarketSnapshot() {
        if (gated) {
          arrivals += 1;
          if (arrivals === 2) release();
          await gate;
        }
        return snapshot;
      },
    };

    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds });
    const s = await h.paras.armStrategy(armInput());
    await h.paras.cancelStrategy(s.id, "Wallet1111");
    gated = true;

    await Promise.all([h.paras.keeperTick(), h.makeParas().keeperTick()]);

    expect(arrivals).toBe(2);
    expect((await h.store.getPredictionOrders(s.id))[0]).toMatchObject({ status: "settled" });
    expect(await h.store.listActivity(s.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "YES_SETTLED" })]),
    );
    expect((await h.store.listActivity(s.id)).filter((a) => a.type === "YES_SETTLED")).toHaveLength(1);
  });
});
