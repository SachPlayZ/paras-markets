import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApi, createAuth, createJupiterEventCatalog, type EventCatalog, type FetchLike } from "../index";
import { createHarness, FED_25BPS_CUT, FED_EVENT, fixtureJson, jsonResponse, scriptedOdds } from "./harness";

const SECRET = "test-session-secret-0123456789abcdef";
const CLOSE = new Date("2026-12-09T00:00:00Z");

// --- a Solana wallet, with its own base58 so the test does not trust the code under test
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out;
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return { address: base58(raw), key: privateKey };
}

const signMessage = (key: KeyObject, message: string) => base58(sign(null, Buffer.from(message), key));

const noEvents: EventCatalog = {
  listCategories: async () => [],
  listEvents: async () => [],
  getEvent: async () => {
    throw new Error("no events");
  },
};

type Harness = Awaited<ReturnType<typeof createHarness>>;

function apiFor(h: Harness, events: EventCatalog = noEvents) {
  const auth = createAuth({ store: h.store, clock: h.clock, secret: SECRET, domain: "paras.test" });
  return createApi({
    paras: h.paras,
    auth,
    events,
    telegram: { store: h.store, clock: h.clock, botUsername: "paras_test_bot" },
  });
}

async function signedIn(api: ReturnType<typeof apiFor>) {
  const w = wallet();
  const { body } = await api.challenge({ wallet: w.address });
  const { message } = body as { message: string };
  const res = await api.signIn({ message, signature: signMessage(w.key, message) });
  expect(res.status).toBe(200);
  return { ...w, token: res.session!.token, message };
}

const strategyBody = {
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
};

describe("Sign-In With Solana", () => {
  it("a signed challenge yields a session naming the wallet", async () => {
    const h = await createHarness();
    const api = apiFor(h);
    const w = await signedIn(api);

    expect(w.message).toContain(`paras.test wants you to sign in with your Solana account:\n${w.address}`);
    expect((await api.me(w.token)).body).toEqual({ wallet: w.address });
    expect((await api.me(undefined)).body).toEqual({ wallet: null });
  });

  it("a signed message works only once", async () => {
    const h = await createHarness();
    const api = apiFor(h);
    const w = await signedIn(api);

    const replay = await api.signIn({ message: w.message, signature: signMessage(w.key, w.message) });
    expect(replay.status).toBe(401);
    expect(replay.session).toBeUndefined();
  });

  it("rejects a signature from another key, an altered message, and an expired challenge", async () => {
    const h = await createHarness();
    const api = apiFor(h);
    const w = wallet();
    const intruder = wallet();
    const { message } = (await api.challenge({ wallet: w.address })).body as { message: string };

    expect((await api.signIn({ message, signature: signMessage(intruder.key, message) })).status).toBe(401);
    const altered = message.replace("Sign in to Paras.", "Sign in to Paras!");
    expect((await api.signIn({ message: altered, signature: signMessage(w.key, altered) })).status).toBe(401);

    h.clock.advance(5 * 60_000 + 1);
    expect((await api.signIn({ message, signature: signMessage(w.key, message) })).status).toBe(401);
  });

  it("rejects an invalid wallet and malformed input", async () => {
    const h = await createHarness();
    const api = apiFor(h);
    expect((await api.challenge({ wallet: "not-a-wallet" })).status).toBe(401);
    expect((await api.challenge({})).status).toBe(400);
    expect((await api.signIn({ message: "hi" })).status).toBe(400);
  });

  it("a forged or expired session token is signed out", async () => {
    const h = await createHarness();
    const api = apiFor(h);
    const w = await signedIn(api);
    const other = wallet();

    const forged = w.token.replace(w.address, other.address);
    expect((await api.strategies(forged)).status).toBe(401);
    expect((await api.strategies("garbage")).status).toBe(401);
    expect((await api.strategies(undefined)).status).toBe(401);

    h.clock.advance(7 * 24 * 60 * 60_000 + 1);
    expect((await api.strategies(w.token)).status).toBe(401);
  });
});

