import { describe, expect, it } from "vitest";
import { createApi, createAuth, createOnboarding, createParas, MAX_EXECUTION_ATTEMPTS, RETRY_BACKOFF_MS, type EventCatalog } from "../index";
import {
  createHarness,
  fakeLivePerp,
  fakePhoenix,
  fakeSubaccounts,
  scriptedOdds,
  signMessage,
  wallet,
  FED_25BPS_CUT,
  FED_EVENT,
} from "./harness";

const KEEPER = "KeeperPubkey1111111111111111111111111111111";
const CLOSE = new Date("2026-12-09T00:00:00Z");
const SIG = "5fakeSignature";
const WALLET = "Wallet1111";

const noEvents: EventCatalog = {
  listCategories: async () => [],
  listEvents: async () => [],
  getEvent: async () => {
    throw new Error("no events");
  },
};

const strategyInput = (w: string) => ({
  wallet: w,
  eventId: FED_EVENT,
  marketId: FED_25BPS_CUT,
  triggerType: "PROB_ABOVE" as const,
  thresholdPpm: 750_000,
  symbol: "SOL",
  side: "long" as const,
  marginMicroUsd: 5_000_000n,
  leverage: 3,
  slippageBps: 100,
  oddsSource: "live" as const,
});

async function setup(over: { perp?: ReturnType<typeof fakeLivePerp>; mode?: "live" | "paper" } = {}) {
  const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
  const perp = over.perp ?? fakeLivePerp();
  const subaccounts = fakeSubaccounts();
  const h = await createHarness({
    env: { PARAS_MODE: over.mode ?? "live", PARAS_TRIGGER_CONFIRMATIONS: "1" },
    liveOdds: odds.source,
    perp: perp.executor,
    subaccounts: subaccounts.state,
  });
  const phoenix = fakePhoenix();
  const onboarding = createOnboarding({ ports: h.ports, chain: phoenix.chain, keeper: KEEPER, referralCode: "PARAS" });
  const api = createApi({
    paras: h.paras,
    auth: createAuth({ store: h.store, clock: h.clock, secret: "test-session-secret-0123456789abcdef", domain: "paras.test" }),
    events: noEvents,
    onboarding,
  });

  /** An armed Live Strategy with its Sub-account row; `delegated` mirrors a synced delegation to the Keeper. */
  const armed = async (w: string, opts: { delegated?: boolean; subaccountIndex?: number } = {}) => {
    const s = await h.paras.armStrategy(strategyInput(w));
    await h.store.insertPhoenixAccount(
      { strategyId: s.id, wallet: w, symbol: "SOL", subaccountIndex: opts.subaccountIndex ?? 1 },
      h.clock.now(),
    );
    if (opts.delegated !== false) await h.store.setDelegation(s.id, KEEPER, h.clock.now());
    return s;
  };
  const status = async (id: string) => (await h.store.getStrategy(id))!.status;
  const types = async (id: string) => (await h.store.listActivity(id)).map((a) => a.type);
  const signIn = async () => {
    const w = wallet();
    const { message } = (await api.challenge({ wallet: w.address })).body as { message: string };
    const res = await api.signIn({ message, signature: signMessage(w.key, message) });
    return { ...w, token: res.session!.token };
  };
  return { h, odds, perp, subaccounts, phoenix, api, armed, status, types, signIn };
}
type T = Awaited<ReturnType<typeof setup>>;

describe("Keeper skips undelegated Live Strategies", () => {
  it("does not trigger an order until the Sub-account is delegated to the Keeper, then fires", async () => {
    const t = await setup();
    const s = await t.armed(WALLET, { delegated: false });

    const first = await t.h.paras.keeperTick();
    expect(first).toMatchObject({ fired: [], errors: [], skipped: [s.id] });
    expect(await t.status(s.id)).toBe("ARMED");
    expect(t.perp.calls).toEqual([]);

    await t.h.store.setDelegation(s.id, KEEPER, t.h.clock.now());
    const second = await t.h.paras.keeperTick();
    expect(second).toMatchObject({ fired: [s.id], skipped: [] });
    expect(await t.status(s.id)).toBe("OPEN");
    expect(t.perp.calls).toEqual([{ call: "open", strategyId: s.id }]);
  });

  it("skips a Live Strategy with no Sub-account row at all", async () => {
    const t = await setup();
    const s = await t.h.paras.armStrategy(strategyInput(WALLET));
    expect(await t.h.paras.keeperTick()).toMatchObject({ fired: [], skipped: [s.id] });
    expect(t.perp.calls).toEqual([]);
  });

  it("still expires an undelegated Strategy when the Market closes", async () => {
    const t = await setup();
    const s = await t.armed(WALLET, { delegated: false });
    t.h.clock.advance(13 * 3_600_000); // past CLOSE
    await t.h.paras.keeperTick();
    expect(await t.status(s.id)).toBe("EXPIRED");
  });

  it("does not skip Paper Strategies (they have no Sub-account)", async () => {
    const t = await setup({ mode: "paper" });
    const s = await t.h.paras.armStrategy(strategyInput(WALLET));
    expect(await t.h.paras.keeperTick()).toMatchObject({ fired: [s.id], skipped: [] });
  });
});

