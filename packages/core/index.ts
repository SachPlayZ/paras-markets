// Application entry point: config, ports, adapter factory, Store, and the
// commands + keeper tick. Pure domain rules are in ./domain.ts.
export { loadConfig, type Config } from "./lib/config";
export type {
  Alert,
  AlertType,
  Clock,
  MarketCatalog,
  MarketInfo,
  MarketResult,
  MarketSnapshot,
  Notifier,
  OddsTarget,
  OddsSource,
  PerpExecutor,
  PerpFill,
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
