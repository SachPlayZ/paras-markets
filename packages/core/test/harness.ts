import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { migrationsFolder, schema, type Db } from "@paras/db";
import {
  createParas,
  createPorts,
  createDrizzleStore,
  loadConfig,
  replayPathSchema,
  type Alert,
  type Clock,
  type MarketCatalog,
  type MarketInfo,
  type MarketSnapshot,
  type OddsSource,
  type PerpExecutor,
  type PerpPriceSource,
} from "../src";

export const FED_EVENT = "POLY-770450";
export const FED_25BPS_CUT = "POLY-3215006";
export const SOL: MarketInfo = { symbol: "SOL", baseLotsDecimals: 2, takerFeePpm: 350, maxLeverage: 25 };

export function fixtureReplay(file: string) {
  const url = new URL(`../../../fixtures/replays/${file}`, import.meta.url);
  return replayPathSchema.parse(JSON.parse(readFileSync(url, "utf8")));
}

export class FakeClock implements Clock {
  constructor(private t: Date) {}
  now() {
    return this.t;
  }
  advance(ms: number) {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export async function createTestDb(): Promise<Db> {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder });
  return db;
}

export async function createHarness(opts: {
  markPriceMicroUsd: bigint;
  env?: Record<string, string>;
  liveOdds?: OddsSource;
  perp?: PerpExecutor;
}) {
  const db = await createTestDb();
  const store = createDrizzleStore(db);
  const clock = new FakeClock(new Date("2026-12-08T12:00:00Z"));
  const config = loadConfig({ PARAS_MODE: "paper", ...opts.env });
  const alerts: Alert[] = [];
  const price: PerpPriceSource = { getMarkPrice: async () => opts.markPriceMicroUsd };
  const catalog: MarketCatalog = { getMarket: async (symbol) => (symbol === SOL.symbol ? SOL : null) };
  const ports = createPorts(config, {
    store,
    clock,
    price,
    catalog,
    notifier: { notify: async (a) => void alerts.push(a) },
    liveOdds: opts.liveOdds,
    perp: opts.perp,
    loadReplay: fixtureReplay,
  });
  return {
    db,
    store,
    clock,
    alerts,
    config,
    ports,
    paras: createParas(ports),
    /** A second application instance over the same Store/ports (concurrency tests). */
    makeParas: () => createParas(ports),
  };
}

/** Scripted live odds: every Strategy sees the current snapshot. */
export function scriptedOdds(initial: Partial<MarketSnapshot> = {}) {
  let snapshot: MarketSnapshot = { probPpm: null, result: null, closeTime: null, ...initial };
  return {
    source: { getMarketSnapshot: async () => snapshot } satisfies OddsSource,
    set(next: Partial<MarketSnapshot>) {
      snapshot = { ...snapshot, ...next };
    },
    get current() {
      return snapshot;
    },
  };
}
