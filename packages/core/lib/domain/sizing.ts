/** Integer division rounding up (against the trader for fees and fills). */
export const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function assertSizable(p: { leverage: number; priceMicroUsd: bigint }) {
  if (p.priceMicroUsd <= 0n) throw new RangeError("price must be positive");
  if (p.leverage < 1) throw new RangeError("leverage must be at least 1");
}

/** baseLots = floor(margin × leverage / price × 10^lotDecimals), in integer math. */
export function sizeBaseLots(p: {
  marginMicroUsd: bigint;
  leverage: number;
  priceMicroUsd: bigint;
  baseLotsDecimals: number;
}): bigint {
  assertSizable(p);
  const notional = p.marginMicroUsd * BigInt(p.leverage);
  // Micro-priced markets have negative lot decimals (1 lot = 10^-d base units).
  return p.baseLotsDecimals >= 0
    ? (notional * 10n ** BigInt(p.baseLotsDecimals)) / p.priceMicroUsd
    : notional / (p.priceMicroUsd * 10n ** BigInt(-p.baseLotsDecimals));
}

/**
 * Smallest margin that still sizes at least 1 lot at this leverage:
 * ceil(price / (leverage × 10^lotDecimals)).
 */
export function minimumMarginForOneLot(p: {
  leverage: number;
  priceMicroUsd: bigint;
  baseLotsDecimals: number;
}): bigint {
  assertSizable(p);
  return p.baseLotsDecimals >= 0
    ? ceilDiv(p.priceMicroUsd, BigInt(p.leverage) * 10n ** BigInt(p.baseLotsDecimals))
    : ceilDiv(p.priceMicroUsd * 10n ** BigInt(-p.baseLotsDecimals), BigInt(p.leverage));
}

/** Notional of `lots` at `price`: lots × price / 10^lotDecimals (lot decimals may be negative). */
export function notionalMicroUsd(lots: bigint, priceMicroUsd: bigint, baseLotsDecimals: number): bigint {
  return baseLotsDecimals >= 0
    ? (lots * priceMicroUsd) / 10n ** BigInt(baseLotsDecimals)
    : lots * priceMicroUsd * 10n ** BigInt(-baseLotsDecimals);
}
