import { describe, expect, it } from "vitest";
import { createApi, createAuth, createOnboarding, type EventCatalog, type Ports } from "../index";
import { createHarness, fakePhoenix, scriptedOdds, signMessage, wallet, FED_25BPS_CUT, FED_EVENT } from "./harness";

const KEEPER = "KeeperPubkey1111111111111111111111111111111";
const CLOSE = new Date("2026-12-09T00:00:00Z");

const noEvents: EventCatalog = {
  listCategories: async () => [],
  listEvents: async () => [],
  getEvent: async () => {
    throw new Error("no events");
  },
};

const strategyBody = {
  eventId: FED_EVENT,
  marketId: FED_25BPS_CUT,
  triggerType: "PROB_ABOVE",
  thresholdPpm: 750_000,
  symbol: "SOL",
  side: "long",
  marginMicroUsd: "5000000",
  leverage: 3,
  oddsSource: "live",
};

interface Options {
  mode?: "paper" | "live";
  referralCode?: string | null;
  phoenix?: Parameters<typeof fakePhoenix>[0];
  /** Override caps seen by onboarding (e.g. a cap lowered after the Strategy was armed). */
  risk?: Partial<Ports["risk"]>;
  configured?: boolean;
}

async function setup(o: Options = {}) {
  const h = await createHarness({
    env: { PARAS_MODE: o.mode ?? "live" },
    liveOdds: scriptedOdds({ probPpm: 600_000, closeTime: CLOSE }).source,
  });
  const phoenix = fakePhoenix(o.phoenix);
  const onboarding = createOnboarding({
    ports: { ...h.ports, risk: { ...h.ports.risk, ...o.risk } },
    chain: phoenix.chain,
    keeper: KEEPER,
    referralCode: o.referralCode === null ? undefined : (o.referralCode ?? "PARAS"),
  });
  const api = createApi({
    paras: h.paras,
    auth: createAuth({ store: h.store, clock: h.clock, secret: "test-session-secret-0123456789abcdef", domain: "paras.test" }),
    events: noEvents,
    onboarding: o.configured === false ? undefined : onboarding,
  });
  const signIn = async () => {
    const w = wallet();
    const { message } = (await api.challenge({ wallet: w.address })).body as { message: string };
    const res = await api.signIn({ message, signature: signMessage(w.key, message) });
    return { ...w, token: res.session!.token };
  };
  const newStrategy = async (token: string, over: Record<string, unknown> = {}) => {
    const res = await api.createStrategy(token, { ...strategyBody, ...over });
    expect(res.status).toBe(201);
    return (res.body as { strategy: { id: string } }).strategy.id;
  };
  return { h, api, phoenix, signIn, newStrategy };
}

/** Decodes what the fake builder was asked for. */
const decode = (tx: { transaction: string }) => JSON.parse(Buffer.from(tx.transaction, "base64").toString());