describe("Events", () => {
  /** Serves the recorded Jupiter responses; the list comes back lowest-volume first to prove sorting. */
  function jupiter() {
    const requested: string[] = [];
    const list = fixtureJson<{ data: unknown[] }>("api/jupiter/events-economics.json");
    const fetchImpl: FetchLike = async (url) => {
      requested.push(url);
      const path = url.replace("https://jup.test", "");
      if (path.startsWith("/events/categories")) return jsonResponse(fixtureJson("api/jupiter/events-categories.json"));
      if (path.startsWith("/events?")) return jsonResponse({ ...list, data: [...list.data].reverse() });
      if (path === `/events/${FED_EVENT}`) return jsonResponse(fixtureJson(`api/jupiter/event-${FED_EVENT}.json`));
      return jsonResponse({ error: "not found" }, 404);
    };
    return { requested, catalog: createJupiterEventCatalog({ baseUrl: "https://jup.test", fetchImpl }) };
  }

  it("lists category tabs with economics as the default", async () => {
    const h = await createHarness();
    const j = jupiter();
    const res = await apiFor(h, j.catalog).categories();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ defaultCategory: "economics" });
    expect((res.body as { categories: string[] }).categories).toEqual(
      expect.arrayContaining(["economics", "crypto", "politics"]),
    );
    expect(j.requested[0]).toContain("provider=polymarket");
  });

  it("lists polymarket economics Events by 24h volume, highest first, with Market odds", async () => {
    const h = await createHarness();
    const j = jupiter();
    const res = await apiFor(h, j.catalog).events({});
    expect(res.status).toBe(200);

    const { events } = res.body as { events: Array<Record<string, unknown> & { markets: Array<Record<string, unknown>> }> };
    expect(events.map((e) => e.eventId)).toEqual(["POLY-770450", "POLY-770451", "POLY-1034268", "POLY-79041"]);
    expect(events[0]).toMatchObject({
      title: "Fed Decision in December?",
      category: "economics",
      volume24hMicroUsd: "10293546000000",
      closeTime: "2026-12-09T23:59:00.000Z",
    });
    expect(events[0]!.markets[0]).toMatchObject({ marketId: expect.any(String), title: expect.any(String) });
    expect(typeof events[0]!.markets[0]!.probPpm).toBe("number");

    const url = new URL(j.requested.find((u) => u.includes("/events?"))!);
    expect(url.searchParams.get("provider")).toBe("polymarket");
    expect(url.searchParams.get("category")).toBe("economics");
  });

  it("rejects an unknown tab before calling Jupiter for it, and answers 502 when Jupiter fails", async () => {
    const h = await createHarness();
    const j = jupiter();
    const unknown = await apiFor(h, j.catalog).events({ category: "nope" });
    expect(unknown).toMatchObject({ status: 400, body: { error: "INVALID_INPUT" } });
    expect(j.requested.some((u) => u.includes("/events?"))).toBe(false);

    const down = createJupiterEventCatalog({ baseUrl: "https://jup.test", fetchImpl: async () => jsonResponse({}, 503) });
    expect((await apiFor(h, down).event(FED_EVENT)).status).toBe(502);
    expect((await apiFor(h, down).event("../etc")).status).toBe(400);
  });

  it("shows an Event with all its Markets and rules", async () => {
    const h = await createHarness();
    const res = await apiFor(h, jupiter().catalog).event(FED_EVENT);
    expect(res.status).toBe(200);
    const { event } = res.body as { event: { rules: string; markets: Array<{ marketId: string; rules: string | null }> } };
    expect(event.rules).toMatch(/winner is declared/);
    const cut = event.markets.find((m) => m.marketId === FED_25BPS_CUT)!;
    expect(cut.rules).toMatch(/upper bound/);
  });
});

