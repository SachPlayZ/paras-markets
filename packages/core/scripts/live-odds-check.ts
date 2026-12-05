/**
 * Manual mainnet check for #3 — a paper Strategy on live Jupiter odds and a
 * live Phoenix mark price, evaluated through the real core seam on PGlite.
 *
 * Run: pnpm --filter @paras/core live-check
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { migrationsFolder, schema } from "@paras/db";
import {
  createDrizzleStore,
  createJupiterOddsSource,
  createParas,
  createPhoenixMarketCatalog,
  createPhoenixPriceSource,
  createPorts,
  loadConfig,
  type ExternalCallLogger,
} from "../index";

const FED_EVENT = "POLY-770450";
const FED_25BPS_CUT = "POLY-3215006";

const log: ExternalCallLogger = (entry) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
const config = loadConfig({ PARAS_MODE: "paper" });

const db = drizzle(new PGlite(), { schema });
await migrate(db, { migrationsFolder });
const store = createDrizzleStore(db);
const clock = { now: () => new Date() };

const ports = createPorts(config, {
  store,
  clock,
  price: createPhoenixPriceSource({ baseUrl: config.phoenixApiUrl, log }),
  catalog: createPhoenixMarketCatalog({ baseUrl: config.phoenixApiUrl, log }),
  liveOdds: createJupiterOddsSource({ baseUrl: config.jupiterPredictionApiUrl, log }),
  notifier: { notify: async (a) => console.log(JSON.stringify({ msg: "alert", ...a })) },
  loadReplay: () => {
    throw new Error("Replay is not used in the live check");
  },
});
const paras = createParas(ports);

const relatedSymbols = await paras.relatedSymbols(FED_EVENT);
const armed = await paras.armStrategy({
  wallet: "MainnetCheck1111",
  thesis: "Manual #3 check: live Fed odds, paper SOL long",
  eventId: FED_EVENT,
  marketId: FED_25BPS_CUT,
  triggerType: "PROB_ABOVE",
  thresholdPpm: 0,
  symbol: "SOL",
  side: "long",
  marginMicroUsd: 5_000_000n,
  leverage: 3,
  slippageBps: 100,
  oddsSource: "live",
  expiresAt: new Date("2026-12-09T23:59:00Z"),
});

const tick1 = await paras.keeperTick();
const tick2 = await paras.keeperTick();

const final = await store.getStrategy(armed.id);
const execution = await store.getExecution(armed.id);
const snapshots = await store.getOddsSnapshots(FED_25BPS_CUT);

console.log(
  JSON.stringify(
    {
      relatedSymbols: relatedSymbols.map((m) => m.symbol),
      armed: { id: armed.id, status: armed.status, baseLots: armed.baseLots.toString(), mode: armed.mode },
      ticks: [tick1, tick2],
      finalStatus: final?.status,
      confirmationsSeen: final?.confirmationsSeen,
      execution: execution && {
        fillPriceMicroUsd: execution.fillPriceMicroUsd?.toString(),
        feeMicroUsd: execution.feeMicroUsd?.toString(),
        attempts: execution.attempts,
      },
      oddsSnapshots: snapshots.map((s) => ({ marketId: s.marketId, probPpm: s.probPpm, ts: s.ts.toISOString() })),
    },
    null,
    2,
  ),
);
