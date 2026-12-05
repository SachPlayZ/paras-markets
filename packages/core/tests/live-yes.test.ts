import { describe, expect, it } from "vitest";
import {
  createApi,
  createAuth,
  createJupiterLiveYesOrders,
  type EventCatalog,
  type FetchLike,
  type HttpRequestInit,
} from "../index";
import { createHarness, FED_25BPS_CUT, FED_EVENT, jsonResponse, scriptedOdds, signMessage, wallet } from "./harness";

// All Jupiter bodies below are SYNTHETIC: invented from docs/VERIFIED.md field names, not recorded
// from the live write API (which these tests never call).
const ORDER_PK = "SyntheticOrderPubkey1111111111111111111111111";
const POSITION_PK = "SyntheticPositionPubkey11111111111111111111";
const SYNTHETIC_TX = "U1lOVEhFVElDLVVOU0lHTkVELVRY";
const TX_META = { blockhash: "SyntheticBlockhash1111111111111111111111111", lastValidBlockHeight: 123_456 };
const SIGNATURE = "5".repeat(88); // shaped like a base58 signature, not a real one
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const YES_USD = "5000000";

const noEvents: EventCatalog = {
  listCategories: async () => [],
  listEvents: async () => [],
  getEvent: async () => {
    throw new Error("no events");
  },
};

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  signal: boolean;
}

/** A scriptable fake of the Jupiter Prediction write API. */
function fakeJupiter() {
  const calls: Call[] = [];
  const state = {
    /** What GET /orders/status answers: a status word, "none" for "no order history found", or "error". */
    status: "none" as string,
    /** POST /positions/{id}/claim answers 400 "Market not settled yet" until set. */
    settled: false,
    createFails: false,
  };
  const fetchImpl: FetchLike = async (url: string, init?: HttpRequestInit) => {
    const path = url.replace("https://jup.test", "");
    const method = init?.method ?? "GET";
    calls.push({
      method,
      path,
      headers: init?.headers ?? {},
      body: init?.body ? JSON.parse(init.body) : undefined,
      signal: init?.signal instanceof AbortSignal,
    });
    if (method === "POST" && path === "/orders") {
      if (state.createFails) return jsonResponse({ message: "boom" }, 500);
      return jsonResponse({
        transaction: SYNTHETIC_TX,
        txMeta: TX_META,
        order: { orderPubkey: ORDER_PK, positionPubkey: POSITION_PK, contracts: "8" },
      });
    }
    if (method === "GET" && path.startsWith("/orders/status/")) {
      if (state.status === "none") return jsonResponse({ message: "no order history found" }, 404);
      if (state.status === "error") return jsonResponse({}, 503);
      return jsonResponse({ status: state.status });
    }
    if (method === "DELETE" && path === `/positions/${POSITION_PK}`) return jsonResponse({ transaction: SYNTHETIC_TX });
    if (method === "POST" && path === `/positions/${POSITION_PK}/claim`) {
      if (!state.settled) return jsonResponse({ message: "Market not settled yet" }, 400);
      return jsonResponse({ transaction: SYNTHETIC_TX, txMeta: TX_META, position: { positionPubkey: POSITION_PK } });
    }
    return jsonResponse({ message: "not found" }, 404);
  };
  return { calls, state, fetchImpl };
}

const strategyBody = (over: Record<string, unknown> = {}) => ({
  eventId: FED_EVENT,
  marketId: FED_25BPS_CUT,
  triggerType: "PROB_ABOVE",
  thresholdPpm: 750_000,
  symbol: "SOL",
  side: "long",
  marginMicroUsd: "5000000",
  leverage: 3,
  slippageBps: 100,
  oddsSource: "live",
  yesMicroUsd: YES_USD,
  ...over,
});