describe("Live Perp lifecycle over the executor port", () => {
  it("opens then user-closes, recording the transaction signature in activity", async () => {
    const t = await setup();
    const s = await t.armed(WALLET);
    await t.h.paras.keeperTick();
    await t.h.paras.closePerp(s.id, WALLET);

    expect(await t.status(s.id)).toBe("CLOSED");
    expect(t.perp.calls.map((c) => c.call)).toEqual(["open", "close"]);
    const activity = await t.h.store.listActivity(s.id);
    expect(activity.find((a) => a.type === "OPEN")!.payload).toMatchObject({ txSignature: SIG });
    expect(activity.find((a) => a.type === "CLOSE_FILLED")!.payload).toMatchObject({ txSignature: SIG });
  });

  it("detects liquidation from the position read: the position is gone, so OPEN becomes LIQUIDATED", async () => {
    const t = await setup();
    const s = await t.armed(WALLET);
    await t.h.paras.keeperTick();
    t.perp.positions.delete(s.id); // the venue liquidated it

    await t.h.paras.keeperTick();
    expect(await t.status(s.id)).toBe("LIQUIDATED");
    expect(t.h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "LIQUIDATED"]);
    expect(t.perp.calls.map((c) => c.call)).toEqual(["open"]); // no close order for a vanished position
  });

  it("two concurrent ticks open and close exactly once", async () => {
    const t = await setup();
    const s = await t.armed(WALLET);
    const other = t.h.makeParas();
    await Promise.all([t.h.paras.keeperTick(), other.keeperTick()]);
    expect(t.perp.calls.filter((c) => c.call === "open")).toHaveLength(1);

    t.odds.set({ result: "yes" });
    await Promise.all([t.h.paras.keeperTick(), other.keeperTick()]);
    expect(await t.status(s.id)).toBe("CLOSED");
    expect(t.perp.calls.filter((c) => c.call === "close")).toHaveLength(1);
  });
});

function failingPerp() {
  const real = fakeLivePerp();
  return { ...real, executor: { ...real.executor, openMarket: async () => Promise.reject(new Error("chain down")) } };
}

