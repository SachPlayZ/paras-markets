import { z } from "zod";
import type { Alert, AlertType, Clock, ExternalCallLogger, Notifier } from "../ports";
import type { Store } from "../store";
import type { FetchLike } from "./http";

export const TELEGRAM_API_BASE_URL = "https://api.telegram.org";
const SEND_TIMEOUT_MS = 10_000;

const updateSchema = z.object({
  update_id: z.number(),
  message: z
    .object({
      chat: z.object({ id: z.union([z.number(), z.string()]) }),
      text: z.string().optional(),
    })
    .optional(),
});

export type TelegramUpdate = z.infer<typeof updateSchema>;

const getUpdatesSchema = z.object({
  ok: z.boolean(),
  result: z.array(updateSchema),
  description: z.string().optional(),
});

const sendMessageSchema = z.object({
  ok: z.boolean(),
  result: z.object({ message_id: z.number() }).optional(),
  description: z.string().optional(),
});

interface TelegramBaseOptions {
  /** `TELEGRAM_BOT_TOKEN`, VM only. Never log it: it is part of the request URL. */
  botToken: string;
  store: Store;
  fetchImpl?: FetchLike;
  log?: ExternalCallLogger;
  now?: () => number;
  apiBaseUrl?: string;
}

const ALERT_TITLES: Record<AlertType, string> = {
  PERP_OPENED: "Trigger fired — Perp Leg opened",
  FAILED: "Strategy FAILED",
  EXPIRED: "Strategy EXPIRED",
  AUTO_CLOSED: "Strategy auto-closed",
  LIQUIDATED: "Strategy LIQUIDATED",
};

/** A Mode tag plus the transition, with a Solscan tx link for live fills. */
export function formatTelegramAlert(alert: Alert): string {
  const lines = [`[${alert.mode === "live" ? "LIVE" : "PAPER"}] ${ALERT_TITLES[alert.type]}`, `Strategy ${alert.strategyId}`];
  const p = alert.payload;
  if (alert.type === "PERP_OPENED" && typeof p.filledBaseLots === "string") {
    const at = typeof p.priceMicroUsd === "string" ? ` at ${formatUsd(p.priceMicroUsd)}` : "";
    lines.push(`${p.filledBaseLots} lots${at}`);
  } else if (alert.type === "FAILED" && typeof p.error === "string") {
    lines.push(p.error);
  } else if (alert.type === "EXPIRED" && typeof p.reason === "string") {
    lines.push(p.reason.replaceAll("_", " ").toLowerCase());
  } else if (alert.type === "AUTO_CLOSED" && typeof p.result === "string") {
    lines.push(`Market resolved ${p.result.toUpperCase()}`);
  } else if (alert.type === "LIQUIDATED") {
    lines.push(typeof p.reason === "string" ? p.reason : "Maintenance margin breached");
  }
  const tx = p.txSignature;
  if (alert.mode === "live" && typeof tx === "string" && tx) lines.push(`Solscan: https://solscan.io/tx/${tx}`);
  return lines.join("\n");
}

function formatUsd(microUsd: string): string {
  try {
    return `$${(Number(BigInt(microUsd)) / 1_000_000).toFixed(2)}`;
  } catch {
    return microUsd;
  }
}

