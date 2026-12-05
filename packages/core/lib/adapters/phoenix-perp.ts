import type { PhoenixClient } from "@ellipsis-labs/rise";
import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSolanaError,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  type Blockhash,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import type { Side } from "@paras/db";
import { base58Decode } from "../domain/address";
import { UpstreamError } from "../domain/errors";
import { DEFAULT_SLIPPAGE_BPS } from "../domain/risk";
import { ceilDiv, notionalMicroUsd } from "../domain/sizing";
import type { PerpExecutor, PerpFill, PerpPosition, PerpPriceSource, SubaccountState } from "../ports";
import type { Store } from "../store";
import { decimalToMicro } from "./decimal";

type Rise = typeof import("@ellipsis-labs/rise");
type Ix = Instruction;

/** The Phoenix trader PDA index every Paras Strategy uses (cross account = sub-account 0). */
const TRADER_PDA_INDEX = 0;
/** How many times to read the position after a confirmed open before falling back to the requested fill. */
const POSITION_READ_ATTEMPTS = 4;

// ---------------------------------------------------------------- chain access

/** The venue refused the transaction before it could land (e.g. the preflight simulation failed). */
export class PreflightFailure extends Error {
  constructor(cause: unknown) {
    super("Transaction rejected by preflight", { cause });
    this.name = "PreflightFailure";
  }
}

/** The narrow Solana RPC surface trade submission needs. Fakeable; the real one wraps @solana/kit. */
export interface TradeRpc {
  latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: bigint }>;
  /** Throws PreflightFailure when the node refused the transaction; any other throw may have reached the node. */
  sendTransaction(base64: string): Promise<void>;
  /** null: the cluster has not seen the signature (yet). */
  signatureStatus(signature: string): Promise<{ err: unknown; confirmed: boolean } | null>;
  blockHeight(): Promise<bigint>;
}

export function createTradeRpc(rpcUrl: string): TradeRpc {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async latestBlockhash() {
      const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
    },
    async sendTransaction(base64) {
      try {
        await rpc
          .sendTransaction(base64 as Parameters<typeof rpc.sendTransaction>[0], {
            encoding: "base64",
            preflightCommitment: "confirmed",
          })
          .send();
      } catch (err) {
        if (isSolanaError(err, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE))
          throw new PreflightFailure(err);
        throw err;
      }
    },
    async signatureStatus(signature) {
      const { value } = await rpc.getSignatureStatuses([signature as Parameters<typeof rpc.getSignatureStatuses>[0][number]]).send();
      const status = value[0];
      if (!status) return null;
      return { err: status.err, confirmed: status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized" };
    },
    blockHeight: () => rpc.getBlockHeight({ commitment: "confirmed" }).send(),
  };
}

/** The transaction is known not to have landed and never will (rejected, failed on chain, or its blockhash expired). */
class TxRejected extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "TxRejected";
  }
}

/** Whether the transaction landed could not be determined (RPC unreachable until the wait ran out). */
class TxUnresolved extends Error {
  constructor(readonly signature: string) {
    super(`Transaction ${signature} could not be confirmed or ruled out`);
    this.name = "TxUnresolved";
  }
}

/** A built instruction asked for a signature the Keeper must not give (a bug, never an upstream failure). */
export class RefusedToSign extends Error {
  constructor(address: string) {
    super(`Refusing to sign: instruction needs a signature from ${address}`);
    this.name = "RefusedToSign";
  }
}

/** Parse KEEPER_SECRET_KEY (JSON byte array or base58; 64-byte keypair or 32-byte seed) into a signer. */
export async function keeperSignerFromSecret(secret: string): Promise<TransactionSigner> {
  const trimmed = secret.trim();
  const bytes = trimmed.startsWith("[") ? Buffer.from(JSON.parse(trimmed) as number[]) : base58Decode(trimmed);
  if (bytes?.length === 64) return createKeyPairSignerFromBytes(new Uint8Array(bytes));
  if (bytes?.length === 32) return createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(bytes));
  throw new Error("Keeper secret key must be 32 or 64 bytes");
}

