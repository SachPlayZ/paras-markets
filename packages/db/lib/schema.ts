import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

// Money is integer micro-USD (bigint); lots are bigint; Probabilities and fees are
// integer parts-per-million. Never floats (BRIEF §8).

export const MODES = ["paper", "live"] as const;
export const TRIGGER_TYPES = ["PROB_ABOVE", "PROB_BELOW", "RESOLVED_YES", "RESOLVED_NO"] as const;
export const SIDES = ["long", "short"] as const;
export const STRATEGY_STATUSES = [
  "DRAFT",
  "ARMED",
  "EXECUTING",
  "OPEN",
  "CLOSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
  "LIQUIDATED",
] as const;
/** Statuses a Strategy never leaves: its Sub-account can be swept back to the cross account. */
export const TERMINAL_STATUSES = ["CLOSED", "CANCELLED", "EXPIRED", "FAILED", "LIQUIDATED"] as const;
export const CLOSE_REASONS = ["USER", "RESOLVED"] as const;
export const ODDS_SOURCES = ["live", "replay"] as const;
/**
 * Paper orders are born `filled`. Live YES orders: `pending` (built, unsigned) →
 * `submitted` (signature recorded) → `partial` | `filled` | `failed`; `settled` on resolution.
 */
export const PREDICTION_ORDER_STATUSES = ["pending", "submitted", "partial", "filled", "failed", "settled"] as const;

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const microUsd = (name: string) => bigint(name, { mode: "bigint" });

