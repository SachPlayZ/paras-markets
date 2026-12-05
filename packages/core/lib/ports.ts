import type { Mode, OddsSourceKind, Side } from "@paras/db";
import type { Store } from "./store";

/** Probability of YES as integer parts-per-million (0..1_000_000). */
export type ProbabilityPpm = number;

/** Final outcome of a Market: yes or no. */
export type MarketResult = "yes" | "no";

export interface Clock {
  now(): Date;
}

/** One observation of a Market: Probability, YES prices, final result, and close time. */
export interface MarketSnapshot {
  /** null when no usable price exists; a null never fires a Probability Trigger. */
  probPpm: ProbabilityPpm | null;
  /** YES buy price in micro-USD; null when the source has no usable price. */
  buyYesPriceMicroUsd: bigint | null;
  /** YES sell price in micro-USD; marks the YES Leg, null when unknown. */
  sellYesPriceMicroUsd: bigint | null;
  /** null while the Market is unresolved. */
  result: MarketResult | null;
  /** null when the source has no close time. */
  closeTime: Date | null;
}

/** One Market inside an Event read: its snapshot plus identity. */
export interface EventMarketSnapshot extends MarketSnapshot {
  marketId: string;
  title: string;
}

export interface EventSnapshot {
  eventId: string;
  title: string | null;
  category: string | null;
  subcategory: string | null;
  tags: readonly string[];
  markets: readonly EventMarketSnapshot[];
}

/** A Market as browsed in the web app. */
export interface ListedMarket {
  marketId: string;
  title: string;
  status: string | null;
  probPpm: ProbabilityPpm | null;
  result: MarketResult | null;
  closeTime: Date | null;
  rules: string | null;
}

/** An Event as browsed in the web app (list and detail). */
export interface ListedEvent {
  eventId: string;
  title: string | null;
  category: string | null;
  imageUrl: string | null;
  closeTime: Date | null;
  volume24hMicroUsd: bigint;
  /** The Event's close condition text. */
  rules: string | null;
  rulesPdf: string | null;
  markets: readonly ListedMarket[];
}

/** Event browsing for the web app (Jupiter, polymarket only). */
export interface EventCatalog {
  listCategories(): Promise<string[]>;
  /** Active Events in a category, by 24h volume, highest first. */
  listEvents(category: string): Promise<ListedEvent[]>;
  getEvent(eventId: string): Promise<ListedEvent>;
}

export interface OddsSource {
  getMarketSnapshot(marketId: string): Promise<MarketSnapshot>;
  /** Optional batch read: live Jupiter fetches one Event per request. */
  getEvent?(eventId: string): Promise<EventSnapshot>;
}

/** The odds-source fields a Strategy carries; replay paths start at arm time. */
export interface OddsTarget {
  oddsSource: OddsSourceKind;
  replayFile: string | null;
  armedAt: Date | null;
}

export interface PerpPriceSource {
  getMarkPrice(symbol: string): Promise<bigint>; // micro-USD
}

export interface MarketInfo {
  symbol: string;
  baseLotsDecimals: number;
  takerFeePpm: number;
  maxLeverage: number;
  /**
   * Phoenix `riskFactors.maintenanceBps`: a fraction of INITIAL margin, not of
   * notional. Maintenance margin = notional / tier maxLeverage × maintenanceBps / 10_000
   * (e.g. SOL: 25x, 5000 bps → 2% of notional). See docs/VERIFIED.md.
   */
  maintenanceBps: number;
  volume24hMicroUsd: bigint;
}

export interface MarketCatalog {
  /** null if the symbol is unknown or inactive. */
  getMarket(symbol: string): Promise<MarketInfo | null>;
  /** Every active market, for Related Symbols suggestions. */
  listMarkets(): Promise<MarketInfo[]>;
}

/** One structured line per external call, with latency and outcome. */
export interface ExternalCallLog {
  call: string;
  outcome: "ok" | "error";
  latencyMs: number;
  status?: number;
  error?: string;
  detail?: Record<string, unknown>;
}

export type ExternalCallLogger = (entry: ExternalCallLog) => void;

export interface PerpFill {
  filledBaseLots: bigint;
  priceMicroUsd: bigint;
  feeMicroUsd: bigint;
  txSignature: string | null;
}

