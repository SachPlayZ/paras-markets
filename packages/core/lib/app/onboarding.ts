import type { PhoenixAccount, Strategy } from "@paras/db";
import { DomainError } from "../domain/errors";
import { allocateSubaccountIndex, MAX_SUBACCOUNT_INDEX } from "../domain/subaccount";
import type { PhoenixOnboarding, Ports, RegisterSubmit, TraderStatus, UnsignedTx } from "../ports";

export interface OnboardingDeps {
  ports: Pick<Ports, "mode" | "risk" | "store" | "clock">;
  chain: PhoenixOnboarding;
  /** Public key of the global Keeper that receives Delegation (ADR-0001). */
  keeper: string;
  /** Server-only Phoenix referral code; without it the register flow answers 503. */
  referralCode?: string;
}

export interface RegisterTxResult {
  status: TraderStatus;
  /** Null when the trader is already activated: nothing to sign. */
  tx: UnsignedTx | null;
}

export interface ArmTxResult {
  account: PhoenixAccount;
  /** Sign and send in order. */
  txs: UnsignedTx[];
}

const ALLOCATION_ATTEMPTS = 3;

/**
 * Live onboarding: register + activate a Phoenix trader once per wallet, then
 * per Live Strategy allocate its Sub-account and build the arm transactions
 * (ADR-0002). Builds unsigned transactions only; the user's wallet signs.
 */