export const users = pgTable("users", {
  wallet: text("wallet").primaryKey(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const strategies = pgTable(
  "strategies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    wallet: text("wallet")
      .notNull()
      .references(() => users.wallet),
    mode: text("mode", { enum: MODES }).notNull(),
    thesis: text("thesis"),
    eventId: text("event_id").notNull(),
    marketId: text("market_id").notNull(),
    triggerType: text("trigger_type", { enum: TRIGGER_TYPES }).notNull(),
    thresholdPpm: integer("threshold_ppm").notNull(),
    confirmationsSeen: integer("confirmations_seen").notNull().default(0),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: SIDES }).notNull(),
    marginMicroUsd: microUsd("margin_micro_usd").notNull(),
    leverage: integer("leverage").notNull(),
    slippageBps: integer("slippage_bps").notNull(),
    baseLots: bigint("base_lots", { mode: "bigint" }).notNull(),
    baseLotsDecimals: integer("base_lots_decimals").notNull(),
    takerFeePpm: integer("taker_fee_ppm").notNull(),
    autoClose: boolean("auto_close").notNull().default(true),
    closeReason: text("close_reason", { enum: CLOSE_REASONS }),
    yesMicroUsd: microUsd("yes_micro_usd"),
    oddsSource: text("odds_source", { enum: ODDS_SOURCES }).notNull(),
    replayFile: text("replay_file"),
    status: text("status", { enum: STRATEGY_STATUSES }).notNull(),
    armedAt: ts("armed_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("strategies_mode_status_idx").on(t.mode, t.status), index("strategies_wallet_idx").on(t.wallet)],
);

export const executions = pgTable("executions", {
  id: uuid("id").primaryKey().defaultRandom(),
  strategyId: uuid("strategy_id")
    .notNull()
    .unique()
    .references(() => strategies.id),
  mode: text("mode", { enum: MODES }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  txSignature: text("tx_signature"),
  filledBaseLots: bigint("filled_base_lots", { mode: "bigint" }),
  fillPriceMicroUsd: microUsd("fill_price_micro_usd"),
  feeMicroUsd: microUsd("fee_micro_usd"),
  executedAt: ts("executed_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const predictionOrders = pgTable(
  "prediction_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    strategyId: uuid("strategy_id")
      .notNull()
      .references(() => strategies.id),
    mode: text("mode", { enum: MODES }).notNull(),
    jupiterOrderId: text("jupiter_order_id"),
    /** Live only: the Jupiter position the order opens; close and claim target it. */
    jupiterPositionId: text("jupiter_position_id"),
    /** Live only: the unsigned build ({ transaction, txMeta, contracts }) handed to the user, kept so a repeated build returns it. */
    unsignedBuild: jsonb("unsigned_build").$type<Record<string, unknown>>(),
    txSignature: text("tx_signature"),
    /** YES shares in micro-units (1 share = 1_000_000). */
    shares: bigint("shares", { mode: "bigint" }).notNull(),
    avgPriceMicroUsd: microUsd("avg_price_micro_usd").notNull(),
    status: text("status", { enum: PREDICTION_ORDER_STATUSES }).notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("prediction_orders_strategy_idx").on(t.strategyId)],
);

export const paperPositions = pgTable(
  "paper_positions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    strategyId: uuid("strategy_id")
      .notNull()
      .references(() => strategies.id),
    mode: text("mode", { enum: MODES }).notNull().default("paper"),
    kind: text("kind", { enum: ["perp", "yes"] }).notNull(),
    side: text("side", { enum: SIDES }),
    /** Perp: base lots. YES: shares in micro-units. */
    size: bigint("size", { mode: "bigint" }).notNull(),
    entryPriceMicroUsd: microUsd("entry_price_micro_usd").notNull(),
    status: text("status", { enum: ["open", "closed"] }).notNull(),
    openedAt: ts("opened_at").notNull(),
    closedAt: ts("closed_at"),
  },
  (t) => [unique("paper_positions_strategy_kind_uq").on(t.strategyId, t.kind)],
);

export const oddsSnapshots = pgTable(
  "odds_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    marketId: text("market_id").notNull(),
    ts: ts("ts").notNull(),
    probPpm: integer("prob_ppm").notNull(),
  },
  (t) => [index("odds_snapshots_market_ts_idx").on(t.marketId, t.ts)],
);

export const activity = pgTable(
  "activity",
  {
    // Serial so same-timestamp rows keep insertion order.
    id: bigserial("id", { mode: "number" }).primaryKey(),
    strategyId: uuid("strategy_id").references(() => strategies.id),
    wallet: text("wallet").notNull(),
    mode: text("mode", { enum: MODES }).notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    ts: ts("ts").notNull(),
  },
  (t) => [index("activity_wallet_mode_ts_idx").on(t.wallet, t.mode, t.ts)],
);

/**
 * Telegram links: a one-time `link_token` (issued by `POST /api/telegram/link`)
 * is claimed once by the bot's `/start <token>`, binding `chat_id` to `wallet`.
 * A wallet may have several chats; an unclaimed token expires.
 */
export const telegramLinks = pgTable(
  "telegram_links",
  {
    linkToken: text("link_token").primaryKey(),
    wallet: text("wallet")
      .notNull()
      .references(() => users.wallet),
    chatId: text("chat_id"),
    expiresAt: ts("expires_at").notNull(),
    linkedAt: ts("linked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("telegram_links_wallet_idx").on(t.wallet)],
);

/**
 * The Strategy Sub-account of one Live Strategy (ADR-0002). The row reserves the
 * sub-account index at arm-tx time; `delegated_at` is set once the chain shows
 * the Keeper as position authority. `(wallet, trader_pda_index, subaccount_index)`
 * is unique so two Strategies never share an index.
 */
export const phoenixAccounts = pgTable(
  "phoenix_accounts",
  {
    strategyId: uuid("strategy_id")
      .primaryKey()
      .references(() => strategies.id),
    wallet: text("wallet")
      .notNull()
      .references(() => users.wallet),
    traderPdaIndex: integer("trader_pda_index").notNull().default(0),
    symbol: text("symbol").notNull(),
    /** Isolated sub-account index, always > 0 (0 is the cross account). */
    subaccountIndex: integer("subaccount_index").notNull(),
    /** Position authority last seen on chain (the Keeper once armed, the wallet after a revoke); null until first synced. */
    delegatedTo: text("delegated_to"),
    delegatedAt: ts("delegated_at"),
    /** The Keeper found collateral left in the Sub-account of a terminal Strategy: the user must sign "Withdraw to main" (the delegate cannot sweep). */
    withdrawNeededAt: ts("withdraw_needed_at"),
    /** The Sub-account was seen empty (swept to cross) after the Strategy ended. */
    sweptAt: ts("swept_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("phoenix_accounts_wallet_subaccount_uq").on(t.wallet, t.traderPdaIndex, t.subaccountIndex),
    check("phoenix_accounts_subaccount_index_positive", sql`${t.subaccountIndex} > 0`),
  ],
);

/** One-use Sign-In With Solana nonces: the exact message issued, consumed once on sign-in. */
export const authNonces = pgTable("auth_nonces", {
  nonce: text("nonce").primaryKey(),
  wallet: text("wallet").notNull(),
  message: text("message").notNull(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
});