/** An open Perp Leg as the executor sees it: side, size, and average entry. */
export interface PerpPosition {
  side: Side;
  sizeBaseLots: bigint;
  entryPriceMicroUsd: bigint;
}

/**
 * Contract: throwing (or returning 0 lots) means the order was definitely NOT
 * placed; the keeper treats it as a failed attempt and may retry. An executor
 * with an ambiguous outcome (e.g. a timeout after submit) must resolve it, e.g.
 * by reading the position, before returning or throwing. `openMarket` is
 * idempotent per Strategy: when its Perp Leg already exists it returns that
 * position instead of ordering again. The Live executor (adapters/phoenix-perp.ts)
 * resolves the Strategy's wallet and Sub-account itself from the Store.
 */
export interface PerpExecutor {
  openMarket(p: {
    strategyId: string;
    symbol: string;
    side: Side;
    baseLots: bigint;
    slippageBps: number;
  }): Promise<PerpFill>;
  /** Reduce-only close of the whole Perp Leg. */
  close(p: { strategyId: string; symbol: string; slippageBps?: number }): Promise<PerpFill>;
  /** null when no Perp Leg is open (e.g. the venue already liquidated it). */
  getPosition(p: { strategyId: string; symbol: string }): Promise<PerpPosition | null>;
}

/** Collateral held by a Strategy Sub-account, read from Phoenix (no signing, no keeper key). */
export interface SubaccountState {
  /** Quote collateral in micro-USD; 0 when the Sub-account does not exist. */
  collateralMicroUsd(p: { wallet: string; subaccountIndex: number }): Promise<bigint>;
}

/** One YES Leg fill. Shares are micro-shares (1 share = 1_000_000). */
export interface PredictionFill {
  shares: bigint;
  /** Price paid per share, micro-USD. */
  avgPriceMicroUsd: bigint;
  /** Price the YES Leg is marked at, micro-USD (the YES sell price). */
  markPriceMicroUsd: bigint;
  jupiterOrderId: string | null;
  txSignature: string | null;
}

export interface PredictionExecutor {
  /** Buy the Strategy's YES Leg. Throwing means no YES position was opened. */
  buyYes(p: {
    strategyId: string;
    marketId: string;
    usdMicroUsd: bigint;
    buyYesPriceMicroUsd: bigint;
    sellYesPriceMicroUsd: bigint | null;
  }): Promise<PredictionFill>;
}

/** Jupiter order status; `pending` is ours for "Jupiter has no history for it yet". */
export type YesOrderStatus = "pending" | "created" | "partiallyfilled" | "filled" | "failed";

/** An unsigned base64 transaction for the user's wallet to sign; Paras never signs it. */
export interface UnsignedJupiterTx {
  transaction: string;
  txMeta: { blockhash: string; lastValidBlockHeight: number } | null;
}

export interface BuiltYesOrder extends UnsignedJupiterTx {
  orderPubkey: string;
  positionPubkey: string;
  /** Jupiter's `order.contracts`, kept verbatim (units undocumented). */
  contracts: string | null;
}

/**
 * Live YES Leg writes against Jupiter Prediction (key held server-side). Every
 * method only BUILDS a transaction or reads status: the user signs and submits,
 * the Keeper never calls this (BRIEF 5.5).
 */
export interface LiveYesOrders {
  buildBuy(p: { wallet: string; marketId: string; depositMicroUsd: bigint }): Promise<BuiltYesOrder>;
  /** Right after submit Jupiter may know nothing yet: that reads as `pending`. */
  orderStatus(orderPubkey: string): Promise<YesOrderStatus>;
  /** Close before resolution. */
  buildClose(p: { positionPubkey: string }): Promise<UnsignedJupiterTx>;
  /** Throws DomainError YES_NOT_SETTLED before the Market resolves. */
  buildClaim(p: { wallet: string; positionPubkey: string }): Promise<UnsignedJupiterTx>;
}

export type AlertType = "PERP_OPENED" | "FAILED" | "EXPIRED" | "AUTO_CLOSED" | "LIQUIDATED";

