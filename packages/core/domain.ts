// Pure domain rules (no I/O): sizing, risk caps, Trigger evaluation, Related Symbols.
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
  EVENT_CATEGORY_SYMBOLS,
  suggestRelatedSymbols,
  type RelatedSymbolInput,
} from "./lib/domain/related-symbols";