async function setup(opts: { mode?: "live" | "paper"; withKey?: boolean } = {}) {
  const jup = fakeJupiter();
  const odds = scriptedOdds({
    probPpm: 600_000,
    buyYesPriceMicroUsd: 625_000n,
    sellYesPriceMicroUsd: 600_000n,
    closeTime: new Date("2026-12-09T00:00:00Z"),
  });
  const h = await createHarness({
    env: { PARAS_MODE: opts.mode ?? "live" },
    liveOdds: odds.source,
    liveYes:
      opts.withKey === false
        ? undefined
        : createJupiterLiveYesOrders({ baseUrl: "https://jup.test", apiKey: "test-key", fetchImpl: jup.fetchImpl }),
  });
  const api = createApi({
    paras: h.paras,
    auth: createAuth({ store: h.store, clock: h.clock, secret: "test-session-secret-0123456789abcdef", domain: "paras.test" }),
    events: noEvents,
  });
  const signIn = async () => {
    const w = wallet();
    const { message } = (await api.challenge({ wallet: w.address })).body as { message: string };
    const res = await api.signIn({ message, signature: signMessage(w.key, message) });
    return { ...w, token: res.session!.token };
  };
  return { h, api, jup, odds, signIn };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function armed(s: Setup, over: Record<string, unknown> = {}) {
  const w = await s.signIn();
  const res = await s.api.createStrategy(w.token, strategyBody(over));
  expect(res.status).toBe(201);
  const id = (res.body as { strategy: { id: string } }).strategy.id;
  return { w, id };
}

/** Build an order, sign (fake signature), confirm until filled. */
async function filled(s: Setup) {
  const a = await armed(s);
  const built = (await s.api.buildYesOrder(a.w.token, { strategyId: a.id })).body as { orderId: string };
  s.jup.state.status = "filled";
  const res = await s.api.confirmYesOrder(a.w.token, { orderId: built.orderId, signature: SIGNATURE });
  expect(res.status).toBe(200);
  return { ...a, orderId: built.orderId };
}

describe("Live YES Leg: build order", () => {
  it("builds via Jupiter with the server key and returns the unsigned tx; records a pending order", async () => {
    const s = await setup();
    const { w, id } = await armed(s);

    const res = await s.api.buildYesOrder(w.token, { strategyId: id });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      strategyId: id,
      transaction: SYNTHETIC_TX,
      txMeta: TX_META,
      orderPubkey: ORDER_PK,
      positionPubkey: POSITION_PK,
      contracts: "8",
      shares: "8000000", // $5 / $0.625 = 8 shares
      avgPriceMicroUsd: "625000",
    });
    const [call] = s.jup.calls;
    expect(call).toMatchObject({
      method: "POST",
      path: "/orders",
      headers: expect.objectContaining({ "x-api-key": "test-key" }),
      body: { ownerPubkey: w.address, marketId: FED_25BPS_CUT, isYes: true, isBuy: true, depositAmount: "5000000", depositMint: USDC },
    });
    expect(call!.signal).toBe(true); // bounded by an AbortSignal timeout
    const [order] = await s.h.store.getPredictionOrders(id);
    expect(order).toMatchObject({
      mode: "live",
      status: "pending",
      jupiterOrderId: ORDER_PK,
      jupiterPositionId: POSITION_PK,
      txSignature: null,
      shares: 8_000_000n,
    });
    expect(JSON.stringify(res.body)).not.toContain("test-key");
  });

  it("enforces the $5 minimum before calling Jupiter, at arm time and in the adapter", async () => {
    const s = await setup();
    const w = await s.signIn();
    const arm = await s.api.createStrategy(w.token, strategyBody({ yesMicroUsd: "4999999" }));
    expect(arm).toMatchObject({ status: 400, body: { error: "YES_BELOW_MIN_ORDER" } });
    expect(await s.h.paras.listStrategies(w.address)).toEqual([]);

    const calls: string[] = [];
    const direct = createJupiterLiveYesOrders({
      baseUrl: "https://jup.test",
      apiKey: "k",
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse({});
      },
    });
    await expect(direct.buildBuy({ wallet: w.address, marketId: "m", depositMicroUsd: 4_999_999n })).rejects.toMatchObject({
      code: "YES_BELOW_MIN_ORDER",
    });
    expect(calls).toEqual([]);
    expect(s.jup.calls).toEqual([]);
  });

  it("maps Jupiter's own 400 'Minimum order is $5' to the same domain error", async () => {
    const direct = createJupiterLiveYesOrders({
      baseUrl: "https://jup.test",
      apiKey: "k",
      fetchImpl: async () => jsonResponse({ message: "Minimum order is $5" }, 400),
    });
    await expect(direct.buildBuy({ wallet: "w", marketId: "m", depositMicroUsd: 5_000_000n })).rejects.toMatchObject({
      code: "YES_BELOW_MIN_ORDER",
    });
  });

  it("requires a session, valid input, and the owning wallet", async () => {
    const s = await setup();
    const { id } = await armed(s);
    const other = await s.signIn();

    expect((await s.api.buildYesOrder(undefined, { strategyId: id })).status).toBe(401);
    expect((await s.api.buildYesOrder(other.token, { strategyId: "nope" })).status).toBe(400);
    expect((await s.api.buildYesOrder(other.token, { strategyId: id })).status).toBe(404);
    expect(s.jup.calls).toEqual([]);
  });

  it("answers 503 when the Jupiter key is not configured and 409 outside Live mode", async () => {
    const noKey = await setup({ withKey: false });
    const a = await armed(noKey);
    expect(await noKey.api.buildYesOrder(a.w.token, { strategyId: a.id })).toMatchObject({
      status: 503,
      body: { error: "JUPITER_NOT_CONFIGURED" },
    });

    const paper = await setup({ mode: "paper" });
    const p = await armed(paper);
    expect(await paper.api.buildYesOrder(p.w.token, { strategyId: p.id })).toMatchObject({
      status: 409,
      body: { error: "NOT_LIVE_MODE" },
    });
    expect(paper.jup.calls).toEqual([]);
  });

  it("a Strategy with no YES Leg amount cannot order", async () => {
    const s = await setup();
    const { w, id } = await armed(s, { yesMicroUsd: undefined });
    expect(await s.api.buildYesOrder(w.token, { strategyId: id })).toMatchObject({
      status: 400,
      body: { error: "YES_NO_AMOUNT" },
    });
    expect(s.jup.calls).toEqual([]);
  });

  it("a Jupiter outage is a 502 that only logs YES_LEG_FAILED: the Strategy stays ARMED and can retry", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    s.jup.state.createFails = true;

    const res = await s.api.buildYesOrder(w.token, { strategyId: id });

    expect(res).toMatchObject({ status: 502, body: { error: "UPSTREAM_UNAVAILABLE" } });
    expect((await s.h.store.getStrategy(id))!.status).toBe("ARMED");
    expect((await s.h.store.listActivity(id)).some((a) => a.type === "YES_LEG_FAILED")).toBe(true);
    expect(await s.h.store.getPredictionOrders(id)).toEqual([]);

    s.jup.state.createFails = false;
    expect((await s.api.buildYesOrder(w.token, { strategyId: id })).status).toBe(201);
  });

  it("building again inside the blockhash window returns the same order and tx, so confirming the first still works", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const first = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.h.clock.advance(60_000);
    const second = await s.api.buildYesOrder(w.token, { strategyId: id });

    expect(second.body).toMatchObject({ orderId: first.orderId, transaction: SYNTHETIC_TX, txMeta: TX_META, orderPubkey: ORDER_PK, shares: "8000000" });
    expect(s.jup.calls.filter((c) => c.path === "/orders")).toHaveLength(1);

    s.jup.state.status = "filled";
    const done = await s.api.confirmYesOrder(w.token, { orderId: first.orderId, signature: SIGNATURE });
    expect(done.body).toMatchObject({ order: { id: first.orderId, status: "filled" } });
    expect(await s.api.buildYesOrder(w.token, { strategyId: id })).toMatchObject({ status: 409, body: { error: "YES_ORDER_EXISTS" } });
  });

  it("an unsigned build past its blockhash window is replaced by a fresh one", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const first = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.h.clock.advance(2 * 60_000);

    const second = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };

    expect(second.orderId).not.toBe(first.orderId);
    expect(s.jup.calls.filter((c) => c.path === "/orders")).toHaveLength(2);
    const orders = await s.h.store.getPredictionOrders(id);
    expect(orders.find((o) => o.id === first.orderId)!.status).toBe("failed");
  });

  it("a submitted order blocks a second build", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(await s.api.buildYesOrder(w.token, { strategyId: id })).toMatchObject({ status: 409, body: { error: "YES_ORDER_EXISTS" } });
  });

  it("DB and other internal failures are a 500, not a 502", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    s.h.store.insertPendingYesOrder = async () => {
      throw new Error("db down");
    };
    expect(await s.api.buildYesOrder(w.token, { strategyId: id })).toMatchObject({ status: 500, body: { error: "INTERNAL" } });
  });
});

