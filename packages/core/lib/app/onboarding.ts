import { TERMINAL_STATUSES, type PhoenixAccount, type Strategy } from "@paras/db";
import { DomainError } from "../domain/errors";
import { allocateSubaccountIndex, MAX_SUBACCOUNT_INDEX } from "../domain/subaccount";
import type { PhoenixOnboarding, Ports, RegisterSubmit, TraderStatus, UnsignedTx } from "../ports";

export interface OnboardingDeps {
  ports: Pick<Ports, "mode" | "risk" | "store" | "clock" | "subaccounts">;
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

  /** The wallet's own Strategy; anyone else's is "not found". */
  async function ownStrategy(wallet: string, strategyId: string): Promise<Strategy> {
    const s = await store.getStrategy(strategyId);
    if (!s || s.wallet !== wallet) throw new DomainError("STRATEGY_NOT_FOUND", "Strategy not found", { strategyId });
    return s;
  }

  async function ownAccount(wallet: string, strategyId: string): Promise<PhoenixAccount> {
    await ownStrategy(wallet, strategyId);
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
    // A failed insert means a concurrent arm took the index (or this Strategy's row appeared), so the
    // next pass sees it. Each retry consumes a free index, so this ends in a row or SUBACCOUNTS_EXHAUSTED.
    for (;;) {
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
  }

  /**
   * The wallet's own ended Strategy with its Sub-account: only then may it be swept
   * (a live Strategy's collateral backs its Perp Leg), and only when it holds collateral.
   */
  async function endedAccount(wallet: string, strategyId: string) {
    const account = await ownAccount(wallet, strategyId);
    const s = (await store.getStrategy(strategyId))!;
    if (!(TERMINAL_STATUSES as readonly string[]).includes(s.status))
      throw new DomainError("STRATEGY_STILL_ACTIVE", `Strategy is ${s.status}: its Sub-account backs the Strategy until it ends`, {
        status: s.status,
      });
    if (!deps.ports.subaccounts)
      throw new DomainError("LIVE_NOT_CONFIGURED", "Sub-account reads are not configured on this server");
    const collateralMicroUsd = await deps.ports.subaccounts.collateralMicroUsd({ wallet, subaccountIndex: account.subaccountIndex });
    return { account, strategy: s, collateralMicroUsd };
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
      const s = await ownStrategy(wallet, strategyId);
      if (s.mode !== "live" || s.status !== "ARMED")
        throw new DomainError("STRATEGY_NOT_ARMED", `Strategy is ${s.status}, not an armed Live Strategy`, { status: s.status, mode: s.mode });
      await enforceCaps(s);

      const trader = await chain.traderOnChain(wallet);
      if (trader.status !== "activated")
        throw new DomainError("TRADER_NOT_ACTIVATED", "Register and activate your Phoenix account first", { status: trader.status });

      const account = await reserve(s, trader.subaccountIndexes);
      // Already delegated to the Keeper on chain: signing again would re-deposit margin into it.
      if (trader.subaccountIndexes.includes(account.subaccountIndex)) {
        const authority = await chain.positionAuthority(wallet, account.subaccountIndex);
        if (authority === keeper)
          throw new DomainError("ALREADY_ARMED_ON_CHAIN", "This Strategy Sub-account is already delegated to the Keeper", {
            strategyId,
            subaccountIndex: account.subaccountIndex,
          });
      }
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

    /**
     * Unsigned "Withdraw to main" for an ended Strategy: TransferCollateralChildToParent,
     * Sub-account → the wallet's cross account. The user signs and pays; the Keeper cannot sweep.
     */
    async withdrawTx(wallet: string, strategyId: string): Promise<{ account: PhoenixAccount; collateralMicroUsd: bigint; tx: UnsignedTx }> {
      requireLive();
      const { account, collateralMicroUsd } = await endedAccount(wallet, strategyId);
      if (collateralMicroUsd <= 0n)
        throw new DomainError("NOTHING_TO_WITHDRAW", "The Strategy Sub-account holds no collateral", { strategyId });
      return { account, collateralMicroUsd, tx: await chain.buildSweepTx({ wallet, subaccountIndex: account.subaccountIndex }) };
    },

    /**
     * After the user signed the sweep: read the chain, and once the Sub-account is empty
     * clear the flag. `signature` is only recorded for the Solscan link; the chain read decides.
     */
    async syncWithdraw(
      wallet: string,
      strategyId: string,
      signature?: string,
    ): Promise<{ account: PhoenixAccount; withdrawn: boolean; collateralMicroUsd: bigint }> {
      requireLive();
      const { account, collateralMicroUsd } = await endedAccount(wallet, strategyId);
      if (collateralMicroUsd > 0n) return { account, withdrawn: false, collateralMicroUsd };
      const at = clock.now();
      await store.markSwept(strategyId, at, { subaccountIndex: account.subaccountIndex, txSignature: signature ?? null });
      return { account: (await store.getPhoenixAccount(strategyId))!, withdrawn: true, collateralMicroUsd };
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
