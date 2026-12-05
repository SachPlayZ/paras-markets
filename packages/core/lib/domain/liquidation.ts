import type { Side } from "@paras/db";

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Notional of a Perp Leg at a price: lots × price / 10^baseLotsDecimals. */
function notionalMicroUsd(sizeBaseLots: bigint, priceMicroUsd: bigint, baseLotsDecimals: number): bigint {
  return (sizeBaseLots * priceMicroUsd) / 10n ** BigInt(baseLotsDecimals);
}

/** Mark-to-market PnL at `priceMicroUsd`: long gains as price rises, short as it falls. */
export function positionPnlMicroUsd(p: {
  side: Side;
  sizeBaseLots: bigint;
  entryPriceMicroUsd: bigint;
  priceMicroUsd: bigint;
  baseLotsDecimals: number;
}): bigint {
  const delta = p.side === "long" ? p.priceMicroUsd - p.entryPriceMicroUsd : p.entryPriceMicroUsd - p.priceMicroUsd;
  return notionalMicroUsd(p.sizeBaseLots, delta, p.baseLotsDecimals);
}

export interface LiquidationInput {
  side: Side;
  sizeBaseLots: bigint;
  entryPriceMicroUsd: bigint;
  markPriceMicroUsd: bigint;
  baseLotsDecimals: number;
  /** The Strategy's margin, in micro-USD. */
  marginMicroUsd: bigint;
  /** Fees already paid on the open, in micro-USD. */
  feesMicroUsd: bigint;
  /** The Market's maintenance margin, in basis points of notional. */
  maintenanceMarginBps: number;
}

export interface LiquidationCheck {
  unrealisedPnlMicroUsd: bigint;
  /** Margin + unrealised PnL − fees. */
  equityMicroUsd: bigint;
  /** Notional at the mark × maintenance bps. */
  maintenanceMicroUsd: bigint;
  /** Equity at or below maintenance: the position is liquidated. */
  breached: boolean;
}

/** Sim liquidation rule (BRIEF §5.4): equity ≤ maintenance × the Market's risk factor. */
export function liquidationCheck(i: LiquidationInput): LiquidationCheck {
  const unrealisedPnlMicroUsd = positionPnlMicroUsd({
    side: i.side,
    sizeBaseLots: i.sizeBaseLots,
    entryPriceMicroUsd: i.entryPriceMicroUsd,
    priceMicroUsd: i.markPriceMicroUsd,
    baseLotsDecimals: i.baseLotsDecimals,
  });
  const equityMicroUsd = i.marginMicroUsd + unrealisedPnlMicroUsd - i.feesMicroUsd;
  const notional = notionalMicroUsd(i.sizeBaseLots, i.markPriceMicroUsd, i.baseLotsDecimals);
  const maintenanceMicroUsd = ceilDiv(notional * BigInt(i.maintenanceMarginBps), 10_000n);
  return {
    unrealisedPnlMicroUsd,
    equityMicroUsd,
    maintenanceMicroUsd,
    breached: equityMicroUsd <= maintenanceMicroUsd,
  };
}
