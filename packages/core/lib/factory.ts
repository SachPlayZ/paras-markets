import type { Config } from "./config";
import type { Store } from "./store";
import type {
  Clock,
  MarketCatalog,
  Notifier,
  OddsSource,
  OddsTarget,
  PerpExecutor,
  PerpPriceSource,
  LiveYesOrders,
  PredictionExecutor,
  Ports,
} from "./ports";
import { createReplayOddsSource, type ReplayPath } from "./adapters/replay-odds";
import { createSimPerpExecutor } from "./adapters/sim-perp";
import { createSimPredictionExecutor } from "./adapters/sim-prediction";
import { LIVE_MAX_OPEN_STRATEGIES_PER_WALLET } from "./domain/risk";

export interface Externals {
  store: Store;
  clock: Clock;
  price: PerpPriceSource;
  catalog: MarketCatalog;
  notifier: Notifier;
  /** Live Jupiter odds, also the Event metadata source in Replay mode. */
  liveOdds: OddsSource;
  /** Perp executor override (tests, or a future live executor). */
  perp?: PerpExecutor;
  /** YES Leg executor override (tests, or a future live executor). */
  prediction?: PredictionExecutor;
  /** Live YES order builder (Jupiter write API); omit when JUPITER_API_KEY is unset. */
  liveYes?: LiveYesOrders;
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

  const prediction =
    ext.prediction ??
    (mode === "paper"
      ? createSimPredictionExecutor()
      : {
          // The Live YES Leg is user-signed through `liveYes`, never bought by the app at arm time.
          buyYes: () => Promise.reject(new Error("Live YES Leg is user-signed: use the order route")),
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
    liveOdds: ext.liveOdds,
    oddsFor,
    price: ext.price,
    catalog: ext.catalog,
    perp,
    prediction,
    liveYes: mode === "live" ? (ext.liveYes ?? null) : null,
    notifier: ext.notifier,
  };
}
