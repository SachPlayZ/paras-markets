import type { Side } from "@paras/db";
import { ceilDiv, notionalMicroUsd } from "./sizing";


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
  /** Phoenix riskFactors.maintenanceBps: a fraction of INITIAL margin (see docs/VERIFIED.md). */
  maintenanceBps: number;
  /** The Market's max leverage; initial margin = notional / maxLeverage. */
  maxLeverage: number;
}

export interface LiquidationCheck {
  unrealisedPnlMicroUsd: bigint;
  /** Margin + unrealised PnL − fees. */
  equityMicroUsd: bigint;
  /** Initial margin (notional / max leverage) × maintenance bps. */
  maintenanceMicroUsd: bigint;
  /** Equity at or below maintenance: the position is liquidated. */
  breached: boolean;
}

/**
 * Sim liquidation rule (BRIEF §5.4): equity ≤ maintenance margin, where
 * maintenance = notional / maxLeverage × maintenanceBps (Phoenix margin math).
 */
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
  // maxLeverage may be fractional (tiers): scale by 100 to stay in integers.
  const leverageX100 = BigInt(Math.round(i.maxLeverage * 100));
  const maintenanceMicroUsd = ceilDiv(notional * BigInt(i.maintenanceBps) * 100n, leverageX100 * 10_000n);
  return {
    unrealisedPnlMicroUsd,
    equityMicroUsd,
    maintenanceMicroUsd,
    breached: equityMicroUsd <= maintenanceMicroUsd,
  };
}