describe("Live YES Leg: confirm", () => {
  it("records the signature, treats Jupiter's missing history as pending, then opens the YES position on fill", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };

    s.jup.state.status = "none"; // right after submit: "no order history found"
    const pending = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(pending.status).toBe(200);
    expect(pending.body).toMatchObject({ order: { id: orderId, status: "submitted", txSignature: SIGNATURE } });
    expect(await s.h.store.getPaperPositions(id)).toEqual([]);

    s.jup.state.status = "created";
    expect((await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE })).body).toMatchObject({
      order: { status: "submitted" },
    });

    s.jup.state.status = "filled";
    const done = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(done.body).toMatchObject({ order: { status: "filled", txSignature: SIGNATURE } });
    expect(s.jup.calls.filter((c) => c.path === `/orders/status/${ORDER_PK}`)).toHaveLength(3);

    const [position] = await s.h.store.getPaperPositions(id);
    expect(position).toMatchObject({ kind: "yes", mode: "live", status: "open", size: 8_000_000n, entryPriceMicroUsd: 625_000n });
    const opened = (await s.h.store.listActivity(id)).filter((a) => a.type === "YES_OPENED");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.payload).toMatchObject({ txSignature: SIGNATURE, jupiterOrderId: ORDER_PK, shares: "8000000" });

    // Idempotent: confirming a filled order changes nothing and calls Jupiter no more.
    const again = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(again.body).toMatchObject({ order: { status: "filled" } });
    expect((await s.h.store.listActivity(id)).filter((a) => a.type === "YES_OPENED")).toHaveLength(1);
    expect(s.jup.calls.filter((c) => c.path.startsWith("/orders/status/"))).toHaveLength(3);
  });

  it("a status read failure never fails the confirm: the signature is kept for the next poll", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.jup.state.status = "error";

    const res = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ order: { status: "submitted", txSignature: SIGNATURE } });
  });

  it("a partial fill is recorded without opening the position yet", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.jup.state.status = "partiallyfilled";

    const res = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });

    expect(res.body).toMatchObject({ order: { status: "partial" } });
    expect(await s.h.store.getPaperPositions(id)).toEqual([]);
  });

  it("a failed order is logged as YES_LEG_FAILED and never touches the Strategy", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.jup.state.status = "failed";

    const res = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });

    expect(res.body).toMatchObject({ order: { status: "failed" } });
    expect((await s.h.store.getStrategy(id))!.status).toBe("ARMED");
    expect((await s.h.store.listActivity(id)).filter((a) => a.type === "YES_LEG_FAILED")).toHaveLength(1);
    expect(await s.h.store.getPaperPositions(id)).toEqual([]);
    // The user can try again with a fresh order.
    expect((await s.api.buildYesOrder(w.token, { strategyId: id })).status).toBe(201);
  });

  it("rejects a malformed signature, a conflicting signature, an unknown order, and another wallet's order", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const other = await s.signIn();
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };

    expect((await s.api.confirmYesOrder(w.token, { orderId, signature: "not a signature" })).status).toBe(400);
    expect((await s.api.confirmYesOrder(undefined, { orderId, signature: SIGNATURE })).status).toBe(401);
    expect((await s.api.confirmYesOrder(other.token, { orderId, signature: SIGNATURE })).status).toBe(404);
    expect(
      (await s.api.confirmYesOrder(w.token, { orderId: "11111111-1111-4111-8111-111111111111", signature: SIGNATURE })).status,
    ).toBe(404);
    expect((await s.h.store.getPredictionOrder(orderId))!.txSignature).toBeNull();

    await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(await s.api.confirmYesOrder(w.token, { orderId, signature: "6".repeat(88) })).toMatchObject({
      status: 409,
      body: { error: "YES_ORDER_SIGNATURE_CONFLICT" },
    });
  });
});

