import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { migrationsFolder, schema } from "@paras/db";
import { createDrizzleStore, createParas, createPorts, loadConfig, replayPathSchema } from "@paras/core";
import { startKeeper } from "./keeper";

const config = loadConfig(process.env);
if (!config.databaseUrl) throw new Error("DATABASE_URL is required");

const pool = new pg.Pool({ connectionString: config.databaseUrl });
const db = drizzle(pool, { schema });
await migrate(db, { migrationsFolder });

const store = createDrizzleStore(db);
const clock = { now: () => new Date() };
const replaysDir = new URL("../../../fixtures/replays/", import.meta.url);
const notImplemented = (what: string) => () => Promise.reject(new Error(`${what} not implemented`));

const ports = createPorts(config, {
  store,
  clock,
  // Phoenix price + catalog and Jupiter odds land in #3; Telegram in #9.
  price: { getMarkPrice: notImplemented("Phoenix mark price") },
  catalog: { getMarket: notImplemented("Phoenix market catalog") },
  notifier: { notify: async (a) => console.log(JSON.stringify({ msg: "alert", ...a })) },
  loadReplay: (file) => replayPathSchema.parse(JSON.parse(readFileSync(new URL(file, replaysDir), "utf8"))),
});
const paras = createParas(ports);

const keeper = await startKeeper({
  mode: config.mode,
  enabled: config.keeperEnabled,
  pollIntervalMs: config.pollIntervalMs,
  port: config.port,
  tick: paras.keeperTick,
});
console.log(JSON.stringify({ msg: "keeper started", mode: config.mode, port: keeper.port }));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await keeper.stop();
    await pool.end();
    process.exit(0);
  });
}
