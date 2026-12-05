import { getCompiledTransactionMessageDecoder, getTransactionDecoder, type Rpc } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { createRiseOnboarding, UpstreamError, type UnsignedTx } from "../index";
import { wallet } from "./harness";

const PROGRAM = "11111111111111111111111111111111";
const BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";

/** A kit instruction whose first data byte says which Rise builder made it. */
const ix = (marker: number, signer: string, padding = 0) => ({
  programAddress: PROGRAM,
  accounts: [{ address: signer, role: 3 }],
  data: new Uint8Array([marker, ...new Array(padding).fill(0)]),
});

function fakeRise(opts: { depositPadding?: number } = {}) {
  const calls: { name: string; params: Record<string, unknown> }[] = [];
  const record = (name: string, marker: number, padding = 0) => async (params: { authority?: string; traderWallet?: string }) => {
    calls.push({ name, params: params as Record<string, unknown> });
    return ix(marker, (params.authority ?? params.traderWallet)!, padding);
  };
  const client = {
    exchange: { ready: async () => {} },
    ixs: {
      buildRegisterTrader: record("register", 1),
      buildDepositIxs: async (params: { authority: string }) => {
        calls.push({ name: "deposit", params: params as Record<string, unknown> });
        return { instructions: [ix(2, params.authority, opts.depositPadding ?? 0)] };
      },
      buildTransferCollateral: record("transfer", 3),
      buildDelegateTrader: record("delegate", 4),
      buildTransferCollateralChildToParent: record("sweep", 5),
    },
  };
  const rpc = {
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: BLOCKHASH, lastValidBlockHeight: 900n } }) }),
  };
  const chain = createRiseOnboarding({
    apiUrl: "https://phoenix.test",
    rpcUrl: "http://rpc.test",
    client: client as never,
    rpc: rpc as unknown as Rpc<never>,
  });
  return { chain, calls };
}

/** Decodes an unsigned tx into its version, fee payer, signature slots and instruction markers. */
function inspect(tx: UnsignedTx) {
  const decoded = getTransactionDecoder().decode(Buffer.from(tx.transaction, "base64"));
  const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  if (message.version === 1) throw new Error("expected a legacy or v0 message");
  return {
    version: message.version,
    feePayer: message.staticAccounts[0],
    signed: Object.values(decoded.signatures).some((s) => s !== null),
    markers: message.instructions.map((i) => i.data?.[0]),
  };
}

describe("Rise onboarding adapter", () => {
  const user = wallet().address;
  const keeper = wallet().address;

  it("packs register, deposit, transfer and delegate into one unsigned v0 tx paid by the user", async () => {
    const { chain, calls } = fakeRise();
    const txs = await chain.buildArmTxs({ wallet: user, subaccountIndex: 2, registerSubaccount: true, marginMicroUsd: 5_000_000n, keeper });

    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ recentBlockhash: BLOCKHASH, lastValidBlockHeight: 900n });
    expect(inspect(txs[0]!)).toEqual({ version: 0, feePayer: user, signed: false, markers: [1, 2, 3, 4] });

    const by = Object.fromEntries(calls.map((c) => [c.name, c.params]));
    expect(by.register).toMatchObject({ authority: user, traderSubaccountIndex: 2 });
    expect(by.deposit).toMatchObject({ authority: user, amount: 5_000_000n, traderPdaIndex: 0, traderSubaccountIndex: 0 });
    expect(by.transfer).toMatchObject({ srcSubaccountIndex: 0, dstSubaccountIndex: 2, amount: 5_000_000n });
    expect(by.delegate).toMatchObject({ traderWallet: user, traderSubaccountIndex: 2, newPositionAuthority: keeper });
  });

  it("skips the sub-account register when it already exists on chain", async () => {
    const { chain, calls } = fakeRise();
    const txs = await chain.buildArmTxs({ wallet: user, subaccountIndex: 1, registerSubaccount: false, marginMicroUsd: 1_000_000n, keeper });
    expect(txs.map(inspect).map((t) => t.markers)).toEqual([[2, 3, 4]]);
    expect(calls.map((c) => c.name)).not.toContain("register");
  });

  it("splits into two transactions, in order, when one does not fit", async () => {
    const { chain } = fakeRise({ depositPadding: 1050 });
    const txs = await chain.buildArmTxs({ wallet: user, subaccountIndex: 1, registerSubaccount: true, marginMicroUsd: 5_000_000n, keeper });
    expect(txs.map(inspect).map((t) => t.markers)).toEqual([[1, 2], [3, 4]]);
    for (const tx of txs) expect(Buffer.from(tx.transaction, "base64").length).toBeLessThanOrEqual(1232);
  });

  it("revokes by delegating the sub-account to the wallet itself", async () => {
    const { chain, calls } = fakeRise();
    const tx = await chain.buildRevokeTx({ wallet: user, subaccountIndex: 3 });
    expect(inspect(tx)).toEqual({ version: 0, feePayer: user, signed: false, markers: [4] });
    expect(calls[0]?.params).toMatchObject({ traderWallet: user, traderSubaccountIndex: 3, newPositionAuthority: user });
  });

  it("builds the Withdraw to main sweep as a user-signed tx paid by the user", async () => {
    const { chain, calls } = fakeRise();
    const tx = await chain.buildSweepTx({ wallet: user, subaccountIndex: 2 });
    expect(inspect(tx)).toEqual({ version: 0, feePayer: user, signed: false, markers: [5] });
    expect(calls[0]).toMatchObject({ name: "sweep", params: { authority: user, traderPdaIndex: 0, childSubaccountIndex: 2 } });
    expect(calls[0]!.params).not.toHaveProperty("positionAuthority");
  });

  it("surfaces an RPC failure as UpstreamError", async () => {
    const chain = createRiseOnboarding({
      apiUrl: "https://phoenix.test",
      rpcUrl: "http://rpc.test",
      client: { exchange: { ready: async () => {} }, ixs: { buildDelegateTrader: async () => ix(4, user) } } as never,
      rpc: { getLatestBlockhash: () => ({ send: async () => Promise.reject(new Error("rpc 429")) }) } as never,
    });
    await expect(chain.buildRevokeTx({ wallet: user, subaccountIndex: 1 })).rejects.toBeInstanceOf(UpstreamError);
  });
});