describe("Strategies over the API", () => {
  it("arms a Strategy for the signed-in wallet, never one named in the body", async () => {
    const h = await createHarness({ liveOdds: scriptedOdds({ probPpm: 600_000, closeTime: CLOSE }).source });
    const api = apiFor(h);
    const w = await signedIn(api);

    expect((await api.createStrategy(undefined, strategyBody)).status).toBe(401);
    expect((await api.createStrategy(w.token, { ...strategyBody, wallet: "Someone" })).status).toBe(400);

    const res = await api.createStrategy(w.token, strategyBody);
    expect(res.status).toBe(201);
    expect((res.body as { strategy: unknown }).strategy).toMatchObject({
      wallet: w.address,
      mode: "paper",
      status: "ARMED",
      marginMicroUsd: "5000000",
      thresholdPpm: 750_000,
    });
  });

  it("validates input and surfaces domain errors with their code", async () => {
    const h = await createHarness({ liveOdds: scriptedOdds({ probPpm: 600_000, closeTime: CLOSE }).source });
    const api = apiFor(h);
    const w = await signedIn(api);

    const bad = await api.createStrategy(w.token, { ...strategyBody, marginMicroUsd: 5.5, thresholdPpm: 2_000_000 });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "INVALID_INPUT" });
    expect((bad.body as { issues: Array<{ path: string }> }).issues.map((i) => i.path).sort()).toEqual([
      "marginMicroUsd",
      "thresholdPpm",
    ]);

    const lowThreshold = await api.createStrategy(w.token, { ...strategyBody, thresholdPpm: 5_000 });
    expect(lowThreshold).toMatchObject({ status: 400, body: { issues: [{ path: "thresholdPpm" }] } });
    const resolved = await api.createStrategy(w.token, { ...strategyBody, triggerType: "RESOLVED_YES", thresholdPpm: 0 });
    expect(resolved.status).toBe(201);

    const tooLevered = await api.createStrategy(w.token, { ...strategyBody, leverage: 50 });
    expect(tooLevered).toMatchObject({ status: 400, body: { error: "LEVERAGE_OUT_OF_RANGE" } });
  });

  it("lists, cancels and reads activity only for the owning wallet", async () => {
    const h = await createHarness({ liveOdds: scriptedOdds({ probPpm: 600_000, closeTime: CLOSE }).source });
    const api = apiFor(h);
    const alice = await signedIn(api);
    const bob = await signedIn(api);

    const a1 = ((await api.createStrategy(alice.token, strategyBody)).body as { strategy: { id: string } }).strategy;
    const a2 = ((await api.createStrategy(alice.token, strategyBody)).body as { strategy: { id: string } }).strategy;
    await api.createStrategy(bob.token, strategyBody);

    const list = (await api.strategies(alice.token)).body as { strategies: Array<{ id: string }> };
    expect(list.strategies.map((s) => s.id).sort()).toEqual([a1.id, a2.id].sort());

    expect((await api.cancelStrategy(bob.token, a1.id)).status).toBe(404);
    expect((await api.cancelStrategy(alice.token, "not-a-uuid")).status).toBe(400);
    expect((await api.cancelStrategy(alice.token, a1.id))).toMatchObject({ status: 200, body: { strategy: { status: "CANCELLED" } } });
    expect((await api.cancelStrategy(alice.token, a1.id))).toMatchObject({ status: 409, body: { error: "STRATEGY_NOT_ARMED" } });

    const all = (await api.activity(alice.token, {})).body as { activity: Array<{ strategyId: string; type: string }> };
    expect(new Set(all.activity.map((a) => a.strategyId))).toEqual(new Set([a1.id, a2.id]));
    const one = (await api.activity(alice.token, { strategyId: a1.id })).body as { activity: Array<{ type: string }> };
    expect(one.activity.map((a) => a.type)).toEqual(["CANCELLED", "ARMED"]);
    expect(((await api.activity(bob.token, { strategyId: a1.id })).body as { activity: unknown[] }).activity).toEqual([]);
  });

  it("closes an OPEN Perp Leg for its owner", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const h = await createHarness({ liveOdds: odds.source, env: { PARAS_TRIGGER_CONFIRMATIONS: "1" } });
    const api = apiFor(h);
    const w = await signedIn(api);
    const { strategy } = (await api.createStrategy(w.token, strategyBody)).body as { strategy: { id: string } };

    expect((await api.closePerp(w.token, strategy.id))).toMatchObject({ status: 409, body: { error: "STRATEGY_NOT_OPEN" } });
    await h.paras.keeperTick();
    expect((await api.closePerp(w.token, strategy.id))).toMatchObject({
      status: 200,
      body: { strategy: { status: "CLOSED", closeReason: "USER" } },
    });
  });

  it("issues a one-time Telegram deep link for the signed-in wallet", async () => {
    const h = await createHarness();
    const api = apiFor(h);
    const w = await signedIn(api);

    expect((await api.telegramLink(undefined)).status).toBe(401);

    const res = await api.telegramLink(w.token);
    expect(res.status).toBe(201);
    const { link } = res.body as { link: { token: string; url: string; expiresAt: string } };
    expect(link.url).toBe(`https://t.me/paras_test_bot?start=${link.token}`);
    expect(link.expiresAt).toBe("2026-12-08T12:10:00.000Z");

    expect(await h.store.claimTelegramLink(link.token, "chat-1", h.clock.now())).toBe(true);
    expect(await h.store.claimTelegramLink(link.token, "chat-2", h.clock.now())).toBe(false);
    expect(await h.store.listTelegramChats(w.address)).toEqual(["chat-1"]);
  });

  it("keeps paper and live rows apart over one database", async () => {
    const odds = scriptedOdds({ probPpm: 600_000, closeTime: CLOSE }).source;
    const paper = await createHarness({ liveOdds: odds });
    const live = await createHarness({ db: paper.db, liveOdds: odds, env: { PARAS_MODE: "live", PARAS_ALLOW_LIVE: "true" } });
    const paperApi = apiFor(paper);
    const liveApi = apiFor(live);
    const w = await signedIn(paperApi);

    const res = await liveApi.createStrategy(w.token, strategyBody);
    expect(res.status).toBe(201);
    const liveId = (res.body as { strategy: { id: string; mode: string } }).strategy.id;

    expect(((await paperApi.strategies(w.token)).body as { strategies: unknown[] }).strategies).toEqual([]);
    expect(((await paperApi.activity(w.token, {})).body as { activity: unknown[] }).activity).toEqual([]);
    expect((await paperApi.cancelStrategy(w.token, liveId)).status).toBe(404);
    expect(((await liveApi.strategies(w.token)).body as { strategies: Array<{ id: string }> }).strategies.map((s) => s.id)).toEqual([liveId]);
  });
});