/**
 * Attach the Keeper signer to the instruction's signer slots. Rise returns bare
 * addresses, so the signer object has to be supplied. Refuses an instruction that
 * needs any other signature: the Keeper signs trade instructions it is the
 * position authority for, nothing else.
 */
function signedByKeeper(ix: Ix, keeper: TransactionSigner): Ix {
  const accounts = (ix.accounts ?? []).map((a) => {
    if (a.role < 2) return a; // not a signer slot
    if (a.address !== keeper.address) throw new RefusedToSign(a.address);
    return { ...a, signer: keeper };
  });
  return { ...ix, accounts } as Ix;
}

export interface SenderOptions {
  keeper: TransactionSigner;
  rpc: TradeRpc;
  /** Poll interval while waiting for confirmation. */
  pollMs?: number;
  /** Hard stop for the wait; a healthy RPC resolves much sooner, at blockhash expiry (~60-90s). */
  maxPolls?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Build a v0 transaction with the Keeper as the only signer and fee payer, send it and
 * wait until it is confirmed (returns the signature), or is known never to land
 * (TxRejected), or the wait ran out with no answer (TxUnresolved).
 */
export function createTradeSender(o: SenderOptions) {
  const pollMs = o.pollMs ?? 400;
  const maxPolls = o.maxPolls ?? 400;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  return async function sendTrade(ix: Ix): Promise<string> {
    const bh = await o.rpc.latestBlockhash();
    const tx = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(o.keeper, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: bh.blockhash as Blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
            m,
          ),
        (m) => appendTransactionMessageInstructions([signedByKeeper(ix, o.keeper)], m),
      ),
    );
    const signature = getSignatureFromTransaction(tx);

    try {
      await o.rpc.sendTransaction(getBase64EncodedWireTransaction(tx));
    } catch (err) {
      if (err instanceof PreflightFailure) throw new TxRejected("Rejected by preflight", err.cause);
      // Anything else (timeout, dropped connection) may have reached the node: fall through and watch for the signature.
    }

    for (let i = 0; i < maxPolls; i++) {
      let status: Awaited<ReturnType<TradeRpc["signatureStatus"]>> | undefined;
      try {
        status = await o.rpc.signatureStatus(signature);
      } catch {
        status = undefined; // RPC hiccup: unknown, keep waiting
      }
      if (status) {
        if (status.err) throw new TxRejected("Transaction failed on chain", status.err);
        if (status.confirmed) return signature;
      } else if (status === null) {
        try {
          if ((await o.rpc.blockHeight()) > bh.lastValidBlockHeight) {
            // Expired: one last look, since it may have landed in the final slots.
            const last = await o.rpc.signatureStatus(signature);
            if (last?.err) throw new TxRejected("Transaction failed on chain", last.err);
            if (last?.confirmed) return signature;
            if (last === null) throw new TxRejected("Blockhash expired before the transaction landed");
          }
        } catch (err) {
          if (err instanceof TxRejected) throw err;
        }
      }
      await sleep(pollMs);
    }
    throw new TxUnresolved(signature);
  };
}

// ---------------------------------------------------------------- Rise reads

interface RiseSdk {
  rise: Rise;
  client: PhoenixClient;
}

interface RiseOptions {
  /** Phoenix HTTP API base URL. */
  apiUrl: string;
  /** Solana RPC URL. */
  rpcUrl: string;
  /** Test seam: a ready Phoenix client instead of building one from the URLs. */
  client?: PhoenixClient;
}

/** The Rise SDK loaded on first use, so Paper Mode never imports it. */
function riseLoader(o: RiseOptions): () => Promise<RiseSdk> {
  let loaded: Promise<RiseSdk> | undefined;
  return () =>
    (loaded ??= (async () => {
      const rise = await import("@ellipsis-labs/rise");
      const client = o.client ?? rise.createPhoenixClient({ apiUrl: o.apiUrl, rpcUrl: o.rpcUrl, ws: false });
      await client.exchange.ready();
      return { rise, client };
    })());
}

