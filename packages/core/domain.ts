// Pure domain rules (no I/O): sizing, risk caps, Trigger evaluation, Related Symbols.
export { minimumMarginForOneLot, notionalMicroUsd, sizeBaseLots } from "./lib/domain/sizing";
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
export {
  liquidationCheck,
  positionPnlMicroUsd,
  type LiquidationCheck,
  type LiquidationInput,
} from "./lib/domain/liquidation";
export {
  EVENT_CATEGORY_SYMBOLS,
  suggestRelatedSymbols,
  type RelatedSymbolInput,
} from "./lib/domain/related-symbols";
