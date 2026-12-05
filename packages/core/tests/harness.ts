import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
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
  type HttpResponseLike,
  type LiveYesOrders,
  type MarketCatalog,
  type MarketInfo,
  type MarketSnapshot,
  type OddsSource,
  UpstreamError,
  type PerpExecutor,
  type PerpPosition,
  type PerpPriceSource,
  type SubaccountState,
  type PhoenixOnboarding,
  type TraderStatus,
  type UnsignedTx,
  type PredictionExecutor,
} from "../index";

export const FED_EVENT = "POLY-770450";
export const FED_25BPS_CUT = "POLY-3215006";
export const SOL: MarketInfo = {
  symbol: "SOL",
  baseLotsDecimals: 2,
  takerFeePpm: 350,
  maxLeverage: 25,
  maintenanceBps: 5000,
  volume24hMicroUsd: 0n,
};

export function fixtureJson<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(`../../../fixtures/${path}`, import.meta.url), "utf8")) as T;
}

export function jsonResponse(body: unknown, status = 200): HttpResponseLike {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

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

export interface HarnessOptions {
  /** Share a database with another harness (e.g. a paper and a live app over one DB). */
  db?: Db;
  markPriceMicroUsd?: bigint;
  env?: Record<string, string>;
  liveOdds?: OddsSource;
  perp?: PerpExecutor;
  subaccounts?: SubaccountState;
  prediction?: PredictionExecutor;
  liveYes?: LiveYesOrders;
  price?: PerpPriceSource;
  catalog?: MarketCatalog;
}

const defaultCatalog: MarketCatalog = {
  getMarket: async (symbol) => (symbol === SOL.symbol ? SOL : null),
  listMarkets: async () => [SOL],
};

export async function createHarness(opts: HarnessOptions = {}) {
  const db = opts.db ?? (await createTestDb());
  const store = createDrizzleStore(db);
  const clock = new FakeClock(new Date("2026-12-08T12:00:00Z"));
  const config = loadConfig({ PARAS_MODE: "paper", ...opts.env });
  const alerts: Alert[] = [];
  const price: PerpPriceSource =
    opts.price ?? { getMarkPrice: async () => opts.markPriceMicroUsd ?? 150_000_000n };
  const catalog = opts.catalog ?? defaultCatalog;
  const ports = createPorts(config, {
    store,
    clock,
    price,
    catalog,
    notifier: { notify: async (a) => void alerts.push(a) },
    liveOdds: opts.liveOdds ?? scriptedOdds().source,
    perp: opts.perp,
    subaccounts: opts.subaccounts,
    prediction: opts.prediction,
    liveYes: opts.liveYes,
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
  let snapshot: MarketSnapshot = {
    probPpm: null,
    buyYesPriceMicroUsd: null,
    sellYesPriceMicroUsd: null,
    result: null,
    closeTime: null,
    ...initial,
  };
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

/** Catalog over an explicit set of active Markets; anything else is unknown. */
export function marketCatalog(markets: MarketInfo[]): MarketCatalog {
  return {
    getMarket: async (symbol) => markets.find((m) => m.symbol.toUpperCase() === symbol.toUpperCase()) ?? null,
    listMarkets: async () => markets,
  };
}

// --- a Solana wallet, with its own base58 so the test does not trust the code under test
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  for (; n > 0n; n /= 58n) out = B58[Number(n % 58n)] + out;
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return { address: base58(raw), key: privateKey };
}

export const signMessage = (key: KeyObject, message: string) => base58(sign(null, Buffer.from(message), key));

/**
 * In-memory Phoenix: a trader at `status` with some sub-accounts on chain. Built
 * transactions are JSON so tests read exactly what the builder was asked for.
 */
export function fakePhoenix(init: { status?: TraderStatus; subaccounts?: number[] } = {}) {
  const state = {
    status: init.status ?? ("activated" as TraderStatus),
    subaccounts: init.subaccounts ?? [],
    authorities: new Map<string, string>(),
    built: [] as Record<string, unknown>[],
    sendError: false,
  };
  const key = (wallet: string, i: number) => `${wallet}:${i}`;
  const tx = (data: Record<string, unknown>): UnsignedTx => {
    state.built.push(data);
    return {
      transaction: Buffer.from(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toString("base64"),
      recentBlockhash: "Blockhash1111",
      lastValidBlockHeight: 1234n,
    };
  };
  const chain: PhoenixOnboarding = {
    traderOnChain: async () => ({ status: state.status, subaccountIndexes: state.subaccounts }),
    buildRegisterTx: async (p) => tx({ kind: "register", ...p }),
    sendRegisterTx: async (p) => {
      if (state.sendError) throw new UpstreamError(new Error("phoenix down"));
      return { status: "activated", signature: `sig-${p.wallet}` };
    },
    buildArmTxs: async (p) => [tx({ kind: "arm", ...p })],
    buildSweepTx: async (p) => tx({ kind: "sweep", ...p }),
    buildRevokeTx: async (p) => tx({ kind: "revoke", ...p }),
    positionAuthority: async (wallet, i) => state.authorities.get(key(wallet, i)) ?? null,
  };
  return { chain, state, setAuthority: (wallet: string, i: number, to: string) => state.authorities.set(key(wallet, i), to) };
}

/** A Live Perp executor over in-memory state: one position per Strategy, every call recorded. */
export function fakeLivePerp(opts: { txSignature?: string | null } = {}) {
  const positions = new Map<string, PerpPosition>();
  const calls: { call: "open" | "close"; strategyId: string; slippageBps?: number }[] = [];
  const sig = opts.txSignature === undefined ? "5fakeSignature" : opts.txSignature;
  const executor: PerpExecutor = {
    async openMarket(p) {
      calls.push({ call: "open", strategyId: p.strategyId });
      positions.set(p.strategyId, { side: p.side, sizeBaseLots: p.baseLots, entryPriceMicroUsd: 150_000_000n });
      return { filledBaseLots: p.baseLots, priceMicroUsd: 150_000_000n, feeMicroUsd: 1_000n, txSignature: sig };
    },
    async close(p) {
      calls.push({ call: "close", strategyId: p.strategyId, slippageBps: p.slippageBps });
      const position = positions.get(p.strategyId);
      if (!position) throw new Error("No open Perp Leg");
      positions.delete(p.strategyId);
      return { filledBaseLots: position.sizeBaseLots, priceMicroUsd: 150_000_000n, feeMicroUsd: 1_000n, txSignature: sig };
    },
    getPosition: async (p) => positions.get(p.strategyId) ?? null,
  };
  return { executor, calls, positions };
}

/** Sub-account collateral by `wallet:index`; anything unset is empty. */
export function fakeSubaccounts() {
  const collateral = new Map<string, bigint>();
  const key = (wallet: string, i: number) => `${wallet}:${i}`;
  const state: SubaccountState = {
    collateralMicroUsd: async ({ wallet, subaccountIndex }) => collateral.get(key(wallet, subaccountIndex)) ?? 0n,
  };
  return { state, set: (wallet: string, i: number, micro: bigint) => collateral.set(key(wallet, i), micro) };
}