interface SubaccountRead {
  collateralMicroUsd: bigint;
  positions: { symbol: string; basePositionLots: string; entryPriceUsd?: string }[];
}

/** One trader-state snapshot read (no auth). null when the trader has no such sub-account. */
async function readSubaccount(sdk: () => Promise<RiseSdk>, wallet: string, subaccountIndex: number): Promise<SubaccountRead | null> {
  const { client } = await sdk();
  const res = await client.api.traders().getTraderStateSnapshot(wallet, { traderPdaIndex: TRADER_PDA_INDEX });
  const sub = res.snapshot.subaccounts.find((s) => s.subaccountIndex === subaccountIndex);
  if (!sub) return null;
  return { collateralMicroUsd: BigInt(sub.collateral), positions: sub.positions };
}

const upstream = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    throw err instanceof UpstreamError ? err : new UpstreamError(err);
  }
};

/** Sub-account collateral from the Phoenix trader-state snapshot. Read-only: needs no keeper key. */
export function createRiseSubaccountState(o: RiseOptions): SubaccountState {
  const sdk = riseLoader(o);
  return {
    collateralMicroUsd: ({ wallet, subaccountIndex }) =>
      upstream(async () => (await readSubaccount(sdk, wallet, subaccountIndex))?.collateralMicroUsd ?? 0n),
  };
}

// ---------------------------------------------------------------- units

/** Base units for `lots` as an exact decimal string: 1 lot = 10^-decimals units (decimals may be negative). */
export function baseLotsToUnits(lots: bigint, baseLotsDecimals: number): string {
  if (baseLotsDecimals <= 0) return (lots * 10n ** BigInt(-baseLotsDecimals)).toString();
  const digits = lots.toString().padStart(baseLotsDecimals + 1, "0");
  const whole = digits.slice(0, digits.length - baseLotsDecimals);
  const frac = digits.slice(digits.length - baseLotsDecimals);
  return `${whole}.${frac}`;
}

/** micro-USD as a decimal USD string. */
const microToUsd = (micro: bigint) => `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, "0")}`;

/** Worst acceptable price for an IOC: mark moved `bps` against the trader (buy up, sell down). */
export function priceLimitMicroUsd(markMicroUsd: bigint, buying: boolean, slippageBps: number): bigint {
  const bps = BigInt(slippageBps);
  return buying ? ceilDiv(markMicroUsd * (10_000n + bps), 10_000n) : (markMicroUsd * (10_000n - bps)) / 10_000n;
}

// ---------------------------------------------------------------- executor

export interface PhoenixPerpOptions extends RiseOptions {
  /** KEEPER_SECRET_KEY: JSON byte array or base58. Never leaves this adapter. */
  keeperSecretKey: string;
  /** Resolves a Strategy's wallet and Sub-account (phoenix_accounts). */
  store: Pick<Store, "getStrategy" | "getPhoenixAccount">;
  /** Mark price for the IOC's price limit and the close fill estimate. */
  price: PerpPriceSource;
  /** Test seams. */
  rpc?: TradeRpc;
  sleep?: (ms: number) => Promise<void>;
  maxPolls?: number;
}

/**
 * Live Perp Executor on Phoenix (Rise SDK). Orders are IOC market orders placed by the
 * Keeper as the delegated position authority of the Strategy's Sub-account: the Keeper
 * is the only signer and the fee payer, the user's wallet never signs (#10 smoke).
 *
 * - open: refuses an undelegated Sub-account; idempotent (an existing position is
 *   returned as the fill instead of ordering again); full size or nothing.
 * - close: reduce-only IOC for exactly the position size read from the snapshot (an
 *   oversized reduce-only close would be clamped on chain and fail OrderIocMinimumNotMet).
 * - positions come from the trader-state snapshot; a missing Sub-account is an upstream
 *   error, never "no position", so a flaky read cannot look like a liquidation.
 *
 * Chain and API failures throw UpstreamError. A send whose outcome is unknown is resolved
 * by reading the position before the call returns or throws.
 */