describe("register route", () => {
  it("answers 401 signed out, 503 when Live onboarding or the referral code is not configured, 409 in paper mode", async () => {
    const unconfigured = await setup({ configured: false });
    const w = await unconfigured.signIn();
    expect((await unconfigured.api.setupRegister(undefined)).status).toBe(401);
    expect(await unconfigured.api.setupRegister(w.token)).toMatchObject({ status: 503, body: { error: "LIVE_NOT_CONFIGURED" } });

    const noCode = await setup({ referralCode: null });
    expect(await noCode.api.setupRegister((await noCode.signIn()).token)).toMatchObject({
      status: 503,
      body: { error: "REFERRAL_NOT_CONFIGURED" },
    });

    const paper = await setup({ mode: "paper" });
    expect(await paper.api.setupRegister((await paper.signIn()).token)).toMatchObject({ status: 409, body: { error: "NOT_LIVE_MODE" } });
  });

  it("builds register + activation for a wallet with no trader, activation alone once registered, nothing once activated", async () => {
    const t = await setup({ phoenix: { status: "missing" } });
    const w = await t.signIn();

    const fresh = await t.api.setupRegister(w.token);
    expect(fresh.status).toBe(200);
    expect(fresh.body).toMatchObject({ status: "missing", tx: { recentBlockhash: "Blockhash1111", lastValidBlockHeight: "1234" } });
    expect(decode((fresh.body as { tx: { transaction: string } }).tx)).toMatchObject({
      kind: "register",
      wallet: w.address,
      referralCode: "PARAS",
      includeRegister: true,
    });

    t.phoenix.state.status = "registered";
    const gated = await t.api.setupRegister(w.token);
    expect(decode((gated.body as { tx: { transaction: string } }).tx)).toMatchObject({ includeRegister: false });

    t.phoenix.state.status = "activated";
    expect((await t.api.setupRegister(w.token)).body).toEqual({ status: "activated", tx: null });
  });

  it("submits the signed tx, validates the body, and maps a Phoenix failure to 502", async () => {
    const t = await setup({ phoenix: { status: "missing" } });
    const w = await t.signIn();
    const signed = { recentBlockhash: "Blockhash1111", signedTransaction: "c2lnbmVk" };

    expect(await t.api.setupRegisterSend(w.token, signed)).toMatchObject({
      status: 200,
      body: { status: "activated", signature: `sig-${w.address}` },
    });
    expect((await t.api.setupRegisterSend(w.token, { recentBlockhash: "x" })).status).toBe(400);
    expect((await t.api.setupRegisterSend(undefined, signed)).status).toBe(401);

    t.phoenix.state.sendError = true;
    expect((await t.api.setupRegisterSend(w.token, signed)).status).toBe(502);
  });
});

