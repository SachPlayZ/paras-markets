/** baseLots = floor(margin × leverage / price × 10^lotDecimals), in integer math. */
export function sizeBaseLots(p: {
  marginMicroUsd: bigint;
  leverage: number;
  priceMicroUsd: bigint;
  baseLotsDecimals: number;
}): bigint {
  return (p.marginMicroUsd * BigInt(p.leverage) * 10n ** BigInt(p.baseLotsDecimals)) / p.priceMicroUsd;
}