export function createPhoenixPerpExecutor(o: PhoenixPerpOptions): PerpExecutor {
  const sdk = riseLoader(o);
  const rpc = o.rpc ?? createTradeRpc(o.rpcUrl);
  let sender: ReturnType<typeof createTradeSender> | undefined;
  let keeper: TransactionSigner | undefined;
  const send = async (ix: Ix) => {
    keeper ??= await keeperSignerFromSecret(o.keeperSecretKey);
    sender ??= createTradeSender({ keeper, rpc, sleep: o.sleep, maxPolls: o.maxPolls });
    return sender(ix);
  };
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function context(strategyId: string) {
    const strategy = await o.store.getStrategy(strategyId);
    const account = await o.store.getPhoenixAccount(strategyId);
    if (!strategy || !account) throw new Error(`Strategy ${strategyId} has no Phoenix Sub-account`);
    return { strategy, account };
  }
  type Ctx = Awaited<ReturnType<typeof context>>;

  /**
   * The Strategy's position on its market, or null when flat. `missing: "empty"` reads a
   * Sub-account absent from the snapshot as flat (an order will then fail on chain if it
   * truly does not exist); the default treats it as an upstream failure.
   */
  async function readPosition({ account }: Ctx, symbol: string, missing: "throw" | "empty" = "throw"): Promise<PerpPosition | null> {
    const sub = await upstream(() => readSubaccount(sdk, account.wallet, account.subaccountIndex));
    if (!sub) {
      if (missing === "empty") return null;
      throw new UpstreamError(new Error(`Sub-account ${account.subaccountIndex} missing from the trader snapshot`));
    }
    const row = sub.positions.find((p) => p.symbol.toUpperCase() === symbol.toUpperCase());
    const lots = row ? BigInt(row.basePositionLots) : 0n;
    if (!row || lots === 0n) return null;
    if (!row.entryPriceUsd) throw new UpstreamError(new Error("Position has no entry price in the snapshot"));
    return {
      side: lots > 0n ? "long" : "short",
      sizeBaseLots: lots > 0n ? lots : -lots,
      entryPriceMicroUsd: decimalToMicro(row.entryPriceUsd),
    };
  }

  const feeMicroUsd = (ctx: Ctx, lots: bigint, priceMicroUsd: bigint) =>
    ceilDiv(notionalMicroUsd(lots, priceMicroUsd, ctx.strategy.baseLotsDecimals) * BigInt(ctx.strategy.takerFeePpm), 1_000_000n);

  /** The order instruction: the Keeper is the position authority, the wallet only names the trader. */
  async function buildOrder(ctx: Ctx, p: { symbol: string; side: Side; reduceOnly: boolean; lots: bigint; markMicroUsd: bigint; slippageBps: number }) {
    const { rise, client } = await sdk();
    // Opening a long or closing a short buys.
    const buying = (p.side === "long") !== p.reduceOnly;
    const orderPacket = await client.ixs.orderPackets.buildMarketOrderPacket({
      symbol: p.symbol,
      side: buying ? rise.Side.Bid : rise.Side.Ask,
      baseUnits: baseLotsToUnits(p.lots, ctx.strategy.baseLotsDecimals),
      priceLimitUsd: microToUsd(priceLimitMicroUsd(p.markMicroUsd, buying, p.slippageBps)),
      ...(p.reduceOnly ? { orderFlags: rise.OrderFlags.ReduceOnly } : {}),
    });
    const keeperAddress = (keeper ??= await keeperSignerFromSecret(o.keeperSecretKey)).address;
    return (await client.ixs.buildPlaceMarketOrder({
      authority: ctx.account.wallet as never,
      positionAuthority: keeperAddress as never,
      symbol: p.symbol as never,
      orderPacket,
      traderPdaIndex: ctx.account.traderPdaIndex,
      traderSubaccountIndex: ctx.account.subaccountIndex,
    })) as Ix;
  }

  const fillFrom = (ctx: Ctx, position: PerpPosition, txSignature: string | null): PerpFill => ({
    filledBaseLots: position.sizeBaseLots,
    priceMicroUsd: position.entryPriceMicroUsd,
    feeMicroUsd: feeMicroUsd(ctx, position.sizeBaseLots, position.entryPriceMicroUsd),
    txSignature,
  });

  return {
    async openMarket({ strategyId, symbol, side, baseLots, slippageBps }) {
      const ctx = await context(strategyId);
      if (!ctx.account.delegatedAt) throw new Error(`Sub-account of Strategy ${strategyId} is not delegated to the Keeper`);

      // Idempotent: a position from an earlier attempt whose outcome was unclear is the fill.
      const existing = await readPosition(ctx, symbol, "empty");
      if (existing) return fillFrom(ctx, existing, null);

      const markMicroUsd = await upstream(() => o.price.getMarkPrice(symbol));
      const ix = await upstream(() => buildOrder(ctx, { symbol, side, reduceOnly: false, lots: baseLots, markMicroUsd, slippageBps }));

      let signature: string;
      try {
        signature = await send(ix);
      } catch (err) {
        if (err instanceof TxUnresolved) {
          // The order may have landed: the position decides.
          const landed = await readPosition(ctx, symbol, "empty");
          if (landed) return fillFrom(ctx, landed, err.signature);
        }
        throw err instanceof RefusedToSign ? err : new UpstreamError(err);
      }

      // Confirmed on chain: the IOC's minimum fill is the full size, so it filled. The snapshot only supplies the entry price.
      for (let i = 0; i < POSITION_READ_ATTEMPTS; i++) {
        const position = await readPosition(ctx, symbol, "empty").catch(() => null);
        if (position) return fillFrom(ctx, position, signature);
        await sleep(500);
      }
      return { filledBaseLots: baseLots, priceMicroUsd: markMicroUsd, feeMicroUsd: feeMicroUsd(ctx, baseLots, markMicroUsd), txSignature: signature };
    },

    async close({ strategyId, symbol, slippageBps = DEFAULT_SLIPPAGE_BPS }) {
      const ctx = await context(strategyId);
      const position = await readPosition(ctx, symbol);
      if (!position) throw new Error(`No open Perp Leg for Strategy ${strategyId}`);

      const markMicroUsd = await upstream(() => o.price.getMarkPrice(symbol));
      // Exit price is the mark at close time: the snapshot has no fill price once flat.
      const filled = (txSignature: string | null): PerpFill => ({
        filledBaseLots: position.sizeBaseLots,
        priceMicroUsd: markMicroUsd,
        feeMicroUsd: feeMicroUsd(ctx, position.sizeBaseLots, markMicroUsd),
        txSignature,
      });
      // Reduce-only, for exactly the position size (never oversized: that fails OrderIocMinimumNotMet).
      const ix = await upstream(() =>
        buildOrder(ctx, { symbol, side: position.side, reduceOnly: true, lots: position.sizeBaseLots, markMicroUsd, slippageBps }),
      );

      try {
        return filled(await send(ix));
      } catch (err) {
        // Flat on chain already (closed elsewhere, or the close landed unseen): that is the goal state.
        const maybeFlat =
          err instanceof TxUnresolved || (err instanceof TxRejected && /OrderReduceOnlyIncreaseExposure/.test(describe(err)));
        if (maybeFlat && (await readPosition(ctx, symbol)) === null)
          return filled(err instanceof TxUnresolved ? err.signature : null);
        throw err instanceof RefusedToSign ? err : new UpstreamError(err);
      }
    },

    async getPosition({ strategyId, symbol }) {
      return readPosition(await context(strategyId), symbol);
    },
  };
}

/** An error with its cause and any program logs flattened to text, to match on-chain error names. */
function describe(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    if (e instanceof Error) {
      parts.push(e.message);
      const ctx = (e as { context?: unknown }).context;
      if (ctx) parts.push(JSON.stringify(ctx, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      e = e.cause;
    } else {
      parts.push(JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(e));
      break;
    }
  }
  return parts.join(" | ");
}
