import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { migrationsFolder, schema } from "@paras/db";
import {
  assertKeeperKeyMatches,
  createDrizzleStore,
  createJupiterOddsSource,
  createParas,
  createPhoenixMarketCatalog,
  createPhoenixPriceSource,
  createPorts,
  createTelegramBot,
  createTelegramNotifier,
  loadConfig,
  replayPathSchema,
  type ExternalCallLogger,
  type Notifier,
} from "@paras/core";
import { startKeeper } from "./keeper";

const config = loadConfig(process.env);
if (!config.databaseUrl) throw new Error("DATABASE_URL is required");
if (config.mode === "live") {
  // The Keeper signs trades with the delegated key and reads chain state: both are mandatory.
  if (!config.keeperSecretKey) throw new Error("KEEPER_SECRET_KEY is required in live mode");
  if (!config.solanaRpcUrl) throw new Error("SOLANA_RPC_URL is required in live mode");
  assertKeeperKeyMatches(config);
}

const pool = new pg.Pool({ connectionString: config.databaseUrl });
const db = drizzle(pool, { schema });
await migrate(db, { migrationsFolder });

const log: ExternalCallLogger = (entry) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
const store = createDrizzleStore(db);
const clock = { now: () => new Date() };
const replaysDir = new URL("../../../fixtures/replays/", import.meta.url);

const price = createPhoenixPriceSource({ baseUrl: config.phoenixApiUrl, log });
const catalog = createPhoenixMarketCatalog({ baseUrl: config.phoenixApiUrl, log });
const liveOdds = createJupiterOddsSource({
  baseUrl: config.jupiterPredictionApiUrl,
  apiKey: config.jupiterApiKey,
  log,
});

// The Telegram bot runs in this process; without TELEGRAM_BOT_TOKEN alerts stay on the console.
const notifier: Notifier = config.telegramBotToken
  ? createTelegramNotifier({ botToken: config.telegramBotToken, store, log })
  : { notify: async (a) => console.log(JSON.stringify({ msg: "alert", ...a })) };
const telegramBot = config.telegramBotToken
  ? createTelegramBot({ botToken: config.telegramBotToken, store, clock, log })
  : null;

const ports = createPorts(config, {
  store,
  clock,
  price,
  catalog,
  liveOdds,
  notifier,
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
telegramBot?.start();
console.log(JSON.stringify({ msg: "keeper started", mode: config.mode, port: keeper.port, telegram: telegramBot !== null }));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await telegramBot?.stop();
    await keeper.stop();
    await pool.end();
    process.exit(0);
  });
}
