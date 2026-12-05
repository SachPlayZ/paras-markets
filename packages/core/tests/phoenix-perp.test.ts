import { generateKeyPairSync } from "node:crypto";
import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { OrderFlags, Side as RiseSide } from "@ellipsis-labs/rise";
import { describe, expect, it } from "vitest";
import {
  addressFromSecretKey,
  baseLotsToUnits,
  createPhoenixPerpExecutor,
  createRiseSubaccountState,
  PreflightFailure,
  priceLimitMicroUsd,
  RefusedToSign,
  UpstreamError,
  type PerpExecutor,
  type TradeRpc,
} from "../index";
import { wallet } from "./harness";

const PROGRAM = "11111111111111111111111111111111";
const BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const MARK = 150_000_000n;

/** A Solana secret key (JSON byte array, seed + public key) for a fresh ed25519 key. */
function keeperSecret() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return JSON.stringify([...seed, ...pub]);
}

interface Position {
  symbol?: string;
  basePositionLots: string;
  entryPriceUsd?: string;
}

/** Everything the adapter touches, faked: Rise client, Store, price, and Solana RPC. */
function setup(
  over: {
    delegated?: boolean;
    positions?: Position[];
    subaccountExists?: boolean;
    snapshotError?: boolean;
    rpc?: Partial<TradeRpc>;
    extraSigner?: string;
    maxPolls?: number;
  } = {},
) {
  const secret = keeperSecret();
  const keeper = addressFromSecretKey(secret);
  const owner = wallet().address;
  const state = { positions: over.positions ?? ([] as Position[]), sent: [] as string[], orders: [] as Record<string, unknown>[], packets: [] as Record<string, unknown>[] };
  let snapshotReads = 0;

  const client = {
    exchange: { ready: async () => {} },
    ixs: {
      orderPackets: {
        buildMarketOrderPacket: async (params: Record<string, unknown>) => {
          state.packets.push(params);
          return { packet: params };
        },
      },
      buildPlaceMarketOrder: async (params: Record<string, unknown>) => {
        state.orders.push(params);
        return {
          programAddress: PROGRAM,
          accounts: [
            { address: keeper, role: 3 },
            { address: owner, role: 1 },
            ...(over.extraSigner ? [{ address: over.extraSigner, role: 2 }] : []),
          ],
          data: new Uint8Array([7]),
        };
      },
    },
    api: {
      traders: () => ({
        getTraderStateSnapshot: async () => {
          snapshotReads++;
          if (over.snapshotError) throw new Error("phoenix 503");
          return {
            snapshot: {
              subaccounts:
                over.subaccountExists === false
                  ? []
                  : [{ subaccountIndex: 2, collateral: "4900000", positions: state.positions.map((p) => ({ symbol: "SOL", ...p })) }],
            },
          };
        },
      }),
    },
  };

  const rpc: TradeRpc = {
    latestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 900n }),
    sendTransaction: async (b64) => void state.sent.push(b64),
    signatureStatus: async () => ({ err: null, confirmed: true }),
    blockHeight: async () => 800n,
    ...over.rpc,
  };

  const strategy = { id: "s1", symbol: "SOL", baseLotsDecimals: 2, takerFeePpm: 350 };
  const account = {
    strategyId: "s1",
    wallet: owner,
    traderPdaIndex: 0,
    subaccountIndex: 2,
    delegatedAt: over.delegated === false ? null : new Date("2026-12-08T11:00:00Z"),
  };
  const perp: PerpExecutor = createPhoenixPerpExecutor({
    apiUrl: "https://phoenix.test",
    rpcUrl: "http://rpc.test",
    keeperSecretKey: secret,
    client: client as never,
    store: { getStrategy: async () => strategy as never, getPhoenixAccount: async () => account as never },
    price: { getMarkPrice: async () => MARK },
    rpc,
    sleep: async () => {},
    maxPolls: over.maxPolls ?? 5,
  });
  return { perp, keeper, owner, state, client, reads: () => snapshotReads };
}

/** Decode the transaction the adapter sent. */
function inspect(b64: string) {
  const tx = getTransactionDecoder().decode(Buffer.from(b64, "base64"));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (message.version === 1) throw new Error("expected a legacy or v0 message");
  return {
    version: message.version,
    feePayer: message.staticAccounts[0],
    requiredSigners: message.header.numSignerAccounts,
    signed: Object.entries(tx.signatures).filter(([, s]) => s !== null).map(([a]) => a),
    instructions: message.instructions.length,
  };
}