describe("Live YES Leg: stuck and racing confirms", () => {
  it("a submitted order Jupiter never saw is failed after the TTL, freeing a retry", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.jup.state.status = "none";

    const early = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(early.body).toMatchObject({ order: { status: "submitted" } });

    s.h.clock.advance(2 * 60_000);
    const late = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(late.body).toMatchObject({ order: { status: "failed" } });
    expect((await s.h.store.listActivity(id)).filter((a) => a.type === "YES_LEG_FAILED")).toHaveLength(1);
    expect((await s.api.buildYesOrder(w.token, { strategyId: id })).status).toBe(201);
  });

  it("an order Jupiter does know is not expired by age alone", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };
    s.jup.state.status = "created";
    s.h.clock.advance(10 * 60_000);
    const res = await s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE });
    expect(res.body).toMatchObject({ order: { status: "submitted" } });
  });

  it("two confirms racing with different signatures: first writer wins, the other gets 409", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    const { orderId } = (await s.api.buildYesOrder(w.token, { strategyId: id })).body as { orderId: string };

    const [a, b] = await Promise.all([
      s.api.confirmYesOrder(w.token, { orderId, signature: SIGNATURE }),
      s.api.confirmYesOrder(w.token, { orderId, signature: "6".repeat(88) }),
    ]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? SIGNATURE : "6".repeat(88);
    expect((await s.h.store.getPredictionOrder(orderId))!.txSignature).toBe(winner);
  });
});

