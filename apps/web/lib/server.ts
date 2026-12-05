import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { schema } from "@paras/db";
import {
  createApi,
  createAuth,
  createDrizzleStore,
  createJupiterEventCatalog,
  createJupiterLiveYesOrders,
  createJupiterOddsSource,
  createOnboarding,
  createParas,
  createPhoenixMarketCatalog,
  createPhoenixPriceSource,
  createPorts,
  createRiseOnboarding,
  loadConfig,
  replayPathSchema,
  type Api,
  type ExternalCallLogger,
} from "@paras/core";

/** Fixture replays shipped with the repo (paper demo only). */
const REPLAYS_DIR = resolve(process.cwd(), "../../fixtures/replays");

function build(): Api {
  const config = loadConfig(process.env);
  if (!config.databaseUrl) throw new Error("DATABASE_URL is required");
  if (!config.sessionSecret) throw new Error("SESSION_SECRET is required");

  const log: ExternalCallLogger = (entry) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
  const db = drizzle(new pg.Pool({ connectionString: config.databaseUrl }), { schema });
  const store = createDrizzleStore(db);
  const clock = { now: () => new Date() };
  const jupiter = { baseUrl: config.jupiterPredictionApiUrl, apiKey: config.jupiterApiKey, log };

  const ports = createPorts(config, {
    store,
    clock,
    price: createPhoenixPriceSource({ baseUrl: config.phoenixApiUrl, log }),
    catalog: createPhoenixMarketCatalog({ baseUrl: config.phoenixApiUrl, log }),
    liveOdds: createJupiterOddsSource(jupiter),
    // Server-only key: builds Live YES transactions the user signs. Without it the routes answer 503.
    liveYes: config.jupiterApiKey
      ? createJupiterLiveYesOrders({ baseUrl: config.jupiterPredictionApiUrl, apiKey: config.jupiterApiKey, log })
      : undefined,
    notifier: { notify: async (a) => console.log(JSON.stringify({ msg: "alert", ...a })) },
    // Strategy input only admits plain `name.json` replay files.
    loadReplay: (file) => replayPathSchema.parse(JSON.parse(readFileSync(resolve(REPLAYS_DIR, file), "utf8"))),
  });
  // Live onboarding needs live mode, the Keeper's public key and an RPC; otherwise the setup routes answer 503.
  const onboarding =
    config.mode === "live" && config.keeperAddress && config.solanaRpcUrl
      ? createOnboarding({
          ports,
          chain: createRiseOnboarding({ apiUrl: config.phoenixApiUrl, rpcUrl: config.solanaRpcUrl }),
          keeper: config.keeperAddress,
          referralCode: config.phoenixReferralCode,
        })
      : undefined;
  return createApi({
    paras: createParas(ports),
    onboarding,
    auth: createAuth({ store, clock, secret: config.sessionSecret, domain: config.webDomain }),
    events: createJupiterEventCatalog(jupiter),
    telegram: config.telegramBotUsername
      ? { store, clock, botUsername: config.telegramBotUsername }
      : undefined,
    log: (err) => console.error(err),
  });
}

const g = globalThis as { parasApi?: Api };

/** One API instance per server process (survives dev hot reloads). */
export function api(): Api {
  g.parasApi ??= build();
  return g.parasApi;
}