describe("Withdraw to main flag", () => {
  const ends: [string, (t: T, id: string) => Promise<void>][] = [
    ["CANCELLED", async (t, id) => void (await t.h.paras.cancelStrategy(id, WALLET))],
    [
      "EXPIRED",
      async (t) => {
        t.odds.set({ probPpm: 100_000 });
        t.h.clock.advance(13 * 3_600_000);
        await t.h.paras.keeperTick();
      },
    ],
    [
      "CLOSED",
      async (t, id) => {
        await t.h.paras.keeperTick();
        await t.h.paras.closePerp(id, WALLET);
      },
    ],
    [
      "LIQUIDATED",
      async (t, id) => {
        await t.h.paras.keeperTick();
        t.perp.positions.delete(id);
        await t.h.paras.keeperTick();
      },
    ],
    [
      "FAILED",
      async (t) => {
        for (let i = 0; i < MAX_EXECUTION_ATTEMPTS + 1; i++) {
          await t.h.paras.keeperTick();
          t.h.clock.advance(RETRY_BACKOFF_MS + 1);
        }
      },
    ],
  ];

  it.each(ends)("flags a %s Strategy once when its Sub-account still holds collateral", async (end, drive) => {
    const t = await setup({ perp: end === "FAILED" ? failingPerp() : undefined });
    const s = await t.armed(WALLET);
    t.subaccounts.set(WALLET, 1, 4_900_000n);

    await drive(t, s.id);
    expect(await t.status(s.id)).toBe(end);

    // More ticks, two of them concurrent: the flag and its activity row appear exactly once.
    const other = t.h.makeParas();
    await Promise.all([t.h.paras.keeperTick(), other.keeperTick()]);
    await t.h.paras.keeperTick();
    const flagged = (await t.h.store.listActivity(s.id)).filter((a) => a.type === "WITHDRAW_TO_MAIN_NEEDED");
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.payload).toMatchObject({ subaccountIndex: 1, collateralMicroUsd: "4900000" });
    expect((await t.h.store.getPhoenixAccount(s.id))!.withdrawNeededAt).not.toBeNull();
  });

  it("marks an ended Strategy with an empty Sub-account swept, without a flag", async () => {
    const t = await setup();
    const s = await t.armed(WALLET);
    await t.h.paras.cancelStrategy(s.id, WALLET);
    await t.h.paras.keeperTick();
    const account = (await t.h.store.getPhoenixAccount(s.id))!;
    expect(account.withdrawNeededAt).toBeNull();
    expect(account.sweptAt).not.toBeNull();
    expect(await t.types(s.id)).not.toContain("WITHDRAW_TO_MAIN_NEEDED");
  });

  it("never flags a Live Strategy still in flight, nor anything in Paper", async () => {
    const t = await setup();
    const s = await t.armed(WALLET);
    t.subaccounts.set(WALLET, 1, 4_900_000n);
    await t.h.paras.keeperTick(); // OPEN
    await t.h.paras.keeperTick();
    expect(await t.status(s.id)).toBe("OPEN");
    expect(await t.types(s.id)).not.toContain("WITHDRAW_TO_MAIN_NEEDED");

    const paper = await setup({ mode: "paper" });
    const ps = await paper.h.paras.armStrategy(strategyInput(WALLET));
    await paper.h.paras.cancelStrategy(ps.id, WALLET);
    await paper.h.paras.keeperTick();
    expect(await paper.types(ps.id)).toEqual(["ARMED", "CANCELLED"]);
  });

  it("a collateral read failure is reported for that Strategy and does not block the tick", async () => {
    const t = await setup();
    const s = await t.armed(WALLET);
    await t.h.paras.cancelStrategy(s.id, WALLET);
    const broken = { collateralMicroUsd: async () => Promise.reject(new Error("rpc 429")) };
    const result = await createParas({ ...t.h.ports, subaccounts: broken }).keeperTick();
    expect(result.errors).toEqual([{ strategyId: s.id, error: "rpc 429" }]);
    expect((await t.h.store.getPhoenixAccount(s.id))!.sweptAt).toBeNull();
  });
});

