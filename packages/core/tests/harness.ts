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
  type PerpPriceSource,
} from "../index";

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
  price?: PerpPriceSource;
  catalog?: MarketCatalog;
}) {
  const db = await createTestDb();
  const store = createDrizzleStore(db);
  const clock = new FakeClock(new Date("2026-12-08T12:00:00Z"));
  const config = loadConfig({ PARAS_MODE: "paper", ...opts.env });
  const alerts: Alert[] = [];
  const price: PerpPriceSource = opts.price ?? { getMarkPrice: async () => opts.markPriceMicroUsd };
  const catalog: MarketCatalog = opts.catalog ?? { getMarket: async (symbol) => (symbol === SOL.symbol ? SOL : null) };
  const ports = createPorts(config, {
    store,
    clock,
    price,
    catalog,
    notifier: { notify: async (a) => void alerts.push(a) },
    loadReplay: fixtureReplay,
  });
  return { db, store, clock, alerts, config, ports, paras: createParas(ports) };
}

/** Catalog over an explicit set of active Markets; anything else is unknown. */
export function marketCatalog(markets: MarketInfo[]): MarketCatalog {
  return { getMarket: async (symbol) => markets.find((m) => m.symbol === symbol) ?? null };
}
