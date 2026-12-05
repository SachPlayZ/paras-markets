/** Hard caps from BRIEF §5.9. Mode-dependent caps live on Ports.risk, not here. */
export const MAX_LEVERAGE = 5;
export const DEFAULT_SLIPPAGE_BPS = 100;
export const MAX_SLIPPAGE_BPS = 300;
export const LIVE_MAX_OPEN_STRATEGIES_PER_WALLET = 3;

/** Leverage a Strategy may use on a Market: min(5×, the Market's own max). */
export function maxAllowedLeverage(marketMaxLeverage: number): number {
  return Math.min(MAX_LEVERAGE, marketMaxLeverage);
}