export interface Alert {
  type: AlertType;
  wallet: string;
  mode: Mode;
  strategyId: string;
  payload: Record<string, unknown>;
}

export interface Notifier {
  notify(alert: Alert): Promise<void>;
}

/** Mode-dependent hard caps. null means the cap does not apply in this Mode. */
export interface RiskCaps {
  /** Max margin per Strategy. */
  maxMarginMicroUsd: bigint | null;
  /** Max Strategies per wallet that are ARMED, EXECUTING or OPEN. */
  maxOpenStrategiesPerWallet: number | null;
}

/** An unsigned base64 v0 transaction for the user's wallet to sign (the user is fee payer). */
export interface UnsignedTx {
  transaction: string;
  recentBlockhash: string;
  lastValidBlockHeight: bigint;
}

/** `missing`: no Phoenix trader; `registered`: exists but gated; `activated`: may deposit and trade. */
export type TraderStatus = "missing" | "registered" | "activated";

export interface TraderOnChain {
  status: TraderStatus;
  /** Isolated sub-account indexes (> 0) already registered on chain for pda index 0. */
  subaccountIndexes: readonly number[];
}

/** Outcome of Phoenix's referral activation submit. */
export interface RegisterSubmit {
  status: "activated" | "submitted" | "already_activated";
  signature: string | null;
}

/**
 * Phoenix onboarding transactions for the Live Mode web flow. Builders return
 * unsigned transactions: the user's wallet signs in the browser. The Rise-backed
 * adapter is in adapters/rise-onboarding.ts.
 */
export interface PhoenixOnboarding {
  traderOnChain(wallet: string): Promise<TraderOnChain>;
  /** Register (when `includeRegister`) and referral-activate the cross account. */
  buildRegisterTx(p: { wallet: string; referralCode: string; includeRegister: boolean }): Promise<UnsignedTx>;
  /** Submit the user-signed register/activate tx; Phoenix co-signs and sends it. */
  sendRegisterTx(p: {
    wallet: string;
    referralCode: string;
    recentBlockhash: string;
    signedTransaction: string;
  }): Promise<RegisterSubmit>;
  /**
   * In order, each user-signed: [register sub-account when `registerSubaccount`],
   * deposit USDC to cross, TransferCollateral cross → sub-account, delegate to `keeper`.
   * May split across two transactions when one does not fit.
   */
  buildArmTxs(p: {
    wallet: string;
    subaccountIndex: number;
    registerSubaccount: boolean;
    marginMicroUsd: bigint;
    keeper: string;
  }): Promise<UnsignedTx[]>;
  /**
   * "Withdraw to main": TransferCollateralChildToParent, Sub-account → cross. User-signed
   * (the Keeper's delegation cannot sweep, #10); the user is the fee payer.
   */
  buildSweepTx(p: { wallet: string; subaccountIndex: number }): Promise<UnsignedTx>;
  /** Re-delegate the sub-account's position authority to `wallet` itself. */
  buildRevokeTx(p: { wallet: string; subaccountIndex: number }): Promise<UnsignedTx>;
  /** The sub-account's position authority on chain; null if it does not exist. */
  positionAuthority(wallet: string, subaccountIndex: number): Promise<string | null>;
}

export interface Ports {
  mode: Mode;
  /** False stops every execution in the keeper tick. */
  keeperEnabled: boolean;
  /** Odds sources a Strategy may use in this Mode (Replay is paper-only). */
  allowedOddsSources: readonly OddsSourceKind[];
  risk: RiskCaps;
  triggerConfirmations: number;
  store: Store;
  clock: Clock;
  /** Live Jupiter reads, also used for Event metadata in Replay mode. */
  liveOdds: OddsSource;
  /** Odds for one Strategy: live Jupiter or its Replay path. */
  oddsFor(target: OddsTarget): OddsSource;
  price: PerpPriceSource;
  catalog: MarketCatalog;
  perp: PerpExecutor;
  /** Live Sub-account reads; null in Paper or when SOLANA_RPC_URL is unset. */
  subaccounts: SubaccountState | null;
  prediction: PredictionExecutor;
  /** Live YES order building; null when Jupiter writes are not configured (or in Paper). */
  liveYes: LiveYesOrders | null;
  notifier: Notifier;
}