function createBotApi(o: TelegramBaseOptions) {
  const base = (o.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = o.fetchImpl ?? (fetch as FetchLike);
  const now = o.now ?? (() => Date.now());

  /** POST a Bot API method; log latency/outcome but never the URL (it holds the token). */
  /** Every call is bounded: the Notifier runs inside the keeper tick and must not hang it. */
  async function call<T>(
    method: string,
    body: Record<string, unknown>,
    schema: z.ZodType<T>,
    callName: string,
    timeoutMs = SEND_TIMEOUT_MS,
  ): Promise<T> {
    const started = now();
    let status: number | undefined;
    try {
      const res = await fetchImpl(`${base}/bot${o.botToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      if (!res.ok) throw new Error(`${callName} HTTP ${res.status}`);
      const parsed = schema.parse(await res.json()) as T & { ok?: boolean; description?: string };
      if (parsed.ok === false) throw new Error(`${callName} rejected: ${parsed.description ?? "unknown error"}`);
      o.log?.({ call: callName, outcome: "ok", latencyMs: now() - started, status });
      return parsed;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      o.log?.({ call: callName, outcome: "error", latencyMs: now() - started, status, error });
      throw err;
    }
  }

  async function sendMessage(chatId: string, text: string): Promise<void> {
    await call("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true }, sendMessageSchema, "telegram.sendMessage");
  }

  return { call, sendMessage };
}

/**
 * Telegram Notifier: sends each Alert to every chat linked to its wallet.
 * Delivery failures are logged and swallowed — an alert must never break a
 * keeper tick.
 */
export function createTelegramNotifier(o: TelegramBaseOptions): Notifier {
  const { sendMessage } = createBotApi(o);

  return {
    async notify(alert: Alert): Promise<void> {
      try {
        const chats = await o.store.listTelegramChats(alert.wallet);
        if (chats.length === 0) return;
        const text = formatTelegramAlert(alert);
        await Promise.all(
          chats.map(async (chatId) => {
            try {
              await sendMessage(chatId, text);
            } catch {
              // createBotApi already logged this send; a bad chat must not block the others.
            }
          }),
        );
      } catch (err) {
        o.log?.({
          call: "telegram.notify",
          outcome: "error",
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
          detail: { type: alert.type, wallet: alert.wallet },
        });
      }
    },
  };
}

export interface TelegramBotOptions extends TelegramBaseOptions {
  clock: Clock;
  /** Long-poll timeout in seconds (Telegram holds the request open). */
  pollTimeoutSec?: number;
  /** Backoff after a failed getUpdates, in ms. */
  errorDelayMs?: number;
}

export interface TelegramBot {
  /** One long-poll pass: fetch updates, bind chats, return the next offset. */
  pollOnce(offset?: number): Promise<number>;
  handleUpdate(update: TelegramUpdate): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

/**
 * Telegram bot: long-polls getUpdates and handles `/start <token>` by claiming
 * the one-time link token and binding the chat to the wallet.
 */
export function createTelegramBot(o: TelegramBotOptions): TelegramBot {
  const { call, sendMessage } = createBotApi(o);
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  let offset = 0;
  let stopped = true;

  async function handleUpdate(update: TelegramUpdate): Promise<void> {
    offset = Math.max(offset, update.update_id + 1);
    const msg = update.message;
    if (!msg?.text) return;
    const chatId = String(msg.chat.id);
    const match = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(msg.text.trim());
    if (!match) return;
    const token = match[1];
    if (!token) {
      await sendMessage(chatId, "Open Paras and tap Connect Telegram to link this chat.");
      return;
    }
    const linked = await o.store.claimTelegramLink(token, chatId, o.clock.now());
    await sendMessage(
      chatId,
      linked
        ? "Paras linked. You will get alerts for your Strategies in this chat."
        : "That link is invalid or expired. Issue a fresh one from Paras.",
    );
  }

  async function pollOnce(currentOffset = offset): Promise<number> {
    const pollTimeoutSec = o.pollTimeoutSec ?? 25;
    const res = await call(
      "getUpdates",
      { offset: currentOffset, timeout: pollTimeoutSec, allowed_updates: ["message"] },
      getUpdatesSchema,
      "telegram.getUpdates",
      (pollTimeoutSec + 10) * 1000,
    );
    for (const update of res.result) await handleUpdate(update);
    return offset;
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      try {
        await pollOnce();
      } catch {
        // call() logged it; do not hot-loop on a Telegram outage.
        await sleep(o.errorDelayMs ?? 2_000);
      }
    }
  }

  return {
    pollOnce,
    handleUpdate,
    start() {
      if (!stopped) return;
      stopped = false;
      void loop();
    },
    async stop() {
      stopped = true;
    },
  };
}