describe("Live YES Leg: close and claim", () => {
  it("returns an unsigned close tx for a filled position, and 409 without one", async () => {
    const s = await setup();
    const { w, id } = await armed(s);
    expect(await s.api.closeYes(w.token, id)).toMatchObject({ status: 409, body: { error: "YES_NO_POSITION" } });
    expect(s.jup.calls).toEqual([]);

    const f = await filled(s);
    s.jup.calls.length = 0;
    const res = await s.api.closeYes(f.w.token, f.id);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ transaction: SYNTHETIC_TX, positionPubkey: POSITION_PK, orderId: f.orderId });
    expect(s.jup.calls).toEqual([expect.objectContaining({ method: "DELETE", path: `/positions/${POSITION_PK}` })]);
  });

  it("claim before resolution is a 409; after it, an unsigned claim tx for the signed-in wallet", async () => {
    const s = await setup();
    const f = await filled(s);

    const early = await s.api.claimYes(f.w.token, f.id);
    expect(early).toMatchObject({ status: 409, body: { error: "YES_NOT_SETTLED" } });

    s.jup.state.settled = true;
    const res = await s.api.claimYes(f.w.token, f.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ transaction: SYNTHETIC_TX, txMeta: TX_META, positionPubkey: POSITION_PK });
    const claim = s.jup.calls.filter((c) => c.path.endsWith("/claim")).at(-1)!;
    expect(claim).toMatchObject({ method: "POST", body: { ownerPubkey: f.w.address } });
  });

  it("is scoped to the owning wallet and a session", async () => {
    const s = await setup();
    const f = await filled(s);
    const other = await s.signIn();
    s.jup.calls.length = 0;

    expect((await s.api.closeYes(other.token, f.id)).status).toBe(404);
    expect((await s.api.claimYes(other.token, f.id)).status).toBe(404);
    expect((await s.api.claimYes(undefined, f.id)).status).toBe(401);
    expect((await s.api.closeYes(f.w.token, "nope")).status).toBe(400);
    expect(s.jup.calls).toEqual([]);
  });

  it("never auto-claims: a resolved Market in the keeper tick makes no Jupiter write", async () => {
    const s = await setup();
    const f = await filled(s);
    s.jup.calls.length = 0;
    s.odds.set({ result: "yes" });

    await s.h.paras.keeperTick();

    expect(s.jup.calls).toEqual([]);
    expect((await s.h.store.getPredictionOrders(f.id))[0]!.status).toBe("filled");
  });
});
