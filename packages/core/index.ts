// Application entry point: config, ports, adapter factory, Store, and the
// commands + keeper tick. Pure domain rules are in ./domain.ts.
export { loadConfig, type Config } from "./lib/config";
export type {
  Alert,
  AlertType,
  Clock,
  EventMarketSnapshot,
  EventSnapshot,
  ExternalCallLog,
  ExternalCallLogger,
  MarketCatalog,
  MarketInfo,
  MarketResult,
  MarketSnapshot,
  Notifier,
  OddsTarget,
  OddsSource,
  PerpExecutor,
  PerpFill,
  PerpPosition,
  PerpPriceSource,
  Ports,
  PredictionExecutor,
  PredictionFill,
  ProbabilityPpm,
  RiskCaps,
} from "./lib/ports";
export { DomainError, type DomainErrorCode } from "./lib/domain/errors";
export { createDrizzleStore, type Store } from "./lib/store";
export { createPorts, type Externals } from "./lib/factory";
export { replayPathSchema, type ReplayPath } from "./lib/adapters/replay-odds";
export {
  createParas,
  MAX_EXECUTION_ATTEMPTS,
  RETRY_BACKOFF_MS,
  type ArmStrategyInput,
  type Paras,
  type TickResult,
} from "./lib/app/paras";
export {
  createJupiterOddsSource,
  jupiterEventSchema,
  jupiterMarketSchema,
  probabilityPpmFromPricing,
  toEventSnapshot,
  toMarketSnapshot,
  type JupiterEvent,
  type JupiterMarket,
  type JupiterOddsOptions,
  type JupiterOddsSource,
} from "./lib/adapters/jupiter-odds";
export { createPhoenixPriceSource, type PhoenixPriceOptions } from "./lib/adapters/phoenix-price";
export { createPhoenixMarketCatalog, type PhoenixCatalogOptions } from "./lib/adapters/phoenix-catalog";
export { decimalToMicro } from "./lib/adapters/decimal";
export type { FetchLike, HttpOptions, HttpResponseLike } from "./lib/adapters/http";
