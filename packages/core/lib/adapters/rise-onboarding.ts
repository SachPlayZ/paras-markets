import type { Authority, PhoenixClient } from "@ellipsis-labs/rise";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import type { PhoenixOnboarding, UnsignedTx } from "../ports";

/** Largest serialized Solana transaction. */
const MAX_TX_BYTES = 1232;
/** Rise returns kit instructions with bare addresses, as the localnet smoke (#10) showed. */
type Ix = Instruction;

type Rpc = ReturnType<typeof createSolanaRpc>;
type Rise = typeof import("@ellipsis-labs/rise");

export interface RiseOnboardingOptions {
  /** Phoenix HTTP API base URL. */
  apiUrl: string;
  /** Solana RPC URL: blockhashes and trader account reads. */
  rpcUrl: string;
  /** Test seams: a ready Phoenix client / RPC instead of building them from the URLs. */
  client?: PhoenixClient;
  rpc?: Rpc;
}

/**
 * Phoenix onboarding on the Rise SDK (`@ellipsis-labs/rise`, verified in the #10
 * localnet smoke). The SDK is loaded on first use so Paper Mode never imports it.
 * Every transaction is unsigned v0 with the user as fee payer.
 */
export function createRiseOnboarding(opts: RiseOnboardingOptions): PhoenixOnboarding {
  const rpc = opts.rpc ?? createSolanaRpc(opts.rpcUrl);
  let loaded: Promise<{ rise: Rise; client: PhoenixClient }> | undefined;
  const sdk = () =>
    (loaded ??= (async () => {
      const rise = await import("@ellipsis-labs/rise");
      const client = opts.client ?? rise.createPhoenixClient({ apiUrl: opts.apiUrl, rpcUrl: opts.rpcUrl, ws: false });
      await client.exchange.ready();
      return { rise, client };
    })());

  async function latestBlockhash() {
    const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    return value;
  }

  /** Compile instructions into one unsigned v0 transaction paid by `feePayer`. */
  async function compile(feePayer: string, ixs: Ix[], bh: Awaited<ReturnType<typeof latestBlockhash>>) {
    const message = appendTransactionMessageInstructions(
      ixs,
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: bh.blockhash as Blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
        setTransactionMessageFeePayer(address(feePayer), createTransactionMessage({ version: 0 })),
      ),
    );
    return getBase64EncodedWireTransaction(compileTransaction(message));
  }

  /** Pack instruction groups into as few transactions as fit; groups are never split. */
  async function pack(feePayer: string, groups: Ix[][]): Promise<UnsignedTx[]> {
    const bh = await latestBlockhash();
    const fits = (b64: string) => Buffer.from(b64, "base64").length <= MAX_TX_BYTES;
    const batches: Ix[][] = [];
    for (const g of groups) {
      const last = batches.at(-1);
      if (last && fits(await compile(feePayer, [...last, ...g], bh))) last.push(...g);
      else batches.push([...g]);
    }
    return Promise.all(
      batches.map(async (ixs) => {
        const transaction = await compile(feePayer, ixs, bh);
        if (!fits(transaction)) throw new Error("Transaction does not fit in 1232 bytes");
        return { transaction, recentBlockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight };
      }),
    );
  }

  async function exchangeAccounts() {
    const { rise, client } = await sdk();
    return rise.referralActivationExchangeAccountsFromSnapshot((await client.api.exchange().getSnapshot()).exchange);
  }

  async function traderAccount(wallet: string, traderSubaccountIndex: number) {
    const { rise } = await sdk();
    return rise.getReferralActivationTraderState({
      traderAuthority: wallet,
      exchangeAccounts: await exchangeAccounts(),
      traderSubaccountIndex,
      rpc,
    });
  }

  return {
    async traderOnChain(wallet) {
      const cross = await traderAccount(wallet, 0);
      if (cross.status === "missing") return { status: "missing", subaccountIndexes: [] };
      const { client } = await sdk();
      const { snapshot } = await client.api.traders().getTraderStateSnapshot(wallet, { traderPdaIndex: 0 });
      return {
        status: cross.status,
        subaccountIndexes: snapshot.subaccounts.map((s) => s.subaccountIndex).filter((i) => i > 0),
      };
    },

    /**
     * Phoenix referral activation is delegated onboarding: the trader signs one tx
     * (register trader if missing + onboard) and Phoenix co-signs and submits it.
     */
    async buildRegisterTx({ wallet, referralCode, includeRegister }) {
      const { client } = await sdk();
      const bh = await latestBlockhash();
      const built = await client.api.invite().buildActivateReferralTxRequest({
        referralCode,
        traderAuthority: wallet,
        recentBlockhash: bh.blockhash,
        lastValidBlockHeight: bh.lastValidBlockHeight,
        includeRegisterTrader: includeRegister,
        // The user signs in the browser; hand the unsigned transaction back untouched.
        signTransaction: (tx) => tx,
      });
      return {
        transaction: built.unsignedTransactionBase64,
        recentBlockhash: bh.blockhash,
        lastValidBlockHeight: bh.lastValidBlockHeight,
      };
    },

    async sendRegisterTx({ wallet, referralCode, recentBlockhash, signedTransaction }) {
      const { client } = await sdk();
      const res = await client.api.invite().activateReferralTx({
        referral_code: referralCode,
        trader_authority: wallet,
        trader_pda_index: 0,
        trader_subaccount_index: 0,
        recent_blockhash: recentBlockhash,
        transaction: signedTransaction,
      });
      return { status: res.status, signature: res.signature ?? null };
    },

    /**
     * Register the Sub-account, deposit USDC to cross, TransferCollateral to the
     * Sub-account, then DelegateTrader to the Keeper. Deposit uses `buildDepositIxs`
     * (Ember USDC → PhUSD), not `buildDepositFunds`, which needs PhUSD already.
     * Isolated deposit is unverified (VERIFIED.md), so funds go via cross.
     */
    async buildArmTxs({ wallet, subaccountIndex, registerSubaccount, marginMicroUsd, keeper }) {
      const { rise, client } = await sdk();
      const ixs = client.ixs;
      const authority = address(wallet) as Authority;
      const groups: Ix[][] = [];
      if (registerSubaccount)
        groups.push([
          (await ixs.buildRegisterTrader({
            authority,
            marginType: rise.MarginType.Isolated,
            traderSubaccountIndex: subaccountIndex,
          })) as Ix,
        ]);
      groups.push(
        (await ixs.buildDepositIxs({ authority, amount: marginMicroUsd, traderPdaIndex: 0, traderSubaccountIndex: 0 }))
          .instructions as Ix[],
      );
      groups.push([
        (await ixs.buildTransferCollateral({
          authority,
          traderPdaIndex: 0,
          srcSubaccountIndex: 0,
          dstSubaccountIndex: subaccountIndex,
          amount: marginMicroUsd,
        })) as Ix,
        (await ixs.buildDelegateTrader({
          traderWallet: authority,
          traderPdaIndex: 0,
          traderSubaccountIndex: subaccountIndex,
          newPositionAuthority: address(keeper),
        })) as Ix,
      ]);
      return pack(wallet, groups);
    },

    /** Revoke is DelegateTrader to the user's own wallet (works on the mainnet program, #10 smoke). */
    async buildRevokeTx({ wallet, subaccountIndex }) {
      const { client } = await sdk();
      const authority = address(wallet) as Authority;
      const ix = (await client.ixs.buildDelegateTrader({
        traderWallet: authority,
        traderPdaIndex: 0,
        traderSubaccountIndex: subaccountIndex,
        newPositionAuthority: authority,
      })) as Ix;
      return (await pack(wallet, [[ix]]))[0]!;
    },

    async positionAuthority(wallet, subaccountIndex) {
      const t = await traderAccount(wallet, subaccountIndex);
      return t.trader ? t.trader.positionAuthority : null;
    },
  };
}