describe("arm transaction", () => {
  it("allocates sub-account 1, reserves it, and builds the arm tx for the Strategy's margin and the Keeper", async () => {
    const t = await setup({ phoenix: { subaccounts: [] } });
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);

    const res = await t.api.setupArmTx(w.token, { strategyId: id });
    expect(res.status).toBe(200);
    const body = res.body as { account: Record<string, unknown>; txs: { transaction: string }[] };
    expect(body.account).toMatchObject({ strategyId: id, wallet: w.address, symbol: "SOL", subaccountIndex: 1, traderPdaIndex: 0 });
    expect(body.txs.map(decode)).toEqual([
      {
        kind: "arm",
        wallet: w.address,
        subaccountIndex: 1,
        registerSubaccount: true,
        marginMicroUsd: "5000000",
        keeper: KEEPER,
      },
    ]);
    expect(await t.h.store.getPhoenixAccount(id)).toMatchObject({ subaccountIndex: 1, delegatedTo: null, delegatedAt: null });
  });

  it("gives each Strategy its own lowest free index, skipping reserved and on-chain ones", async () => {
    const t = await setup({ phoenix: { subaccounts: [2] } });
    const w = await t.signIn();
    const [a, b, c] = [await t.newStrategy(w.token), await t.newStrategy(w.token), await t.newStrategy(w.token)];

    const index = async (id: string) =>
      ((await t.api.setupArmTx(w.token, { strategyId: id })).body as { account: { subaccountIndex: number } }).account.subaccountIndex;
    expect([await index(a), await index(b), await index(c)]).toEqual([1, 3, 4]);

    // another wallet's index space is independent
    const other = await t.signIn();
    const o = await t.newStrategy(other.token);
    expect(await index2(t.api, other.token, o)).toBe(1);
  });

  it("repeating the call keeps the index and does not re-register a sub-account already on chain", async () => {
    const t = await setup();
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);

    await t.api.setupArmTx(w.token, { strategyId: id });
    t.phoenix.state.subaccounts = [1]; // the user already signed the register step
    const again = await t.api.setupArmTx(w.token, { strategyId: id });

    const txs = (again.body as { txs: { transaction: string }[] }).txs.map(decode);
    expect(txs[0]).toMatchObject({ subaccountIndex: 1, registerSubaccount: false });
    expect(await t.h.store.listSubaccountIndexes(w.address)).toEqual([1]);
  });

  it("refuses before building anything unless the trader is activated", async () => {
    for (const status of ["missing", "registered"] as const) {
      const t = await setup({ phoenix: { status } });
      const w = await t.signIn();
      const id = await t.newStrategy(w.token);

      expect(await t.api.setupArmTx(w.token, { strategyId: id })).toMatchObject({
        status: 409,
        body: { error: "TRADER_NOT_ACTIVATED", details: { status } },
      });
      expect(t.phoenix.state.built).toEqual([]);
      expect(await t.h.store.getPhoenixAccount(id)).toBeNull();
    }
  });

  it("enforces the Live caps before building any tx", async () => {
    const margin = await setup({ risk: { maxMarginMicroUsd: 4_000_000n } });
    const w = await margin.signIn();
    const id = await margin.newStrategy(w.token);
    expect(await margin.api.setupArmTx(w.token, { strategyId: id })).toMatchObject({
      status: 400,
      body: { error: "MARGIN_ABOVE_MAX", details: { marginMicroUsd: "5000000", maxMarginMicroUsd: "4000000" } },
    });
    expect(margin.phoenix.state.built).toEqual([]);
    expect(await margin.h.store.getPhoenixAccount(id)).toBeNull();

    const open = await setup({ risk: { maxOpenStrategiesPerWallet: 1 } });
    const v = await open.signIn();
    await open.newStrategy(v.token);
    const second = await open.newStrategy(v.token);
    expect(await open.api.setupArmTx(v.token, { strategyId: second })).toMatchObject({
      status: 400,
      body: { error: "TOO_MANY_OPEN_STRATEGIES" },
    });
    expect(open.phoenix.state.built).toEqual([]);
  });

  it("rejects strangers, ended Strategies, bad input, signed-out callers, and paper mode", async () => {
    const t = await setup();
    const w = await t.signIn();
    const stranger = await t.signIn();
    const id = await t.newStrategy(w.token);

    expect((await t.api.setupArmTx(undefined, { strategyId: id })).status).toBe(401);
    expect((await t.api.setupArmTx(w.token, { strategyId: "nope" })).status).toBe(400);
    expect((await t.api.setupArmTx(w.token, {})).status).toBe(400);
    expect(await t.api.setupArmTx(stranger.token, { strategyId: id })).toMatchObject({ status: 404, body: { error: "STRATEGY_NOT_FOUND" } });
    expect((await t.api.setupArmTx(w.token, { strategyId: crypto.randomUUID() })).status).toBe(404);

    await t.api.cancelStrategy(w.token, id);
    expect(await t.api.setupArmTx(w.token, { strategyId: id })).toMatchObject({ status: 409, body: { error: "STRATEGY_NOT_ARMED" } });
    expect(t.phoenix.state.built).toEqual([]);

    const paper = await setup({ mode: "paper" });
    const p = await paper.signIn();
    const pid = await paper.newStrategy(p.token, { oddsSource: "live" });
    expect(await paper.api.setupArmTx(p.token, { strategyId: pid })).toMatchObject({ status: 409, body: { error: "NOT_LIVE_MODE" } });
  });

  it("refuses with 409 when the Sub-account is already delegated to the Keeper on chain", async () => {
    const t = await setup();
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);
    await t.api.setupArmTx(w.token, { strategyId: id });

    t.phoenix.state.subaccounts = [1];
    t.phoenix.setAuthority(w.address, 1, KEEPER);
    t.phoenix.state.built.length = 0;
    expect(await t.api.setupArmTx(w.token, { strategyId: id })).toMatchObject({
      status: 409,
      body: { error: "ALREADY_ARMED_ON_CHAIN", details: { subaccountIndex: 1 } },
    });
    expect(t.phoenix.state.built).toEqual([]);
  });

  it("gives parallel arms for one wallet distinct indexes", async () => {
    const t = await setup();
    const w = await t.signIn();
    const ids = await Promise.all(Array.from({ length: 3 }, () => t.newStrategy(w.token)));

    const results = await Promise.all(ids.map((strategyId) => t.api.setupArmTx(w.token, { strategyId })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const indexes = results.map((r) => (r.body as { account: { subaccountIndex: number } }).account.subaccountIndex);
    expect([...indexes].sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("answers 409 when all 100 sub-account indexes are taken", async () => {
    const t = await setup({ phoenix: { subaccounts: Array.from({ length: 100 }, (_, i) => i + 1) } });
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);
    expect(await t.api.setupArmTx(w.token, { strategyId: id })).toMatchObject({ status: 409, body: { error: "SUBACCOUNTS_EXHAUSTED" } });
  });
});

async function index2(api: Awaited<ReturnType<typeof setup>>["api"], token: string, strategyId: string) {
  return ((await api.setupArmTx(token, { strategyId })).body as { account: { subaccountIndex: number } }).account.subaccountIndex;
}

describe("phoenix_accounts", () => {
  it("rejects the cross index 0 at the database", async () => {
    const t = await setup();
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);
    await expect(
      t.h.store.insertPhoenixAccount({ strategyId: id, wallet: w.address, symbol: "SOL", subaccountIndex: 0 }, t.h.clock.now()),
    ).rejects.toThrow();
  });
});

describe("error mapping", () => {
  it("maps only upstream failures to 502; other failures stay 500", async () => {
    const t = await setup();
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);
    const logged: unknown[] = [];
    const api = createApi({
      paras: t.h.paras,
      auth: createAuth({ store: t.h.store, clock: t.h.clock, secret: "test-session-secret-0123456789abcdef", domain: "paras.test" }),
      events: noEvents,
      onboarding: createOnboarding({
        ports: { ...t.h.ports, store: { ...t.h.store, getPhoenixAccount: async () => { throw new Error("db down"); } } },
        chain: t.phoenix.chain,
        keeper: KEEPER,
      }),
      log: (e) => void logged.push(e),
    });
    expect((await api.setupArmTx(w.token, { strategyId: id })).status).toBe(500);
    expect(logged).toHaveLength(1);
  });
});