export function createOnboarding(deps: OnboardingDeps) {
  const { chain, keeper, ports } = deps;
  const { store, clock } = ports;

  function requireLive() {
    if (ports.mode !== "live")
      throw new DomainError("NOT_LIVE_MODE", "Live onboarding is only available in live mode", { mode: ports.mode });
  }

  function requireReferral(): string {
    if (!deps.referralCode)
      throw new DomainError("REFERRAL_NOT_CONFIGURED", "Phoenix referral activation is not configured on this server");
    return deps.referralCode;
  }

  /** The Strategy must be the wallet's own, Live and still ARMED. */
  async function ownLiveStrategy(wallet: string, strategyId: string): Promise<Strategy> {
    const s = await store.getStrategy(strategyId);
    if (!s || s.wallet !== wallet) throw new DomainError("STRATEGY_NOT_FOUND", "Strategy not found", { strategyId });
    return s;
  }

  async function ownAccount(wallet: string, strategyId: string): Promise<PhoenixAccount> {
    await ownLiveStrategy(wallet, strategyId);
    const account = await store.getPhoenixAccount(strategyId);
    if (!account) throw new DomainError("PHOENIX_ACCOUNT_NOT_FOUND", "No Strategy Sub-account yet", { strategyId });
    return account;
  }

  /** Live caps (BRIEF §5.9), checked before any transaction is built. */
  async function enforceCaps(s: Strategy) {
    const { maxMarginMicroUsd, maxOpenStrategiesPerWallet } = ports.risk;
    if (maxMarginMicroUsd !== null && s.marginMicroUsd > maxMarginMicroUsd)
      throw new DomainError("MARGIN_ABOVE_MAX", "Margin exceeds the live mode cap", {
        marginMicroUsd: s.marginMicroUsd.toString(),
        maxMarginMicroUsd: maxMarginMicroUsd.toString(),
      });
    if (maxOpenStrategiesPerWallet !== null) {
      // This Strategy already holds a slot, so over the cap means strictly more than max.
      const openStrategies = await store.countOpenStrategies(s.wallet, s.mode);
      if (openStrategies > maxOpenStrategiesPerWallet)
        throw new DomainError("TOO_MANY_OPEN_STRATEGIES", `Wallet has ${openStrategies} open Strategies (max ${maxOpenStrategiesPerWallet})`, {
          openStrategies,
          maxOpenStrategies: maxOpenStrategiesPerWallet,
        });
    }
  }

  /** Reserve the lowest free sub-account index for a Strategy, reusing an earlier reservation. */
  async function reserve(s: Strategy, onChain: readonly number[]): Promise<PhoenixAccount> {
    for (let attempt = 0; attempt < ALLOCATION_ATTEMPTS; attempt++) {
      const existing = await store.getPhoenixAccount(s.id);
      if (existing) return existing;
      const index = allocateSubaccountIndex([...(await store.listSubaccountIndexes(s.wallet)), ...onChain]);
      if (index === null)
        throw new DomainError("SUBACCOUNTS_EXHAUSTED", "No free Phoenix sub-account index", { max: MAX_SUBACCOUNT_INDEX });
      const row = await store.insertPhoenixAccount(
        { strategyId: s.id, wallet: s.wallet, symbol: s.symbol, subaccountIndex: index },
        clock.now(),
      );
      if (row) return row;
    }
    throw new Error(`Could not reserve a sub-account for ${s.id}`);
  }

  return {
    /** Unsigned register + referral-activation tx for the wallet's cross account (once per wallet). */
    async registerTx(wallet: string): Promise<RegisterTxResult> {
      requireLive();
      const referralCode = requireReferral();
      const { status } = await chain.traderOnChain(wallet);
      if (status === "activated") return { status, tx: null };
      const tx = await chain.buildRegisterTx({ wallet, referralCode, includeRegister: status === "missing" });
      return { status, tx };
    },

    /** Submit the user-signed register/activation tx. */
    async sendRegister(wallet: string, signed: { recentBlockhash: string; signedTransaction: string }): Promise<RegisterSubmit> {
      requireLive();
      const referralCode = requireReferral();
      return chain.sendRegisterTx({ wallet, referralCode, ...signed });
    },

    /**
     * Allocate the Strategy's Sub-account and build its arm transactions. Repeating
     * the call for the same Strategy keeps the index and rebuilds fresh transactions.
     */
    async armTx(wallet: string, strategyId: string): Promise<ArmTxResult> {
      requireLive();
      const s = await ownLiveStrategy(wallet, strategyId);
      if (s.mode !== "live" || s.status !== "ARMED")
        throw new DomainError("STRATEGY_NOT_ARMED", `Strategy is ${s.status}, not an armed Live Strategy`, { status: s.status, mode: s.mode });
      await enforceCaps(s);

      const trader = await chain.traderOnChain(wallet);
      if (trader.status !== "activated")
        throw new DomainError("TRADER_NOT_ACTIVATED", "Register and activate your Phoenix account first", { status: trader.status });

      const account = await reserve(s, trader.subaccountIndexes);
      const txs = await chain.buildArmTxs({
        wallet,
        subaccountIndex: account.subaccountIndex,
        registerSubaccount: !trader.subaccountIndexes.includes(account.subaccountIndex),
        marginMicroUsd: s.marginMicroUsd,
        keeper,
      });
      return { account, txs };
    },

    /** Unsigned tx re-delegating the Strategy Sub-account to the wallet itself. */
    async revokeTx(wallet: string, strategyId: string): Promise<{ account: PhoenixAccount; tx: UnsignedTx }> {
      requireLive();
      const account = await ownAccount(wallet, strategyId);
      return { account, tx: await chain.buildRevokeTx({ wallet, subaccountIndex: account.subaccountIndex }) };
    },

    /** Read the chain after the user signed: record who holds position authority and since when. */
    async syncDelegation(wallet: string, strategyId: string): Promise<PhoenixAccount> {
      requireLive();
      const account = await ownAccount(wallet, strategyId);
      const authority = await chain.positionAuthority(wallet, account.subaccountIndex);
      if (authority === null) return account;
      const delegatedAt =
        authority === keeper ? (account.delegatedTo === keeper && account.delegatedAt ? account.delegatedAt : clock.now()) : null;
      await store.setDelegation(strategyId, authority, delegatedAt);
      return { ...account, delegatedTo: authority, delegatedAt };
    },
  };
}

export type Onboarding = ReturnType<typeof createOnboarding>;
