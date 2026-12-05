import { fileURLToPath } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./lib/schema";

export * from "./lib/schema";
export { schema };

/** Any Drizzle Postgres database over this schema (node-postgres in prod, PGlite in tests). */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export type Strategy = typeof schema.strategies.$inferSelect;
export type NewStrategy = typeof schema.strategies.$inferInsert;
export type Mode = (typeof schema.MODES)[number];
export type TriggerType = (typeof schema.TRIGGER_TYPES)[number];
export type Side = (typeof schema.SIDES)[number];
export type StrategyStatus = (typeof schema.STRATEGY_STATUSES)[number];
export type OddsSourceKind = (typeof schema.ODDS_SOURCES)[number];
export type PredictionOrder = typeof schema.predictionOrders.$inferSelect;
export type PhoenixAccount = typeof schema.phoenixAccounts.$inferSelect;
export type CloseReason = (typeof schema.CLOSE_REASONS)[number];

// Non-literal so bundlers (Next/webpack) don't try to bundle the folder as an asset.
const MIGRATIONS_DIR = "./migrations";
export const migrationsFolder = fileURLToPath(new URL(MIGRATIONS_DIR, import.meta.url));
