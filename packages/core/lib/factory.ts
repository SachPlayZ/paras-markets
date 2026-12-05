import type { Config } from "./config";
import type { Store } from "./store";
import type { Clock, MarketCatalog, Notifier, OddsSource, OddsTarget, PerpExecutor, PerpPriceSource, Ports } from "./ports";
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
  /** Perp executor override (tests, or a future live executor). */
  perp?: PerpExecutor;
  loadReplay(file: string): ReplayPath;
}

/** The only place Mode is branched: builds the ports for the configured Mode. */
export function createPorts(config: Config, ext: Externals): Ports {
  const { mode } = config;

  const oddsFor = (t: OddsTarget): OddsSource => {
    if (t.oddsSource === "replay") {
      if (mode !== "paper") throw new Error("Replay odds source is disabled in live mode");
      if (!t.replayFile || !t.armedAt) throw new Error("Replay Strategy has no replay file or arm time");
      return createReplayOddsSource({ path: ext.loadReplay(t.replayFile), startAt: t.armedAt, clock: ext.clock });
    }
    if (!ext.liveOdds) throw new Error("Live odds source not configured"); // OPEN: Jupiter adapter lands in #3
    return ext.liveOdds;
  };

  const perp =
    ext.perp ??
    (mode === "paper"
      ? createSimPerpExecutor({ price: ext.price, catalog: ext.catalog, store: ext.store, clock: ext.clock })
      : {
          openMarket: () => Promise.reject(new Error("Live Perp execution not implemented")), // #12
          close: () => Promise.reject(new Error("Live Perp execution not implemented")), // #12
          getPosition: () => Promise.reject(new Error("Live Perp execution not implemented")), // #12
        });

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
