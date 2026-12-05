import { randomBytes } from "node:crypto";
import type { Clock } from "../ports";
import type { Store } from "../store";

/** A deep link is good for 10 minutes and binds one chat. */
export const TELEGRAM_LINK_TTL_MS = 10 * 60_000;

export interface TelegramLink {
  /** The one-time token embedded in the deep link. */
  token: string;
  /** `https://t.me/<bot>?start=<token>` */
  url: string;
  expiresAt: Date;
}

export interface TelegramLinker {
  link(wallet: string): Promise<TelegramLink>;
}

/** `t.me/<bot>?start=<token>`, the deep link Telegram opens as `/start <token>`. */
export function telegramDeepLink(botUsername: string, token: string): string {
  return `https://t.me/${encodeURIComponent(botUsername)}?start=${encodeURIComponent(token)}`;
}

export interface TelegramLinkerOptions {
  store: Store;
  clock: Clock;
  /** Bot username without the leading @. */
  botUsername: string;
  ttlMs?: number;
  /** Test seam: a deterministic token source. */
  makeToken?: () => string;
}

/** Issues one-use Telegram link tokens for a wallet (API `POST /api/telegram/link`). */
export function createTelegramLinker(o: TelegramLinkerOptions): TelegramLinker {
  if (!o.botUsername) throw new Error("TELEGRAM_BOT_USERNAME is required to issue Telegram links");
  const ttlMs = o.ttlMs ?? TELEGRAM_LINK_TTL_MS;
  const makeToken = o.makeToken ?? (() => randomBytes(24).toString("base64url"));

  return {
    async link(wallet: string): Promise<TelegramLink> {
      const at = o.clock.now();
      const token = makeToken();
      const expiresAt = new Date(at.getTime() + ttlMs);
      await o.store.insertTelegramLink({ wallet, linkToken: token, expiresAt }, at);
      return { token, url: telegramDeepLink(o.botUsername, token), expiresAt };
    },
  };
}
