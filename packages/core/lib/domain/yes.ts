import type { MarketResult } from "../ports";

/** One YES share is 1_000_000 micro-shares. */
export const SHARE_SCALE = 1_000_000n;
/** A winning YES share settles at $1.00 (micro-USD). */
export const YES_SETTLEMENT_PRICE_MICRO_USD = 1_000_000n;

/** Value of `shares` at `priceMicroUsd`, in micro-USD (floored, never a float). */
export function yesPositionValueMicroUsd(shares: bigint, priceMicroUsd: bigint): bigint {
  return (shares * priceMicroUsd) / SHARE_SCALE;
}

/** Payout of `shares` on resolution: $1 per share on YES, $0 on NO. */
export function yesSettlementMicroUsd(shares: bigint, result: MarketResult): bigint {
  return result === "yes" ? yesPositionValueMicroUsd(shares, YES_SETTLEMENT_PRICE_MICRO_USD) : 0n;
}

/** Jupiter rejects orders under $5 ("Minimum order is $5"); Live YES Legs are checked before calling it. */
export const MIN_LIVE_YES_ORDER_MICRO_USD = 5_000_000n;
