import { describe, expect, it } from "vitest";
import type { ArmStrategyInput, OddsSource, PerpExecutor, Store } from "../index";
import { FED_25BPS_CUT, FED_EVENT, createHarness, scriptedOdds } from "./harness";

const POLL_MS = 15_000;
const MARK = 150_000_000n; // $150.00
const CLOSE = new Date("2026-12-09T00:00:00Z"); // > arm time (2026-12-08T12:00:00Z)

async function arm(
  h: Awaited<ReturnType<typeof createHarness>>,
  overrides: Partial<ArmStrategyInput> = {},
) {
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

describe("cancel", () => {
  it("cancels an ARMED Strategy and is scoped to the owning wallet", async () => {
    const odds = scriptedOdds({ probPpm: 100_000, closeTime: CLOSE });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const armed = await arm(h);

    await expect(h.paras.cancelStrategy(armed.id, "OtherWallet")).rejects.toThrow(/another wallet/);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");

    const cancelled = await h.paras.cancelStrategy(armed.id, "Wallet1111");
    expect(cancelled.status).toBe("CANCELLED");
    expect((await h.store.listActivity(armed.id)).map((a) => a.type)).toEqual(["ARMED", "CANCELLED"]);

    // No longer ARMED: nothing to cancel, and the keeper ignores it.
    await expect(h.paras.cancelStrategy(armed.id, "Wallet1111")).rejects.toThrow(/not ARMED/);
    expect((await h.paras.keeperTick()).armedCount).toBe(0);
  });
});

describe("expiry", () => {
  it("EXPIRES an ARMED Probability Strategy at the Market close time without executing", async () => {
    const odds = scriptedOdds({ probPpm: 100_000, closeTime: new Date("2026-12-08T12:10:00Z") });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const armed = await arm(h, { thresholdPpm: 750_000 });
    expect(armed.expiresAt).toEqual(new Date("2026-12-08T12:10:00Z"));

    await h.paras.keeperTick();
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");

    h.clock.advance(10 * 60_000); // exactly close time
    const tick = await h.paras.keeperTick();

    expect(tick.fired).toEqual([]);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("EXPIRED");
    expect(await h.store.getExecution(armed.id)).toBeNull();
    const activity = await h.store.listActivity(armed.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXPIRED"]);
    expect(activity[1]!.payload).toMatchObject({ reason: "MARKET_CLOSED" });
    expect(h.alerts).toEqual([expect.objectContaining({ type: "EXPIRED", strategyId: armed.id, mode: "paper" })]);
  });

  it("RESOLVED_* waits past closeTime for the result", async () => {
    const odds = scriptedOdds({ closeTime: new Date("2026-12-08T12:10:00Z") });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const armed = await arm(h, { triggerType: "RESOLVED_YES", thresholdPpm: 0 });

    h.clock.advance(60 * 60_000); // long past close, still unresolved
    await h.paras.keeperTick();
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");
  });

  it("EXPIRES a RESOLVED_* Strategy when the result does not match", async () => {
    const odds = scriptedOdds({ closeTime: new Date("2026-12-08T12:10:00Z") });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    // Default confirmations: 2.
    const armed = await arm(h, { triggerType: "RESOLVED_NO", thresholdPpm: 0 });

    h.clock.advance(60 * 60_000);
    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    expect((await h.store.getStrategy(armed.id))?.status).toBe("EXPIRED");
    const activity = await h.store.listActivity(armed.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXPIRED"]);
    expect(activity[1]!.payload).toMatchObject({ reason: "RESULT_MISMATCH", result: "yes" });
    expect(await h.store.getExecution(armed.id)).toBeNull();
  });
});

describe("resolution triggers", () => {
  it("RESOLVED_YES fires after confirmations even when the result arrives past closeTime", async () => {
    const odds = scriptedOdds({ closeTime: new Date("2026-12-08T12:10:00Z") });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    const armed = await arm(h, { triggerType: "RESOLVED_YES", thresholdPpm: 0 });

    h.clock.advance(60 * 60_000);
    await h.paras.keeperTick(); // unresolved: wait
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");

    odds.set({ result: "yes" });
    await h.paras.keeperTick(); // confirmation 1
    expect((await h.store.getStrategy(armed.id))?.confirmationsSeen).toBe(1);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");

    await h.paras.keeperTick(); // confirmation 2 → fire
    const s = await h.store.getStrategy(armed.id);
    expect(s?.status).toBe("OPEN");

    const exec = await h.store.getExecution(armed.id);
    expect(exec).toMatchObject({ attempts: 1, filledBaseLots: 10n });
    expect(await h.store.getPaperPositions(armed.id)).toHaveLength(1);
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED"]);
    expect((await h.store.listActivity(armed.id)).map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "OPEN"]);
  });

  it("RESOLVED_NO fires on a no result", async () => {
    const odds = scriptedOdds({ closeTime: CLOSE, result: "no" });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const armed = await arm(h, { triggerType: "RESOLVED_NO", thresholdPpm: 0 });

    await h.paras.keeperTick();
    expect((await h.store.getStrategy(armed.id))?.status).toBe("OPEN");
  });
});

describe("confirmations", () => {
  it("a null Probability resets the count and the Strategy fires at most once", async () => {
    const odds = scriptedOdds({ probPpm: 100_000, closeTime: CLOSE });
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds.source });
    // PROB_BELOW: prob ≤ 250_000 holds.
    const armed = await arm(h, { triggerType: "PROB_BELOW", thresholdPpm: 250_000 });

    await h.paras.keeperTick(); // hold → 1
    expect((await h.store.getStrategy(armed.id))?.confirmationsSeen).toBe(1);

    odds.set({ probPpm: null });
    await h.paras.keeperTick(); // reset → 0
    expect((await h.store.getStrategy(armed.id))?.confirmationsSeen).toBe(0);

    odds.set({ probPpm: 100_000 });
    await h.paras.keeperTick(); // 1
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");

    await h.paras.keeperTick(); // 2 → fire
    expect((await h.store.getStrategy(armed.id))?.status).toBe("OPEN");

    // Fires at most once: no second execution, position, or OPEN.
    for (let i = 0; i < 3; i++) {
      await h.paras.keeperTick();
      h.clock.advance(POLL_MS);
    }
    expect((await h.store.getExecution(armed.id))?.attempts).toBe(1);
    expect(await h.store.getPaperPositions(armed.id)).toHaveLength(1);
    expect((await h.store.listActivity(armed.id)).filter((a) => a.type === "OPEN")).toHaveLength(1);
    expect(h.alerts.filter((a) => a.type === "PERP_OPENED")).toHaveLength(1);
  });
});