describe("Withdraw to main routes", () => {
  async function ended() {
    const t = await setup();
    const owner = await t.signIn();
    const s = await t.armed(owner.address);
    await t.h.paras.cancelStrategy(s.id, owner.address);
    t.subaccounts.set(owner.address, 1, 4_900_000n);
    await t.h.paras.keeperTick();
    return { t, owner, s };
  }

  it("builds the user-signed sweep for the session wallet's own ended Strategy", async () => {
    const { t, owner, s } = await ended();
    const res = await t.api.setupWithdrawTx(owner.token, { strategyId: s.id });
    expect(res.status).toBe(200);
    const { tx } = res.body as { tx: { transaction: string } };
    expect(JSON.parse(Buffer.from(tx.transaction, "base64").toString())).toMatchObject({
      kind: "sweep",
      wallet: owner.address,
      subaccountIndex: 1,
    });
  });

  it("answers 401 signed out and 404 for someone else's Strategy", async () => {
    const { t, s } = await ended();
    expect((await t.api.setupWithdrawTx(undefined, { strategyId: s.id })).status).toBe(401);
    const stranger = await t.signIn();
    expect(await t.api.setupWithdrawTx(stranger.token, { strategyId: s.id })).toMatchObject({
      status: 404,
      body: { error: "STRATEGY_NOT_FOUND" },
    });
    expect((await t.api.setupWithdrawSync(stranger.token, { strategyId: s.id })).status).toBe(404);
  });

  it("refuses while the Strategy is still active, and when there is nothing to withdraw", async () => {
    const t = await setup();
    const owner = await t.signIn();
    const s = await t.armed(owner.address);
    expect(await t.api.setupWithdrawTx(owner.token, { strategyId: s.id })).toMatchObject({
      status: 409,
      body: { error: "STRATEGY_STILL_ACTIVE" },
    });
    await t.h.paras.cancelStrategy(s.id, owner.address);
    expect(await t.api.setupWithdrawTx(owner.token, { strategyId: s.id })).toMatchObject({
      status: 409,
      body: { error: "NOTHING_TO_WITHDRAW" },
    });
  });

  it("sync keeps the flag while collateral remains and clears it once the Sub-account is empty", async () => {
    const { t, owner, s } = await ended();
    const sig = "5".repeat(88);
    const still = await t.api.setupWithdrawSync(owner.token, { strategyId: s.id, signature: sig });
    expect(still).toMatchObject({ status: 200, body: { withdrawn: false } });
    expect((await t.h.store.getPhoenixAccount(s.id))!.withdrawNeededAt).not.toBeNull();

    t.subaccounts.set(owner.address, 1, 0n);
    const done = await t.api.setupWithdrawSync(owner.token, { strategyId: s.id, signature: sig });
    expect(done).toMatchObject({ status: 200, body: { withdrawn: true } });
    const account = (await t.h.store.getPhoenixAccount(s.id))!;
    expect(account.withdrawNeededAt).toBeNull();
    expect(account.sweptAt).not.toBeNull();
    const row = (await t.h.store.listActivity(s.id)).find((a) => a.type === "WITHDRAWN_TO_MAIN")!;
    expect(row.payload).toMatchObject({ txSignature: sig });

    // Idempotent: a second sync records nothing more.
    await t.api.setupWithdrawSync(owner.token, { strategyId: s.id });
    expect((await t.h.store.listActivity(s.id)).filter((a) => a.type === "WITHDRAWN_TO_MAIN")).toHaveLength(1);
  });

  it("rejects a malformed signature", async () => {
    const { t, owner, s } = await ended();
    expect((await t.api.setupWithdrawSync(owner.token, { strategyId: s.id, signature: "nope" })).status).toBe(400);
  });
});

describe("Solscan links in activity", () => {
  it("adds a Solscan URL to every activity row that carries a transaction signature", async () => {
    const t = await setup();
    const owner = await t.signIn();
    const s = await t.armed(owner.address);
    await t.h.paras.keeperTick();

    const res = await t.api.activity(owner.token, { strategyId: s.id });
    const rows = (res.body as { activity: { type: string; solscanUrl: string | null }[] }).activity;
    expect(rows.find((r) => r.type === "OPEN")!.solscanUrl).toBe(`https://solscan.io/tx/${SIG}`);
    expect(rows.find((r) => r.type === "ARMED")!.solscanUrl).toBeNull();
  });

  it("has none in Paper, where fills carry no signature", async () => {
    const t = await setup({ mode: "paper", perp: fakeLivePerp({ txSignature: null }) });
    const owner = await t.signIn();
    const s = await t.h.paras.armStrategy(strategyInput(owner.address));
    await t.h.paras.keeperTick();
    const rows = ((await t.api.activity(owner.token, { strategyId: s.id })).body as { activity: { solscanUrl: string | null }[] }).activity;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.solscanUrl === null)).toBe(true);
  });
});

describe("Live wiring (createPorts)", () => {
  it("refuses Perp orders without the Keeper key, which only the Keeper VM holds", async () => {
    const h = await createHarness({ env: { PARAS_MODE: "live", SOLANA_RPC_URL: "http://rpc.test" } });
    await expect(h.ports.perp.openMarket({ strategyId: "s", symbol: "SOL", side: "long", baseLots: 1n, slippageBps: 0 })).rejects.toThrow(/KEEPER_SECRET_KEY/);
    await expect(h.ports.perp.close({ strategyId: "s", symbol: "SOL" })).rejects.toThrow(/KEEPER_SECRET_KEY/);
    // Sub-account reads need only the RPC.
    expect(h.ports.subaccounts).not.toBeNull();
  });

  it("has no Sub-account reads without an RPC, and none in Paper", async () => {
    expect((await createHarness({ env: { PARAS_MODE: "live" } })).ports.subaccounts).toBeNull();
    expect((await createHarness({ env: { PARAS_MODE: "paper", SOLANA_RPC_URL: "http://rpc.test" } })).ports.subaccounts).toBeNull();
  });
});