const open = (t: ReturnType<typeof setup>, over: Partial<Parameters<PerpExecutor["openMarket"]>[0]> = {}) =>
  t.perp.openMarket({ strategyId: "s1", symbol: "SOL", side: "long", baseLots: 10n, slippageBps: 100, ...over });

describe("Phoenix Perp Executor: opening", () => {
  it("places one delegated IOC buy, signed and paid only by the Keeper, then reports the position as the fill", async () => {
    const t = setup();
    // The snapshot shows the position only once the order landed.
    const reads: Position[][] = [[], [{ basePositionLots: "10", entryPriceUsd: "150.2" }]];
    t.state.positions = reads[0]!;
    const getter = t.client.api.traders().getTraderStateSnapshot;
    t.client.api.traders = () => ({
      getTraderStateSnapshot: async () => {
        t.state.positions = t.state.sent.length ? reads[1]! : reads[0]!;
        return getter();
      },
    });

    const fill = await open(t);

    expect(t.state.sent).toHaveLength(1);
    expect(inspect(t.state.sent[0]!)).toEqual({
      version: 0,
      feePayer: t.keeper,
      requiredSigners: 1,
      signed: [t.keeper],
      instructions: 1,
    });
    expect(t.state.orders).toEqual([
      expect.objectContaining({ authority: t.owner, positionAuthority: t.keeper, symbol: "SOL", traderPdaIndex: 0, traderSubaccountIndex: 2 }),
    ]);
    expect(t.state.packets).toEqual([
      { symbol: "SOL", side: RiseSide.Bid, baseUnits: "0.10", priceLimitUsd: "151.500000" },
    ]);
    // 10 lots (0.10 SOL) at $150.20: notional $15.02, 350 ppm taker fee rounded up.
    expect(fill).toMatchObject({ filledBaseLots: 10n, priceMicroUsd: 150_200_000n, feeMicroUsd: 5_257n });
    expect(fill.txSignature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/);
  });

  it("sells to open a short, with the price limit below the mark", async () => {
    const t = setup();
    await open(t, { side: "short" });
    expect(t.state.packets[0]).toMatchObject({ side: RiseSide.Ask, priceLimitUsd: "148.500000" });
    expect(t.state.packets[0]).not.toHaveProperty("orderFlags");
  });

  it("falls back to the requested fill when the snapshot has not caught up with a confirmed order", async () => {
    const t = setup();
    const fill = await open(t);
    expect(fill).toMatchObject({ filledBaseLots: 10n, priceMicroUsd: MARK });
    expect(fill.txSignature).not.toBeNull();
  });

  it("is idempotent: an existing position is the fill and no second order is sent", async () => {
    const t = setup({ positions: [{ basePositionLots: "10", entryPriceUsd: "150.1" }] });
    const fill = await open(t);
    expect(fill).toMatchObject({ filledBaseLots: 10n, priceMicroUsd: 150_100_000n, txSignature: null });
    expect(t.state.sent).toEqual([]);
    expect(t.state.orders).toEqual([]);
  });

  it("refuses to order while the Sub-account is not delegated to the Keeper", async () => {
    const t = setup({ delegated: false });
    await expect(open(t)).rejects.toThrow(/not delegated/);
    expect(t.state.sent).toEqual([]);
  });

  it("a preflight rejection means nothing was placed: UpstreamError", async () => {
    const t = setup({
      rpc: { sendTransaction: async () => Promise.reject(new PreflightFailure(new Error("OrderReduceOnlyViolation"))) },
    });
    await expect(open(t)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("a failure on chain means nothing was placed: UpstreamError", async () => {
    const t = setup({ rpc: { signatureStatus: async () => ({ err: { InstructionError: [0, "Custom"] }, confirmed: false }) } });
    await expect(open(t)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("an expired blockhash that never landed means nothing was placed: UpstreamError", async () => {
    const t = setup({ rpc: { signatureStatus: async () => null, blockHeight: async () => 901n } });
    await expect(open(t)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("a send that throws after reaching the node is resolved by watching the signature", async () => {
    let polls = 0;
    const t = setup({
      rpc: {
        sendTransaction: async () => Promise.reject(new Error("socket hang up")),
        signatureStatus: async () => (++polls < 3 ? null : { err: null, confirmed: true }),
      },
    });
    const fill = await open(t);
    expect(fill.filledBaseLots).toBe(10n);
    expect(polls).toBe(3);
  });

  it("an unconfirmable send is resolved by the position: landed means a fill, otherwise UpstreamError", async () => {
    const dead: Partial<TradeRpc> = { signatureStatus: async () => Promise.reject(new Error("rpc down")) };

    const landed = setup({ rpc: dead, positions: [] });
    const getter = landed.client.api.traders().getTraderStateSnapshot;
    landed.client.api.traders = () => ({
      getTraderStateSnapshot: async () => {
        landed.state.positions = landed.state.sent.length ? [{ basePositionLots: "10", entryPriceUsd: "150" }] : [];
        return getter();
      },
    });
    expect(await open(landed)).toMatchObject({ filledBaseLots: 10n });

    const notLanded = setup({ rpc: dead });
    await expect(open(notLanded)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("never signs for anyone but the Keeper", async () => {
    const t = setup({ extraSigner: wallet().address });
    await expect(open(t)).rejects.toBeInstanceOf(RefusedToSign);
    expect(t.state.sent).toEqual([]);
  });

  it("an unreachable snapshot is an UpstreamError", async () => {
    await expect(open(setup({ snapshotError: true }))).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("Phoenix Perp Executor: closing", () => {
  it("sells a long with a reduce-only IOC for exactly the position size", async () => {
    const t = setup({ positions: [{ basePositionLots: "7", entryPriceUsd: "150" }] });
    const fill = await t.perp.close({ strategyId: "s1", symbol: "SOL", slippageBps: 100 });

    expect(t.state.packets).toEqual([
      { symbol: "SOL", side: RiseSide.Ask, baseUnits: "0.07", priceLimitUsd: "148.500000", orderFlags: OrderFlags.ReduceOnly },
    ]);
    expect(t.state.packets[0]).not.toHaveProperty("minBaseUnitsToFill");
    expect(inspect(t.state.sent[0]!)).toMatchObject({ feePayer: t.keeper, signed: [t.keeper] });
    expect(fill).toMatchObject({ filledBaseLots: 7n, priceMicroUsd: MARK });
    expect(fill.txSignature).not.toBeNull();
  });

  it("buys to close a short (negative lots in the snapshot)", async () => {
    const t = setup({ positions: [{ basePositionLots: "-7", entryPriceUsd: "150" }] });
    await t.perp.close({ strategyId: "s1", symbol: "SOL", slippageBps: 100 });
    expect(t.state.packets[0]).toMatchObject({ side: RiseSide.Bid, baseUnits: "0.07", priceLimitUsd: "151.500000", orderFlags: OrderFlags.ReduceOnly });
  });

  it("sends nothing when there is no position", async () => {
    const t = setup();
    await expect(t.perp.close({ strategyId: "s1", symbol: "SOL" })).rejects.toThrow(/No open Perp Leg/);
    expect(t.state.sent).toEqual([]);
  });

  it("treats a reduce-only rejection on a now-flat position as already closed", async () => {
    const t = setup({
      positions: [{ basePositionLots: "7", entryPriceUsd: "150" }],
      rpc: {
        sendTransaction: async () =>
          Promise.reject(new PreflightFailure(Object.assign(new Error("custom program error"), { context: { logs: ["Program log: OrderReduceOnlyIncreaseExposure"] } }))),
      },
    });
    const getter = t.client.api.traders().getTraderStateSnapshot;
    let reads = 0;
    t.client.api.traders = () => ({
      getTraderStateSnapshot: async () => {
        // Position visible to the pre-read, gone by the time the rejection is checked.
        t.state.positions = reads++ === 0 ? [{ basePositionLots: "7", entryPriceUsd: "150" }] : [];
        return getter();
      },
    });
    expect(await t.perp.close({ strategyId: "s1", symbol: "SOL" })).toMatchObject({ filledBaseLots: 7n, txSignature: null });
  });

  it("a reduce-only rejection while the position still exists is an UpstreamError", async () => {
    const t = setup({
      positions: [{ basePositionLots: "7", entryPriceUsd: "150" }],
      rpc: { sendTransaction: async () => Promise.reject(new PreflightFailure(new Error("OrderIocMinimumNotMet"))) },
    });
    await expect(t.perp.close({ strategyId: "s1", symbol: "SOL" })).rejects.toBeInstanceOf(UpstreamError);
  });

  it("resolves an unconfirmable close by reading the position: flat means closed", async () => {
    const t = setup({
      positions: [{ basePositionLots: "7", entryPriceUsd: "150" }],
      rpc: { signatureStatus: async () => Promise.reject(new Error("rpc down")) },
    });
    const getter = t.client.api.traders().getTraderStateSnapshot;
    t.client.api.traders = () => ({
      getTraderStateSnapshot: async () => {
        t.state.positions = t.state.sent.length ? [] : [{ basePositionLots: "7", entryPriceUsd: "150" }];
        return getter();
      },
    });
    expect(await t.perp.close({ strategyId: "s1", symbol: "SOL" })).toMatchObject({ filledBaseLots: 7n });
  });
});

describe("Phoenix Perp Executor: reading the position", () => {
  it("is null for a flat Sub-account and parses long and short sizes", async () => {
    expect(await setup().perp.getPosition({ strategyId: "s1", symbol: "SOL" })).toBeNull();
    expect(await setup({ positions: [{ basePositionLots: "0", entryPriceUsd: "150" }] }).perp.getPosition({ strategyId: "s1", symbol: "SOL" })).toBeNull();
    expect(await setup({ positions: [{ basePositionLots: "12", entryPriceUsd: "150.25" }] }).perp.getPosition({ strategyId: "s1", symbol: "SOL" })).toEqual({
      side: "long",
      sizeBaseLots: 12n,
      entryPriceMicroUsd: 150_250_000n,
    });
    expect(await setup({ positions: [{ basePositionLots: "-3", entryPriceUsd: "149" }] }).perp.getPosition({ strategyId: "s1", symbol: "SOL" })).toMatchObject({
      side: "short",
      sizeBaseLots: 3n,
    });
  });

  it("a Sub-account missing from the snapshot, or an API failure, is an UpstreamError, never 'no position'", async () => {
    await expect(setup({ subaccountExists: false }).perp.getPosition({ strategyId: "s1", symbol: "SOL" })).rejects.toBeInstanceOf(UpstreamError);
    await expect(setup({ snapshotError: true }).perp.getPosition({ strategyId: "s1", symbol: "SOL" })).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("Sub-account state", () => {
  const state = (over: { subaccountExists?: boolean; snapshotError?: boolean }) => {
    const t = setup(over);
    return createRiseSubaccountState({ apiUrl: "https://phoenix.test", rpcUrl: "http://rpc.test", client: t.client as never });
  };

  it("reads collateral in micro-USD, and 0 for a Sub-account that does not exist", async () => {
    const w = wallet().address;
    expect(await state({}).collateralMicroUsd({ wallet: w, subaccountIndex: 2 })).toBe(4_900_000n);
    expect(await state({ subaccountExists: false }).collateralMicroUsd({ wallet: w, subaccountIndex: 2 })).toBe(0n);
  });

  it("surfaces an API failure as UpstreamError", async () => {
    await expect(state({ snapshotError: true }).collateralMicroUsd({ wallet: wallet().address, subaccountIndex: 2 })).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("order units", () => {
  it("renders lots as exact base units for any lot decimals", () => {
    expect(baseLotsToUnits(10n, 2)).toBe("0.10");
    expect(baseLotsToUnits(1n, 2)).toBe("0.01");
    expect(baseLotsToUnits(150n, 2)).toBe("1.50");
    expect(baseLotsToUnits(123_456n, 3)).toBe("123.456");
    expect(baseLotsToUnits(5n, 0)).toBe("5");
    expect(baseLotsToUnits(3n, -2)).toBe("300");
  });

  it("moves the price limit against the trader: buys round up, sells round down", () => {
    expect(priceLimitMicroUsd(MARK, true, 100)).toBe(151_500_000n);
    expect(priceLimitMicroUsd(MARK, false, 100)).toBe(148_500_000n);
    expect(priceLimitMicroUsd(1_000_001n, true, 1)).toBe(1_000_102n);
    expect(priceLimitMicroUsd(1_000_001n, false, 1)).toBe(999_900n);
  });
});