describe("fills", () => {
  it("a partial fill of ≥ 1 lot opens at the filled size with an activity note", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    let storeRef!: Store;
    const perp: PerpExecutor = {
      async openMarket(p) {
        await storeRef.insertPaperPosition({
          strategyId: p.strategyId,
          kind: "perp",
          side: p.side,
          size: 3n,
          entryPriceMicroUsd: 150_750_000n,
          status: "open",
          openedAt: new Date("2026-12-08T12:00:00Z"),
        });
        return { filledBaseLots: 3n, priceMicroUsd: 150_750_000n, feeMicroUsd: 1_582n, txSignature: null };
      },
      async close() {
        throw new Error("not used");
      },
      async getPosition() {
        return null;
      },
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      perp,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    storeRef = h.store;
    const armed = await arm(h);

    await h.paras.keeperTick();

    const s = await h.store.getStrategy(armed.id);
    expect(s?.status).toBe("OPEN");
    expect((await h.store.getExecution(armed.id))?.filledBaseLots).toBe(3n);
    const positions = await h.store.getPaperPositions(armed.id);
    expect(positions).toEqual([expect.objectContaining({ kind: "perp", size: 3n, status: "open" })]);

    const open = (await h.store.listActivity(armed.id)).find((a) => a.type === "OPEN")!;
    expect(open.payload).toMatchObject({ note: "PARTIAL_FILL", requestedBaseLots: "10", filledBaseLots: "3" });
  });

  it("retries a zero fill on the injected Clock and FAILS after 3 attempts", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    let calls = 0;
    const perp: PerpExecutor = {
      async openMarket() {
        calls += 1;
        return { filledBaseLots: 0n, priceMicroUsd: 0n, feeMicroUsd: 0n, txSignature: null };
      },
      async close() {
        throw new Error("not used");
      },
      async getPosition() {
        return null;
      },
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      perp,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const armed = await arm(h);

    await h.paras.keeperTick(); // attempt 1 fails
    expect((await h.store.getStrategy(armed.id))?.status).toBe("EXECUTING");
    expect(await h.store.getExecution(armed.id)).toMatchObject({ attempts: 1, filledBaseLots: null });
    expect((await h.store.getExecution(armed.id))?.lastError).toMatch(/ZERO_FILL/);

    h.clock.advance(4_000); // not yet: backoff is 5s on the injected Clock
    await h.paras.keeperTick();
    expect(calls).toBe(1);
    expect((await h.store.getExecution(armed.id))?.attempts).toBe(1);

    h.clock.advance(1_000); // t = 5s
    await h.paras.keeperTick();
    expect(calls).toBe(2);
    expect((await h.store.getExecution(armed.id))?.attempts).toBe(2);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("EXECUTING");

    h.clock.advance(5_000); // t = 10s
    const tick = await h.paras.keeperTick();
    expect(calls).toBe(3);
    expect((await h.store.getExecution(armed.id))?.attempts).toBe(3);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("FAILED");
    expect(tick.fired).toEqual([]);

    const activity = await h.store.listActivity(armed.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "EXECUTION_RETRY", "EXECUTION_RETRY", "FAILED"]);
    expect(h.alerts.map((a) => a.type)).toEqual(["FAILED"]);
    expect(await h.store.getPaperPositions(armed.id)).toEqual([]);

    // FAILED is terminal: no more attempts.
    h.clock.advance(60_000);
    await h.paras.keeperTick();
    expect(calls).toBe(3);
  });
});

