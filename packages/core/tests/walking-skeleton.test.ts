import { describe, expect, it } from "vitest";
import { createHarness, FED_25BPS_CUT, FED_EVENT } from "./harness";

const POLL_MS = 15_000;

describe("walking skeleton: replay-triggered paper long", () => {
  it("arms a PROB_ABOVE Strategy, fires after 2 confirmations, and ends OPEN with a paper SOL long", async () => {
    // SOL mark $150.00
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });

    const armed = await h.paras.armStrategy({
      wallet: "Wallet1111",
      thesis: "If 25 bps cut passes 75%, go 3x long SOL with $5",
      eventId: FED_EVENT,
      marketId: FED_25BPS_CUT,
      triggerType: "PROB_ABOVE",
      thresholdPpm: 750_000,
      symbol: "SOL",
      side: "long",
      marginMicroUsd: 5_000_000n,
      leverage: 3,
      slippageBps: 100,
      oddsSource: "replay",
      replayFile: "fed-25bps-cut.json",
      expiresAt: new Date("2026-12-09T23:59:00Z"),
    });
    expect(armed.status).toBe("ARMED");
    expect(armed.mode).toBe("paper");
    expect(armed.baseLots).toBe(10n); // $5 × 3 / $150 = 0.1 SOL = 10 lots of 0.01

    // Replay path: t0 60%, t15 70%, t30 78% (1st confirmation), t45 80% (2nd → fire)
    for (let i = 0; i < 3; i++) {
      await h.paras.keeperTick();
      h.clock.advance(POLL_MS);
    }
    expect((await h.store.getStrategy(armed.id))?.status).toBe("ARMED");
    expect((await h.store.getStrategy(armed.id))?.confirmationsSeen).toBe(1);

    await h.paras.keeperTick();

    const s = await h.store.getStrategy(armed.id);
    expect(s?.status).toBe("OPEN");

    // Fill at mark + half slippage (50 bps) against a long: $150.75. Notional 0.1 × 150.75 = $15.075.
    // Fee = 15.075 × 0.00035 = $0.00527625 → 5277 micro-USD (rounded up, against the trader).
    const exec = await h.store.getExecution(armed.id);
    expect(exec).toMatchObject({
      attempts: 1,
      filledBaseLots: 10n,
      fillPriceMicroUsd: 150_750_000n,
      feeMicroUsd: 5_277n,
      mode: "paper",
    });

    const positions = await h.store.getPaperPositions(armed.id);
    expect(positions).toEqual([
      expect.objectContaining({
        kind: "perp",
        side: "long",
        size: 10n,
        entryPriceMicroUsd: 150_750_000n,
        status: "open",
      }),
    ]);

    const activity = await h.store.listActivity(armed.id);
    expect(activity.map((a) => a.type)).toEqual(["ARMED", "EXECUTING", "OPEN"]);
    expect(activity.every((a) => a.mode === "paper" && a.wallet === "Wallet1111")).toBe(true);

    expect(h.alerts).toEqual([
      expect.objectContaining({ type: "PERP_OPENED", strategyId: armed.id, wallet: "Wallet1111", mode: "paper" }),
    ]);

    // Replay odds are scripted, not Market history: they never reach odds_snapshots.
    expect(await h.store.getOddsSnapshots(FED_25BPS_CUT)).toEqual([]);
  });
});

describe("executions", () => {
  it("allows only one executions row per Strategy", async () => {
    const h = await createHarness({ markPriceMicroUsd: 150_000_000n });
    const s = await h.paras.armStrategy({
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
      oddsSource: "replay",
      replayFile: "fed-25bps-cut.json",
      expiresAt: new Date("2026-12-09T23:59:00Z"),
    });
    await h.store.startExecution(s.id, "paper");
    await expect(h.store.startExecution(s.id, "paper")).rejects.toThrow();
  });
});
