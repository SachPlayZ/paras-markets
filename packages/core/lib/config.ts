import { z } from "zod";
import { addressFromSecretKey, isSolanaAddress } from "./domain/address";

const bool = (def: boolean) => z.stringbool().default(def);
const int = (def: number) => z.coerce.number().int().positive().default(def);

const envSchema = z
  .object({
    PARAS_MODE: z.enum(["paper", "live"]).default("paper"),
    PARAS_ALLOW_LIVE: bool(false),
    PARAS_KEEPER_ENABLED: bool(true),
    PARAS_POLL_INTERVAL_MS: int(15_000),
    PARAS_TRIGGER_CONFIRMATIONS: int(2),
    PARAS_LIVE_MAX_MARGIN_USD: z.coerce.number().positive().default(20),
    PARAS_ODDS_SOURCE: z.enum(["live", "replay"]).default("live"),
    PORT: int(8080),
    DATABASE_URL: z.string().optional(),
    SOLANA_RPC_URL: z.string().optional(),
    PHOENIX_API_URL: z.url().default("https://perp-api.phoenix.trade"),
    JUPITER_PREDICTION_API_URL: z.url().default("https://api.jup.ag/prediction/v1"),
    JUPITER_API_KEY: z.string().optional(),
    KEEPER_SECRET_KEY: z.string().optional(),
    /** Public key of the global Keeper (ADR-0001); web needs it to build Delegation, never the secret. */
    PARAS_KEEPER_ADDRESS: z.string().refine(isSolanaAddress, "must be a base58 32-byte address").optional(),
    /** Phoenix referral code used to activate new traders (server only). */
    PHOENIX_REFERRAL_CODE: z.string().optional(),
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    /** Bot username (no @), used to build `https://t.me/<bot>?start=<token>` deep links. */
    TELEGRAM_BOT_USERNAME: z.string().optional(),
    SESSION_SECRET: z.string().optional(),
    /** Domain named in the Sign-In With Solana message. */
    PARAS_WEB_DOMAIN: z.string().default("localhost:3000"),
  })
  .refine((e) => !(e.PARAS_MODE === "live" && e.PARAS_ODDS_SOURCE === "replay"), {
    message: "Replay odds source is disabled in live mode",
    path: ["PARAS_ODDS_SOURCE"],
  });

/**
 * Boot check for the Keeper: when both are set, the public key derived from
 * KEEPER_SECRET_KEY must equal PARAS_KEEPER_ADDRESS (the key users delegate to).
 */
export function assertKeeperKeyMatches(config: { keeperSecretKey?: string; keeperAddress?: string }): void {
  if (!config.keeperSecretKey || !config.keeperAddress) return;
  if (addressFromSecretKey(config.keeperSecretKey) !== config.keeperAddress)
    throw new Error("KEEPER_SECRET_KEY does not match PARAS_KEEPER_ADDRESS");
}

export type Config = ReturnType<typeof loadConfig>;

/** Parse and validate env. Empty strings count as unset. Throws on invalid config. */
export function loadConfig(env: Record<string, string | undefined>) {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const e = envSchema.parse(cleaned);
  return {
    mode: e.PARAS_MODE,
    allowLive: e.PARAS_ALLOW_LIVE,
    keeperEnabled: e.PARAS_KEEPER_ENABLED,
    pollIntervalMs: e.PARAS_POLL_INTERVAL_MS,
    triggerConfirmations: e.PARAS_TRIGGER_CONFIRMATIONS,
    liveMaxMarginMicroUsd: BigInt(Math.round(e.PARAS_LIVE_MAX_MARGIN_USD * 1_000_000)),
    oddsSource: e.PARAS_ODDS_SOURCE,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    solanaRpcUrl: e.SOLANA_RPC_URL,
    phoenixApiUrl: e.PHOENIX_API_URL,
    jupiterPredictionApiUrl: e.JUPITER_PREDICTION_API_URL,
    jupiterApiKey: e.JUPITER_API_KEY,
    keeperSecretKey: e.KEEPER_SECRET_KEY,
    keeperAddress: e.PARAS_KEEPER_ADDRESS,
    phoenixReferralCode: e.PHOENIX_REFERRAL_CODE,
    telegramBotToken: e.TELEGRAM_BOT_TOKEN,
    telegramBotUsername: e.TELEGRAM_BOT_USERNAME,
    sessionSecret: e.SESSION_SECRET,
    webDomain: e.PARAS_WEB_DOMAIN,
  };
}