describe("concurrency", () => {
  it("two concurrent ticks claim an ARMED Strategy exactly once", async () => {
    // Barrier: both ticks read the ARMED row (listArmed precedes the snapshot)
    // and only then race on the claim.
    const snapshot = {
      probPpm: 800_000,
      buyYesPriceMicroUsd: null,
      sellYesPriceMicroUsd: null,
      result: null,
      closeTime: CLOSE,
    };
    let arrivals = 0;
    let gated = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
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

    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const armed = await arm(h);
    gated = true;

    const ticks = await Promise.all([h.paras.keeperTick(), h.makeParas().keeperTick()]);

    expect(arrivals).toBe(2);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("OPEN");
    expect(await h.store.getExecution(armed.id)).toMatchObject({ attempts: 1, filledBaseLots: 10n });
    expect(await h.store.getPaperPositions(armed.id)).toHaveLength(1);
    expect((await h.store.listActivity(armed.id)).map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "OPEN"]);
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED"]);
    expect(ticks.flatMap((t) => t.fired)).toEqual([armed.id]);
  });

  it("two concurrent ticks retry an EXECUTING Strategy exactly once", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    let calls = 0;
    const perp: PerpExecutor = {
      async openMarket() {
        calls += 1;
        return { filledBaseLots: 0n, priceMicroUsd: 0n, feeMicroUsd: 0n, txSignature: null };
      },
      async close() {
        throw new Error("not used");
      },
      async getPosition() {
        return null;
      },
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      perp,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const armed = await arm(h);
    await h.paras.keeperTick(); // attempt 1
    expect(calls).toBe(1);

    h.clock.advance(5_000);
    await Promise.all([h.paras.keeperTick(), h.makeParas().keeperTick()]);

    expect(calls).toBe(2);
    expect((await h.store.getExecution(armed.id))?.attempts).toBe(2);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("EXECUTING");

    // Next eligible tick is the third and final attempt.
    h.clock.advance(5_000);
    await h.paras.keeperTick();
    expect(calls).toBe(3);
    expect((await h.store.getStrategy(armed.id))?.status).toBe("FAILED");
  });

  it("never retries an attempt that is still in flight, however long it takes", async () => {
    // A live order can take longer than the 5s backoff. A second tick must not
    // treat the in-flight attempt as failed and place another order.
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    let calls = 0;
    let finish!: () => void;
    const inFlight = new Promise<void>((resolve) => (finish = resolve));
    const perp: PerpExecutor = {
      async openMarket() {
        calls += 1;
        await inFlight;
        return { filledBaseLots: 10n, priceMicroUsd: MARK, feeMicroUsd: 1n, txSignature: "sig" };
      },
      async close() {
        throw new Error("not used");
      },
      async getPosition() {
        return null;
      },
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      perp,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const armed = await arm(h);

    const slowTick = h.paras.keeperTick(); // claims, attempt 1 hangs
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);

    h.clock.advance(60_000); // well past the backoff
    await h.makeParas().keeperTick();
    expect(calls).toBe(1);

    finish();
    await slowTick;
    expect((await h.store.getStrategy(armed.id))?.status).toBe("OPEN");
    expect(await h.store.getExecution(armed.id)).toMatchObject({ attempts: 1, filledBaseLots: 10n });
    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED"]);
  });
});

describe("tick isolation", () => {
  it("one Strategy's odds failure does not stop the others firing", async () => {
    const good = {
      probPpm: 800_000,
      buyYesPriceMicroUsd: null,
      sellYesPriceMicroUsd: null,
      result: null,
      closeTime: CLOSE,
    };
    let down = false;
    const odds: OddsSource = {
      async getMarketSnapshot(marketId) {
        if (down && marketId === "BROKEN") throw new Error("odds down");
        return good;
      },
    };
    const h = await createHarness({ markPriceMicroUsd: MARK, liveOdds: odds, env: { PARAS_TRIGGER_CONFIRMATIONS: "1" } });
    const broken = await arm(h, { marketId: "BROKEN" });
    const ok = await arm(h);
    down = true;

    const tick = await h.paras.keeperTick();

    expect(tick.fired).toEqual([ok.id]);
    expect(tick.errors).toEqual([{ strategyId: broken.id, error: "odds down" }]);
    expect((await h.store.getStrategy(broken.id))?.status).toBe("ARMED");
  });
});
