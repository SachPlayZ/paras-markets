import type { Mode, OddsSourceKind, Side, Strategy } from "@paras/db";
import type { Store } from "./store";

/** Probability of YES as integer parts-per-million (0..1_000_000). */
export type ProbabilityPpm = number;

export interface Clock {
  now(): Date;
}

export interface OddsSource {
  /** null when no usable price exists; a null never fires a Trigger. */
  getMarketProbability(marketId: string): Promise<ProbabilityPpm | null>;
}

export interface PerpPriceSource {
  getMarkPrice(symbol: string): Promise<bigint>; // micro-USD
}

export interface MarketInfo {
  symbol: string;
  baseLotsDecimals: number;
  takerFeePpm: number;
  maxLeverage: number;
}

export interface MarketCatalog {
  /** null if the symbol is unknown or inactive. */
  getMarket(symbol: string): Promise<MarketInfo | null>;
}

export interface PerpFill {
  filledBaseLots: bigint;
  priceMicroUsd: bigint;
  feeMicroUsd: bigint;
  txSignature: string | null;
}

export interface PerpExecutor {
  openMarket(p: {
    strategyId: string;
    symbol: string;
    side: Side;
    baseLots: bigint;
    slippageBps: number;
  }): Promise<PerpFill>;
}

export type AlertType = "PERP_OPENED" | "FAILED";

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
  /** Odds for one Strategy: live Jupiter or its Replay path. */
  oddsFor(strategy: Strategy): OddsSource;
  price: PerpPriceSource;
  catalog: MarketCatalog;
  perp: PerpExecutor;
  notifier: Notifier;
}
