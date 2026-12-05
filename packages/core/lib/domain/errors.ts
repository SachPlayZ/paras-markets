/** Error codes the web API can surface to the trader. */
export type DomainErrorCode =
  | "ODDS_SOURCE_NOT_ALLOWED"
  | "UNKNOWN_SYMBOL"
  | "LEVERAGE_OUT_OF_RANGE"
  | "SLIPPAGE_OUT_OF_RANGE"
  | "INVALID_MARKET_PRICE"
  | "ORDER_BELOW_MIN_LOT"
  | "MARGIN_ABOVE_MAX"
  | "TOO_MANY_OPEN_STRATEGIES"
  | "INVALID_YES_AMOUNT"
  | "STRATEGY_NOT_FOUND"
  | "STRATEGY_NOT_ARMED"
  | "STRATEGY_NOT_OPEN"
  | "TELEGRAM_NOT_CONFIGURED"
  | "LIVE_NOT_CONFIGURED"
  | "REFERRAL_NOT_CONFIGURED"
  | "NOT_LIVE_MODE"
  | "TRADER_NOT_ACTIVATED"
  | "SUBACCOUNTS_EXHAUSTED"
  | "PHOENIX_ACCOUNT_NOT_FOUND"
  | "ALREADY_ARMED_ON_CHAIN"
  | "JUPITER_NOT_CONFIGURED"
  | "STRATEGY_NOT_ACTIVE"
  | "YES_BELOW_MIN_ORDER"
  | "YES_NO_AMOUNT"
  | "YES_ORDER_EXISTS"
  | "YES_ORDER_NOT_FOUND"
  | "YES_ORDER_SIGNATURE_CONFLICT"
  | "YES_NO_POSITION"
  | "YES_NOT_SETTLED"
  | "STRATEGY_STILL_ACTIVE"
  | "NOTHING_TO_WITHDRAW";

/**
 * A rejected command with a stable code and machine-readable details (e.g. the
 * minimum margin for one lot). Money fields are micro-USD strings, never bigint,
 * so the web API can JSON-encode them directly.
 */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: DomainErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

/** A failed read or write on an external service (Jupiter, Phoenix, Solana RPC): the web API answers 502. */
export class UpstreamError extends Error {
  constructor(cause: unknown) {
    super("Upstream call failed", { cause });
    this.name = "UpstreamError";
  }
}
