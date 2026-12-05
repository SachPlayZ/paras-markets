// Application entry point: config, ports, adapter factory, Store, and the
// commands + keeper tick. Pure domain rules are in ./domain.ts.
export { assertKeeperKeyMatches, loadConfig, type Config } from "./lib/config";
export type {
  Alert,
  AlertType,
  Clock,
  EventMarketSnapshot,
  EventCatalog,
  EventSnapshot,
  ExternalCallLog,
  ExternalCallLogger,
  ListedEvent,
  ListedMarket,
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
  BuiltYesOrder,
  LiveYesOrders,
  PhoenixOnboarding,
  Ports,
  PredictionExecutor,
  PredictionFill,
  ProbabilityPpm,
  RegisterSubmit,
  RiskCaps,
  SubaccountState,
  TraderOnChain,
  TraderStatus,
  UnsignedJupiterTx,
  UnsignedTx,
  YesOrderStatus,
} from "./lib/ports";
export { addressFromSecretKey, isSolanaAddress } from "./lib/domain/address";
export { DomainError, UpstreamError, type DomainErrorCode } from "./lib/domain/errors";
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
export { createAuth, AuthError, CHALLENGE_TTL_MS, SESSION_TTL_MS, type Auth, type AuthOptions } from "./lib/app/auth";
export {
  createOnboarding,
  type ArmTxResult,
  type Onboarding,
  type OnboardingDeps,
  type RegisterTxResult,
} from "./lib/app/onboarding";
export {
  createTelegramLinker,
  telegramDeepLink,
  TELEGRAM_LINK_TTL_MS,
  type TelegramLink,
  type TelegramLinker,
  type TelegramLinkerOptions,
} from "./lib/app/telegram";
export {
  createApi,
  createStrategySchema,
  DEFAULT_EVENT_CATEGORY,
  toJson,
  type Api,
  type ApiResponse,
  type SessionToken,
} from "./lib/app/api";
export {
  createJupiterEventCatalog,
  toListedEvent,
  type JupiterEventCatalogOptions,
} from "./lib/adapters/jupiter-events";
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
export {
  baseLotsToUnits,
  createPhoenixPerpExecutor,
  createRiseSubaccountState,
  createTradeRpc,
  createTradeSender,
  keeperSignerFromSecret,
  PreflightFailure,
  RefusedToSign,
  priceLimitMicroUsd,
  type PhoenixPerpOptions,
  type SenderOptions,
  type TradeRpc,
} from "./lib/adapters/phoenix-perp";
export { solscanTxUrl } from "./lib/domain/solscan";
export { createRiseOnboarding, type RiseOnboardingOptions } from "./lib/adapters/rise-onboarding";
export {
  createJupiterLiveYesOrders,
  type JupiterLiveYesOptions,
} from "./lib/adapters/jupiter-live-yes";
export { createPhoenixPriceSource, type PhoenixPriceOptions } from "./lib/adapters/phoenix-price";
export { createPhoenixMarketCatalog, type PhoenixCatalogOptions } from "./lib/adapters/phoenix-catalog";
export { decimalToMicro } from "./lib/adapters/decimal";
export type { FetchLike, HttpOptions, HttpRequestInit, HttpResponseLike } from "./lib/adapters/http";
export {
  createTelegramBot,
  createTelegramNotifier,
  formatTelegramAlert,
  TELEGRAM_API_BASE_URL,
  type TelegramBot,
  type TelegramBotOptions,
  type TelegramUpdate,
} from "./lib/adapters/telegram";