describe("revoke and delegation sync", () => {
  it("builds a tx re-delegating the Strategy Sub-account to the wallet itself, only for its owner", async () => {
    const t = await setup();
    const w = await t.signIn();
    const stranger = await t.signIn();
    const id = await t.newStrategy(w.token);

    expect(await t.api.setupRevoke(w.token, { strategyId: id })).toMatchObject({ status: 404, body: { error: "PHOENIX_ACCOUNT_NOT_FOUND" } });
    await t.api.setupArmTx(w.token, { strategyId: id });

    const res = await t.api.setupRevoke(w.token, { strategyId: id });
    expect(res.status).toBe(200);
    expect(decode((res.body as { tx: { transaction: string } }).tx)).toEqual({ kind: "revoke", wallet: w.address, subaccountIndex: 1 });
    expect((await t.api.setupRevoke(stranger.token, { strategyId: id })).status).toBe(404);
    expect((await t.api.setupRevoke(undefined, { strategyId: id })).status).toBe(401);
  });

  it("records the Keeper delegation time once seen on chain, and the wallet after a revoke", async () => {
    const t = await setup();
    const w = await t.signIn();
    const id = await t.newStrategy(w.token);
    await t.api.setupArmTx(w.token, { strategyId: id });

    // nothing on chain yet: unchanged
    expect((await t.api.setupSync(w.token, { strategyId: id })).body).toMatchObject({ account: { delegatedTo: null, delegatedAt: null } });

    t.phoenix.setAuthority(w.address, 1, KEEPER);
    const delegated = await t.api.setupSync(w.token, { strategyId: id });
    const at = (delegated.body as { account: { delegatedAt: string } }).account.delegatedAt;
    expect(delegated.body).toMatchObject({ account: { delegatedTo: KEEPER, delegatedAt: "2026-12-08T12:00:00.000Z" } });

    // syncing again later keeps the original time
    t.h.clock.advance(60_000);
    expect((await t.api.setupSync(w.token, { strategyId: id })).body).toMatchObject({ account: { delegatedAt: at } });

    t.phoenix.setAuthority(w.address, 1, w.address);
    expect((await t.api.setupSync(w.token, { strategyId: id })).body).toMatchObject({
      account: { delegatedTo: w.address, delegatedAt: null },
    });
    expect(await t.h.store.getPhoenixAccount(id)).toMatchObject({ delegatedTo: w.address, delegatedAt: null });
  });
});
