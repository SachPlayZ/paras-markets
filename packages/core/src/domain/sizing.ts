const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** baseLots = floor(margin × leverage / price × 10^lotDecimals), in integer math. */
export function sizeBaseLots(p: {
  marginMicroUsd: bigint;
  leverage: number;
  priceMicroUsd: bigint;
  baseLotsDecimals: number;
}): bigint {
  if (p.priceMicroUsd <= 0n) throw new RangeError("price must be positive");
  if (p.leverage < 1) throw new RangeError("leverage must be at least 1");
  return (p.marginMicroUsd * BigInt(p.leverage) * 10n ** BigInt(p.baseLotsDecimals)) / p.priceMicroUsd;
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
  if (p.priceMicroUsd <= 0n) throw new RangeError("price must be positive");
  if (p.leverage < 1) throw new RangeError("leverage must be at least 1");
  return ceilDiv(p.priceMicroUsd, BigInt(p.leverage) * 10n ** BigInt(p.baseLotsDecimals));
}
