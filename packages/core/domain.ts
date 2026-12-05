// Pure domain rules (no I/O): sizing, risk caps and Trigger evaluation.
export { minimumMarginForOneLot, sizeBaseLots } from "./lib/domain/sizing";
export {
  DEFAULT_SLIPPAGE_BPS,
  LIVE_MAX_OPEN_STRATEGIES_PER_WALLET,
  MAX_LEVERAGE,
  MAX_SLIPPAGE_BPS,
  maxAllowedLeverage,
} from "./lib/domain/risk";
export { isResolvedTrigger, nextConfirmations, triggerHolds } from "./lib/domain/trigger";
export {
  SHARE_SCALE,
  YES_SETTLEMENT_PRICE_MICRO_USD,
  yesPositionValueMicroUsd,
  yesSettlementMicroUsd,
} from "./lib/domain/yes";
