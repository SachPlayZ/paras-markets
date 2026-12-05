import { describe, expect, it } from "vitest";
import {
  createTelegramBot,
  createTelegramLinker,
  createTelegramNotifier,
  formatTelegramAlert,
  type Alert,
  type ArmStrategyInput,
  type FetchLike,
  type PerpExecutor,
  type PerpPriceSource,
} from "../index";
import {
  createHarness,
  FED_25BPS_CUT,
  FED_EVENT,
  jsonResponse,
  scriptedOdds,
} from "./harness";

const NOW = new Date("2026-12-08T12:00:00Z");
const CLOSE = new Date("2026-12-09T00:00:00Z");
const MARK = 150_000_000n;
const WALLET = "WalletAlert1111";

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function linkChat(h: Harness, wallet: string, chatId: string, token: string) {
  const at = h.clock.now();
  await h.store.insertTelegramLink({ wallet, linkToken: token, expiresAt: new Date(at.getTime() + 60_000) }, at);
  expect(await h.store.claimTelegramLink(token, chatId, at)).toBe(true);
}

/** Captures Bot API calls, with the body parsed. */
function fakeTelegram(respond?: (method: string, body: Record<string, unknown>) => unknown) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ method, body });
    if (respond) {
      const answer = respond(method, body);
      if (answer !== undefined) return jsonResponse(answer);
    }
    if (method === "getUpdates") return jsonResponse({ ok: true, result: [] });
    return jsonResponse({ ok: true, result: { message_id: 1 } });
  };
  return { calls, fetchImpl };
}

function alert(overrides: Partial<Alert> = {}): Alert {
  return {
    type: "PERP_OPENED",
    wallet: WALLET,
    mode: "paper",
    strategyId: "strategy-1",
    payload: { filledBaseLots: "10", priceMicroUsd: "150750000", txSignature: null },
    ...overrides,
  };
}

describe("Telegram link tokens", () => {
  it("issues a deep link and binds its token exactly once", async () => {
    const h = await createHarness();
    const linker = createTelegramLinker({
      store: h.store,
      clock: h.clock,
      botUsername: "paras_test_bot",
      makeToken: () => "one-time-token",
    });

    const link = await linker.link(WALLET);
    expect(link).toEqual({
      token: "one-time-token",
      url: "https://t.me/paras_test_bot?start=one-time-token",
      expiresAt: new Date("2026-12-08T12:10:00Z"),
    });

    expect(await h.store.claimTelegramLink(link.token, "chat-1", h.clock.now())).toBe(true);
    expect(await h.store.claimTelegramLink(link.token, "chat-2", h.clock.now())).toBe(false);
    expect(await h.store.listTelegramChats(WALLET)).toEqual(["chat-1"]);
  });

  it("expires a token and invalidates an earlier pending token for the wallet", async () => {
    const h = await createHarness();
    let n = 0;
    const linker = createTelegramLinker({
      store: h.store,
      clock: h.clock,
      botUsername: "paras_test_bot",
      makeToken: () => `token-${++n}`,
    });

    await linker.link(WALLET);
    await linker.link(WALLET); // the second link replaces the first pending token
    expect(await h.store.claimTelegramLink("token-1", "chat-1", h.clock.now())).toBe(false);
    expect(await h.store.claimTelegramLink("token-2", "chat-1", h.clock.now())).toBe(true);

    const third = await linker.link(WALLET);
    h.clock.advance(10 * 60_000);
    expect(await h.store.claimTelegramLink(third.token, "chat-2", h.clock.now())).toBe(false);
    expect(await h.store.listTelegramChats(WALLET)).toEqual(["chat-1"]);
  });
});

