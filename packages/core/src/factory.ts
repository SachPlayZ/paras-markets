import type { Strategy } from "@paras/db";
import type { Config } from "./config";
import type { Store } from "./store";
import type { Clock, MarketCatalog, Notifier, OddsSource, PerpPriceSource, Ports } from "./ports";
import { createReplayOddsSource, type ReplayPath } from "./adapters/replay-odds";
import { createSimPerpExecutor } from "./adapters/sim-perp";
import { LIVE_MAX_OPEN_STRATEGIES_PER_WALLET } from "./domain/risk";

export interface Externals {
  store: Store;
  clock: Clock;
  price: PerpPriceSource;
  catalog: MarketCatalog;
  notifier: Notifier;
  /** Live Jupiter odds (#3). */
  liveOdds?: OddsSource;
  loadReplay(file: string): ReplayPath;
}

/** The only place Mode is branched: builds the ports for the configured Mode. */
export function createPorts(config: Config, ext: Externals): Ports {
  const { mode } = config;

  const oddsFor = (s: Strategy): OddsSource => {
    if (s.oddsSource === "replay") {
      if (mode !== "paper") throw new Error("Replay odds source is disabled in live mode");
      if (!s.replayFile || !s.armedAt) throw new Error(`Strategy ${s.id} has no replay file or arm time`);
      return createReplayOddsSource({ path: ext.loadReplay(s.replayFile), startAt: s.armedAt, clock: ext.clock });
    }
    if (!ext.liveOdds) throw new Error("Live odds source not configured"); // OPEN: Jupiter adapter lands in #3
    return ext.liveOdds;
  };

  const perp =
    mode === "paper"
      ? createSimPerpExecutor({ price: ext.price, catalog: ext.catalog, store: ext.store, clock: ext.clock })
      : {
          openMarket: () => Promise.reject(new Error("Live Perp execution not implemented")), // #12
        };

  return {
    mode,
    keeperEnabled: config.keeperEnabled,
    allowedOddsSources: mode === "paper" ? ["live", "replay"] : ["live"],
    risk: {
      maxMarginMicroUsd: mode === "live" ? config.liveMaxMarginMicroUsd : null,
      maxOpenStrategiesPerWallet: mode === "live" ? LIVE_MAX_OPEN_STRATEGIES_PER_WALLET : null,
    },
    triggerConfirmations: config.triggerConfirmations,
    store: ext.store,
    clock: ext.clock,
    oddsFor,
    price: ext.price,
    catalog: ext.catalog,
    perp,
    notifier: ext.notifier,
  };
}