describe("Telegram alerts", () => {
  it("tags every alert with its Mode and adds a Solscan link only for live fills", () => {
    expect(formatTelegramAlert(alert())).toContain("[PAPER] Trigger fired — Perp Leg opened");
    expect(formatTelegramAlert(alert())).not.toContain("solscan.io");

    const live = alert({ mode: "live", payload: { txSignature: "sig-live", filledBaseLots: "12" } });
    const text = formatTelegramAlert(live);
    expect(text).toContain("[LIVE]");
    expect(text).toContain("Solscan: https://solscan.io/tx/sig-live");

    expect(formatTelegramAlert(alert({ type: "FAILED", payload: { error: "ZERO_FILL" } }))).toContain("ZERO_FILL");
    expect(formatTelegramAlert(alert({ type: "EXPIRED", payload: { reason: "MARKET_CLOSED" } }))).toContain("market closed");
    expect(formatTelegramAlert(alert({ type: "AUTO_CLOSED", payload: { result: "yes" } }))).toContain(
      "Market resolved YES",
    );
    expect(formatTelegramAlert(alert({ type: "LIQUIDATED", payload: { reason: "POSITION_GONE" } }))).toContain(
      "POSITION_GONE",
    );
  });

  it("sends to every chat linked to the wallet and swallows a failed send", async () => {
    const h = await createHarness();
    await linkChat(h, WALLET, "chat-1", "tok-1");
    await linkChat(h, WALLET, "chat-2", "tok-2");

    const { calls, fetchImpl } = fakeTelegram();
    const notifier = createTelegramNotifier({ botToken: "test-bot-token", store: h.store, fetchImpl });
    await notifier.notify(alert({ mode: "live", payload: { txSignature: "sig-1" } }));

    expect(calls.map((c) => c.method)).toEqual(["sendMessage", "sendMessage"]);
    expect(calls.map((c) => c.body.chat_id).sort()).toEqual(["chat-1", "chat-2"]);
    expect(calls[0]!.body.text).toContain("[LIVE]");
    expect(calls[0]!.body.text).toContain("https://solscan.io/tx/sig-1");

    // A Telegram outage never rejects notify(): the keeper tick must keep running.
    const down = createTelegramNotifier({
      botToken: "test-bot-token",
      store: h.store,
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    await expect(down.notify(alert())).resolves.toBeUndefined();

    // No chats linked: no calls, still resolved.
    const none = fakeTelegram();
    await createTelegramNotifier({ botToken: "test-bot-token", store: h.store, fetchImpl: none.fetchImpl }).notify(
      alert({ wallet: "UnlinkedWallet" }),
    );
    expect(none.calls).toEqual([]);
  });

  it("binds a chat from /start <token> and rejects an already used token", async () => {
    const h = await createHarness();
    const at = h.clock.now();
    await h.store.insertTelegramLink(
      { wallet: WALLET, linkToken: "start-token", expiresAt: new Date(at.getTime() + 60_000) },
      at,
    );

    const { calls, fetchImpl } = fakeTelegram((method) => {
      if (method === "getUpdates")
        return {
          ok: true,
          result: [{ update_id: 7, message: { chat: { id: 42 }, text: "/start start-token" } }],
        };
    });
    const bot = createTelegramBot({
      botToken: "test-bot-token",
      store: h.store,
      clock: h.clock,
      fetchImpl,
    });

    expect(await bot.pollOnce(0)).toBe(8);
    expect(await h.store.listTelegramChats(WALLET)).toEqual(["42"]);
    expect(calls.filter((c) => c.method === "sendMessage").at(-1)!.body.text).toContain("Paras linked");

    // The same token cannot bind a second chat.
    await bot.handleUpdate({ update_id: 9, message: { chat: { id: 99 }, text: "/start start-token" } });
    expect(calls.filter((c) => c.method === "sendMessage").at(-1)!.body.text).toContain("invalid or expired");
    expect(await h.store.listTelegramChats(WALLET)).toEqual(["42"]);
  });

  it("answers /start without a token and ignores unrelated messages", async () => {
    const h = await createHarness();
    const { calls, fetchImpl } = fakeTelegram();
    const bot = createTelegramBot({ botToken: "test-bot-token", store: h.store, clock: h.clock, fetchImpl });

    await bot.handleUpdate({ update_id: 1, message: { chat: { id: 42 }, text: "/start" } });
    await bot.handleUpdate({ update_id: 2, message: { chat: { id: 42 }, text: "hello" } });
    await bot.handleUpdate({ update_id: 3 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.text).toContain("Connect Telegram");
  });
});

// --- the recording Notifier port asserts one alert per transition -------------

function arm(h: Harness, overrides: Partial<ArmStrategyInput> = {}) {
  return h.paras.armStrategy({
    wallet: WALLET,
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

function alertHarness(snapshot: Parameters<typeof scriptedOdds>[0]) {
  return createHarness({ markPriceMicroUsd: MARK, liveOdds: scriptedOdds(snapshot).source, env: { PARAS_TRIGGER_CONFIRMATIONS: "1" } });
}

describe("alerts per transition (recording Notifier)", () => {
  it("PERP_OPENED carries the wallet, Strategy and paper Mode", async () => {
    const h = await alertHarness({ probPpm: 800_000, closeTime: CLOSE });
    const s = await arm(h);
    await h.paras.keeperTick();

    expect(h.alerts).toEqual([
      expect.objectContaining({
        type: "PERP_OPENED",
        wallet: WALLET,
        mode: "paper",
        strategyId: s.id,
        payload: expect.objectContaining({ filledBaseLots: "10" }),
      }),
    ]);
  });

  it("FAILED fires once after the third failed attempt", async () => {
    const zeroFill: PerpExecutor = {
      openMarket: async () => ({ filledBaseLots: 0n, priceMicroUsd: 0n, feeMicroUsd: 0n, txSignature: null }),
      close: async () => ({ filledBaseLots: 0n, priceMicroUsd: 0n, feeMicroUsd: 0n, txSignature: null }),
      getPosition: async () => null,
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: scriptedOdds({ probPpm: 800_000, closeTime: CLOSE }).source,
      perp: zeroFill,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await arm(h);

    await h.paras.keeperTick();
    h.clock.advance(5_000);
    await h.paras.keeperTick();
    h.clock.advance(5_000);
    await h.paras.keeperTick();

    expect(h.alerts).toEqual([
      expect.objectContaining({ type: "FAILED", wallet: WALLET, mode: "paper", strategyId: s.id, payload: { error: expect.any(String), attempts: 3 } }),
    ]);
  });

  it("EXPIRED fires when an ARMED Strategy reaches the Market close time", async () => {
    const h = await alertHarness({ probPpm: 100_000, closeTime: new Date("2026-12-08T12:10:00Z") });
    const s = await arm(h);
    h.clock.advance(10 * 60_000);
    await h.paras.keeperTick();

    expect(h.alerts).toEqual([
      expect.objectContaining({ type: "EXPIRED", wallet: WALLET, mode: "paper", strategyId: s.id, payload: expect.objectContaining({ reason: "MARKET_CLOSED" }) }),
    ]);
  });

  it("AUTO_CLOSED fires after a resolved Market auto-closes the Perp Leg", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await arm(h);
    await h.paras.keeperTick();
    odds.set({ result: "yes" });
    await h.paras.keeperTick();

    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "AUTO_CLOSED"]);
    expect(h.alerts[1]).toMatchObject({
      wallet: WALLET,
      mode: "paper",
      strategyId: s.id,
      payload: { closeReason: "RESOLVED", result: "yes" },
    });
  });

  it("LIQUIDATED fires when equity breaches maintenance", async () => {
    const odds = scriptedOdds({ probPpm: 800_000, closeTime: CLOSE });
    let price = MARK;
    const source: PerpPriceSource = { getMarkPrice: async () => price };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      price: source,
      liveOdds: odds.source,
      env: { PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await arm(h);
    await h.paras.keeperTick();
    price = 100_000_000n;
    await h.paras.keeperTick();

    expect(h.alerts.map((a) => a.type)).toEqual(["PERP_OPENED", "LIQUIDATED"]);
    expect(h.alerts[1]).toMatchObject({
      wallet: WALLET,
      mode: "paper",
      strategyId: s.id,
      payload: expect.objectContaining({ equityMicroUsd: expect.any(String) }),
    });
  });

  it("tags a live PERP_OPENED with the live Mode and its tx signature", async () => {
    const livePerp: PerpExecutor = {
      openMarket: async () => ({
        filledBaseLots: 10n,
        priceMicroUsd: MARK,
        feeMicroUsd: 1n,
        txSignature: "live-signature",
      }),
      close: async () => ({ filledBaseLots: 10n, priceMicroUsd: MARK, feeMicroUsd: 1n, txSignature: "close-signature" }),
      getPosition: async () => null,
    };
    const h = await createHarness({
      markPriceMicroUsd: MARK,
      liveOdds: scriptedOdds({ probPpm: 800_000, closeTime: CLOSE }).source,
      perp: livePerp,
      env: { PARAS_MODE: "live", PARAS_ALLOW_LIVE: "true", PARAS_TRIGGER_CONFIRMATIONS: "1" },
    });
    const s = await arm(h);
    // A Live Strategy only fires once its Sub-account is delegated to the Keeper.
    await h.store.insertPhoenixAccount({ strategyId: s.id, wallet: WALLET, symbol: "SOL", subaccountIndex: 1 }, h.clock.now());
    await h.store.setDelegation(s.id, "KeeperPubkey", h.clock.now());
    await h.paras.keeperTick();

    expect(h.alerts).toEqual([
      expect.objectContaining({
        type: "PERP_OPENED",
        wallet: WALLET,
        mode: "live",
        strategyId: s.id,
        payload: expect.objectContaining({ txSignature: "live-signature" }),
      }),
    ]);
    expect(formatTelegramAlert(h.alerts[0]!)).toContain("https://solscan.io/tx/live-signature");
  });
});
