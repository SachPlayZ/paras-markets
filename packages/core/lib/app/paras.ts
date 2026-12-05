import type { CloseReason, OddsSourceKind, Side, Strategy, TriggerType } from "@paras/db";
import type { MarketInfo, MarketResult, MarketSnapshot, PerpFill, PerpPosition, Ports } from "../ports";
import { DomainError, UpstreamError } from "../domain/errors";
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, maxAllowedLeverage } from "../domain/risk";
import { minimumMarginForOneLot, sizeBaseLots } from "../domain/sizing";
import { isResolvedTrigger, nextConfirmations, triggerHolds } from "../domain/trigger";
import { YES_SETTLEMENT_PRICE_MICRO_USD, yesPositionValueMicroUsd, yesSettlementMicroUsd } from "../domain/yes";
import { liquidationCheck, positionPnlMicroUsd, type LiquidationCheck } from "../domain/liquidation";
import { suggestRelatedSymbols } from "../domain/related-symbols";
import { assertMinOrder, createLiveYes } from "./live-yes";

export interface ArmStrategyInput {
  wallet: string;
  thesis?: string;
  eventId: string;
  marketId: string;
  triggerType: TriggerType;
  thresholdPpm: number;
  symbol: string;
  side: Side;
  marginMicroUsd: bigint;
  leverage: number;
  /** Defaults to DEFAULT_SLIPPAGE_BPS. */
  slippageBps?: number;
  autoClose?: boolean;
  /** Optional YES Leg size in micro-USD; bought at arm time. */
  yesMicroUsd?: bigint;
  oddsSource: OddsSourceKind;
  replayFile?: string;
  /** Defaults to the Market's closeTime observed at arm. */
  expiresAt?: Date;
}

export interface TickResult {
  armedCount: number;
  fired: string[];
  /** Per-Strategy failures this tick (the rest of the tick still ran). */
  errors: { strategyId: string; error: string }[];
  /** Live Strategies whose Trigger held but whose Sub-account is not delegated to the Keeper yet: no order was sent. */
  skipped?: string[];
}

/** A zero fill is a failed attempt; three failed attempts fail the Strategy. */
export const MAX_EXECUTION_ATTEMPTS = 3;
/** Retry backoff, measured on the injected Clock (no real sleeps). */
export const RETRY_BACKOFF_MS = 5_000;

type AttemptOutcome = "OPEN" | "RETRY" | "FAILED";

/** The core application layer: commands + keeper tick over injected ports. */
export function createParas(ports: Ports) {
  const { store, clock, mode } = ports;

  async function armStrategy(input: ArmStrategyInput): Promise<Strategy> {
    if (!ports.allowedOddsSources.includes(input.oddsSource))
      throw new DomainError(
        "ODDS_SOURCE_NOT_ALLOWED",
        `Odds source ${input.oddsSource} is not allowed in ${mode} mode`,
        { mode, oddsSource: input.oddsSource, allowedOddsSources: [...ports.allowedOddsSources] },
      );

    const market = await ports.catalog.getMarket(input.symbol);
    if (!market) throw new DomainError("UNKNOWN_SYMBOL", `Unknown or inactive symbol ${input.symbol}`, { symbol: input.symbol });

    const maxLeverage = maxAllowedLeverage(market.maxLeverage);
    if (!Number.isInteger(input.leverage) || input.leverage < 1 || input.leverage > maxLeverage)
      throw new DomainError(
        "LEVERAGE_OUT_OF_RANGE",
        `Leverage must be an integer between 1 and ${maxLeverage}`,
        { leverage: input.leverage, maxLeverage },
      );

    const slippageBps = input.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS)
      throw new DomainError(
        "SLIPPAGE_OUT_OF_RANGE",
        `Slippage must be an integer between 0 and ${MAX_SLIPPAGE_BPS} bps`,
        { slippageBps, maxSlippageBps: MAX_SLIPPAGE_BPS },
      );

    if (input.yesMicroUsd !== undefined && input.yesMicroUsd <= 0n)
      throw new DomainError("INVALID_YES_AMOUNT", "YES Leg amount must be positive", {
        yesMicroUsd: input.yesMicroUsd.toString(),
      });
    // Jupiter rejects live orders under $5; refuse early rather than at order time.
    if (mode === "live" && input.yesMicroUsd !== undefined) assertMinOrder(input.yesMicroUsd);

    const price = await ports.price.getMarkPrice(input.symbol);
    if (price <= 0n)
      throw new DomainError("INVALID_MARKET_PRICE", `No usable mark price for ${input.symbol}`, {
        symbol: input.symbol,
        priceMicroUsd: price.toString(),
      });

    const baseLots = sizeBaseLots({
      marginMicroUsd: input.marginMicroUsd,
      leverage: input.leverage,
      priceMicroUsd: price,
      baseLotsDecimals: market.baseLotsDecimals,
    });
    if (baseLots < 1n) {
      const minimumMarginMicroUsd = minimumMarginForOneLot({
        leverage: input.leverage,
        priceMicroUsd: price,
        baseLotsDecimals: market.baseLotsDecimals,
      });
      throw new DomainError(
        "ORDER_BELOW_MIN_LOT",
        `Margin is too small for 1 lot on ${input.symbol}; minimum is ${minimumMarginMicroUsd} micro-USD`,
        {
          symbol: input.symbol,
          baseLots: baseLots.toString(),
          minimumMarginMicroUsd: minimumMarginMicroUsd.toString(),
          priceMicroUsd: price.toString(),
          leverage: input.leverage,
          baseLotsDecimals: market.baseLotsDecimals,
        },
      );
    }

    const maxMarginMicroUsd = ports.risk.maxMarginMicroUsd;
    if (maxMarginMicroUsd !== null && input.marginMicroUsd > maxMarginMicroUsd)
      throw new DomainError("MARGIN_ABOVE_MAX", `Margin exceeds the ${mode} mode cap`, {
        marginMicroUsd: input.marginMicroUsd.toString(),
        maxMarginMicroUsd: maxMarginMicroUsd.toString(),
      });

    const maxOpen = ports.risk.maxOpenStrategiesPerWallet;
    if (maxOpen !== null) {
      const openStrategies = await store.countOpenStrategies(input.wallet, mode);
      if (openStrategies >= maxOpen)
        throw new DomainError(
          "TOO_MANY_OPEN_STRATEGIES",
          `Wallet already has ${openStrategies} open Strategies in ${mode} mode (max ${maxOpen})`,
          { openStrategies, maxOpenStrategies: maxOpen },
        );
    }

    const at = clock.now();
    // The Market's closeTime is the Strategy's expiry (BRIEF §5.8).
    const snapshot = await ports
      .oddsFor({ oddsSource: input.oddsSource, replayFile: input.replayFile ?? null, armedAt: at })
      .getMarketSnapshot(input.marketId);
    const expiresAt = snapshot.closeTime ?? input.expiresAt;
    if (!expiresAt) throw new Error(`Market ${input.marketId} has no close time and no expiresAt was given`);

    const armed = await store.insertArmedStrategy(
      {
        ...input,
        expiresAt,
        thesis: input.thesis ?? null,
        yesMicroUsd: input.yesMicroUsd ?? null,
        replayFile: input.replayFile ?? null,
        // Auto-close is forced off for RESOLVED_* Triggers: the result already fired them.
        autoClose: isResolvedTrigger(input.triggerType) ? false : (input.autoClose ?? true),
        slippageBps,
        mode,
        baseLots,
        baseLotsDecimals: market.baseLotsDecimals,
        takerFeePpm: market.takerFeePpm,
      },
      at,
    );

    // Paper buys the YES Leg at arm time; a failure is logged and never blocks arming (Q26).
    // Live YES is user-signed afterwards through the order route (live-yes.ts).
    if (mode === "paper") await buyYesLeg(armed, snapshot);
    return armed;
  }

  /** Buy the optional YES Leg; failures become activity, never a rejected arm. */
  async function buyYesLeg(s: Strategy, market: MarketSnapshot): Promise<void> {
    if (s.yesMicroUsd === null) return;
    const at = clock.now();
    try {
      if (market.buyYesPriceMicroUsd === null)
        throw new Error(`NO_YES_BUY_PRICE: Market ${s.marketId} has no usable YES buy price`);
      const fill = await ports.prediction.buyYes({
        strategyId: s.id,
        marketId: s.marketId,
        usdMicroUsd: s.yesMicroUsd,
        buyYesPriceMicroUsd: market.buyYesPriceMicroUsd,
        sellYesPriceMicroUsd: market.sellYesPriceMicroUsd,
      });
      await store.recordYesFill({
        strategyId: s.id,
        wallet: s.wallet,
        mode: s.mode,
        shares: fill.shares,
        avgPriceMicroUsd: fill.avgPriceMicroUsd,
        jupiterOrderId: fill.jupiterOrderId,
        txSignature: fill.txSignature,
        payload: {
          usdMicroUsd: s.yesMicroUsd.toString(),
          shares: fill.shares.toString(),
          avgPriceMicroUsd: fill.avgPriceMicroUsd.toString(),
          markPriceMicroUsd: fill.markPriceMicroUsd.toString(),
          markValueMicroUsd: yesPositionValueMicroUsd(fill.shares, fill.markPriceMicroUsd).toString(),
          jupiterOrderId: fill.jupiterOrderId,
          txSignature: fill.txSignature,
        },
        at,
      });
    } catch (err) {
      await store.recordActivity({
        strategyId: s.id,
        wallet: s.wallet,
        mode: s.mode,
        type: "YES_LEG_FAILED",
        payload: { error: errorMessage(err), usdMicroUsd: s.yesMicroUsd.toString() },
        at,
      });
    }
  }

  /** Cancel an ARMED Strategy. Scoped to the owning wallet. */
  async function cancelStrategy(id: string, wallet: string): Promise<Strategy> {
    await ownStrategy(id, wallet);
    const cancelled = await store.transition(id, "ARMED", "CANCELLED", clock.now());
    if (!cancelled) throw new DomainError("STRATEGY_NOT_ARMED", `Strategy ${id} is not ARMED`, { id });
    return cancelled;
  }

  /** Close an OPEN Perp Leg on user command. Scoped to the owning wallet. */
  async function closePerp(id: string, wallet: string): Promise<Strategy> {
    const s = await ownStrategy(id, wallet);
    if (s.status !== "OPEN" || !(await closePosition(s, "CLOSED", "USER", clock.now())))
      throw new DomainError("STRATEGY_NOT_OPEN", `Strategy ${id} is not OPEN`, { id });
    return (await store.getStrategy(id))!;
  }

  /** A Strategy owned by this wallet in this Mode; anything else reads as not found. */
  async function ownStrategy(id: string, wallet: string): Promise<Strategy> {
    const s = await store.getStrategy(id);
    if (!s || s.wallet !== wallet || s.mode !== mode)
      throw new DomainError("STRATEGY_NOT_FOUND", `Strategy ${id} not found`, { id });
    return s;
  }

  /** The wallet's Strategies in this Mode, newest first. */
  const listStrategies = (wallet: string) => store.listStrategies(wallet, mode);

  /** The wallet's activity in this Mode, newest first, optionally for one Strategy. */
  const listActivity = (wallet: string, strategyId?: string) => store.listWalletActivity(wallet, mode, strategyId);

  /**
   * Claim OPEN → CLOSED/LIQUIDATED and flatten the Perp Leg. The transition is
   * the claim, so a concurrent tick or a user close racing Auto-close never
   * double-closes. The executor contract guarantees a throw means nothing was
   * placed: reopen the Strategy so a later tick or the user can retry.
   */
  async function closePosition(
    s: Strategy,
    to: "CLOSED" | "LIQUIDATED",
    closeReason: CloseReason | null,
    at: Date,
    extra: Record<string, unknown> = {},
  ): Promise<boolean> {
    const claimed = await store.transition(s.id, "OPEN", to, at, { closeReason, ...extra }, { closeReason });
    if (!claimed) return false;

    // Only the order calls may revert the claim: once close() returned, the position is flat.
    let position: PerpPosition | null;
    let fill: PerpFill | null = null;
    try {
      position = await ports.perp.getPosition({ strategyId: s.id, symbol: s.symbol });
      if (position) fill = await ports.perp.close({ strategyId: s.id, symbol: s.symbol, slippageBps: s.slippageBps });
    } catch (err) {
      await store.transition(s.id, to, "OPEN", clock.now(), { reason: "CLOSE_FAILED", error: errorMessage(err) }, {
        closeReason: null,
      });
      throw err;
    }

    if (!position || !fill) {
      await store.recordActivity({
        strategyId: s.id,
        wallet: s.wallet,
        mode: s.mode,
        type: "CLOSE_SKIPPED",
        payload: { closeReason, reason: "NO_OPEN_POSITION" },
        at,
      });
      return true;
    }

    {
      const exec = await store.getExecution(s.id);
      const openFeeMicroUsd = exec?.feeMicroUsd ?? 0n;
      const realisedPnlMicroUsd =
        positionPnlMicroUsd({
          side: position.side,
          sizeBaseLots: fill.filledBaseLots,
          entryPriceMicroUsd: position.entryPriceMicroUsd,
          priceMicroUsd: fill.priceMicroUsd,
          baseLotsDecimals: s.baseLotsDecimals,
        }) -
        openFeeMicroUsd -
        fill.feeMicroUsd;

      await store.recordActivity({
        strategyId: s.id,
        wallet: s.wallet,
        mode: s.mode,
        type: "CLOSE_FILLED",
        payload: {
          closeReason,
          filledBaseLots: fill.filledBaseLots.toString(),
          exitPriceMicroUsd: fill.priceMicroUsd.toString(),
          feeMicroUsd: fill.feeMicroUsd.toString(),
          openFeeMicroUsd: openFeeMicroUsd.toString(),
          realisedPnlMicroUsd: realisedPnlMicroUsd.toString(),
          txSignature: fill.txSignature,
        },
        at: clock.now(),
      });
      return true;
    }
  }

  /** OPEN → CLOSED with close_reason RESOLVED; alerts only if this caller won the claim. */
  async function autoCloseResolved(s: Strategy, result: MarketResult, at: Date) {
    if (await closePosition(s, "CLOSED", "RESOLVED", at, { result }))
      await ports.notifier.notify({
        type: "AUTO_CLOSED",
        wallet: s.wallet,
        mode: s.mode,
        strategyId: s.id,
        payload: { closeReason: "RESOLVED", result },
      });
  }

  /** OPEN → LIQUIDATED when equity ≤ maintenance; alerts only if this caller won the claim. */
  async function liquidate(s: Strategy, markPriceMicroUsd: bigint, check: LiquidationCheck, at: Date) {
    const payload = {
      markPriceMicroUsd: markPriceMicroUsd.toString(),
      unrealisedPnlMicroUsd: check.unrealisedPnlMicroUsd.toString(),
      equityMicroUsd: check.equityMicroUsd.toString(),
      maintenanceMicroUsd: check.maintenanceMicroUsd.toString(),
    };
    if (await closePosition(s, "LIQUIDATED", null, at, payload))
      await ports.notifier.notify({ type: "LIQUIDATED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
  }

  /**
   * Refresh one OPEN Perp Leg: liquidate when equity ≤ maintenance, otherwise
   * Auto-close when its watched Market resolved (if auto_close is on).
   */
  async function refreshOpen(s: Strategy, now: Date, snapshot?: MarketSnapshot): Promise<void> {
    const position = await ports.perp.getPosition({ strategyId: s.id, symbol: s.symbol });
    if (!position) {
      // BRIEF §5.8: OPEN → LIQUIDATED is detected from the position read. An OPEN
      // Strategy whose position is gone was liquidated by the venue.
      const payload = { reason: "POSITION_GONE" };
      if (await store.transition(s.id, "OPEN", "LIQUIDATED", now, payload))
        await ports.notifier.notify({ type: "LIQUIDATED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
      return;
    }
    {
      const market = await ports.catalog.getMarket(s.symbol);
      if (!market) throw new Error(`Unknown or inactive symbol ${s.symbol}`);
      const markPriceMicroUsd = await ports.price.getMarkPrice(s.symbol);
      const exec = await store.getExecution(s.id);
      const check = liquidationCheck({
        side: position.side,
        sizeBaseLots: position.sizeBaseLots,
        entryPriceMicroUsd: position.entryPriceMicroUsd,
        markPriceMicroUsd,
        baseLotsDecimals: s.baseLotsDecimals,
        marginMicroUsd: s.marginMicroUsd,
        feesMicroUsd: exec?.feeMicroUsd ?? 0n,
        maintenanceBps: market.maintenanceBps,
        maxLeverage: market.maxLeverage,
      });
      if (check.breached) {
        await liquidate(s, markPriceMicroUsd, check, now);
        return;
      }
    }

    if (!s.autoClose) return;
    // Reuse this tick's read (one Event request per loop); OPEN Legs opened this tick fall back to a read.
    const market = snapshot ?? (await ports.oddsFor(s).getMarketSnapshot(s.marketId));
    if (market.result !== null) await autoCloseResolved(s, market.result, now);
  }

  /** An UpstreamError hides its cause: keep the first line of it so retries and failures explain themselves. */
  function errorMessage(err: unknown): string {
    if (err instanceof UpstreamError && err.cause instanceof Error)
      return `${err.message}: ${err.cause.message.split("\n")[0]!.slice(0, 200)}`;
    return err instanceof Error ? err.message : String(err);
  }

  /** EXECUTING → FAILED; alerts only if this caller made the transition. */
  async function failStrategy(s: Strategy, error: string | null, attempts: number, at: Date) {
    const payload = { error, attempts };
    if (await store.transition(s.id, "EXECUTING", "FAILED", at, payload))
      await ports.notifier.notify({ type: "FAILED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
  }

  /** ARMED → EXPIRED; alerts only if this caller made the transition. */
  async function expireStrategy(s: Strategy, at: Date, payload: Record<string, unknown>) {
    if (await store.transition(s.id, "ARMED", "EXPIRED", at, payload))
      await ports.notifier.notify({ type: "EXPIRED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
  }

  /** Record a failed attempt; retry on the next eligible tick or FAIL after 3. */
  async function recordAttemptFailure(s: Strategy, attempt: number, error: string): Promise<AttemptOutcome> {
    const at = clock.now();
    await store.recordExecutionFailure(s.id, error, at);
    if (attempt >= MAX_EXECUTION_ATTEMPTS) {
      await failStrategy(s, error, attempt, at);
      return "FAILED";
    }
    await store.recordActivity({
      strategyId: s.id,
      wallet: s.wallet,
      mode: s.mode,
      type: "EXECUTION_RETRY",
      payload: { attempt, error, retryAt: new Date(at.getTime() + RETRY_BACKOFF_MS).toISOString() },
      at,
    });
    return "RETRY";
  }

  /** One fill attempt on an EXECUTING Strategy. Partial fill ≥ 1 lot opens at the filled size. */
  async function runAttempt(s: Strategy, attempt: number): Promise<AttemptOutcome> {
    let fill: PerpFill;
    try {
      fill = await ports.perp.openMarket({
        strategyId: s.id,
        symbol: s.symbol,
        side: s.side,
        baseLots: s.baseLots,
        slippageBps: s.slippageBps,
      });
      if (fill.filledBaseLots < 1n) throw new Error("ZERO_FILL: executor filled 0 lots");
    } catch (err) {
      return recordAttemptFailure(s, attempt, errorMessage(err));
    }

    const at = clock.now();
    await store.recordFill(s.id, fill, at);
    const partial = fill.filledBaseLots < s.baseLots;
    const payload = {
      filledBaseLots: fill.filledBaseLots.toString(),
      priceMicroUsd: fill.priceMicroUsd.toString(),
      feeMicroUsd: fill.feeMicroUsd.toString(),
      txSignature: fill.txSignature,
      ...(partial ? { note: "PARTIAL_FILL", requestedBaseLots: s.baseLots.toString() } : {}),
    };
    if (await store.transition(s.id, "EXECUTING", "OPEN", at, payload))
      await ports.notifier.notify({ type: "PERP_OPENED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
    return "OPEN";
  }

  /** Claim an ARMED Strategy and open its Perp Leg. No-op if another tick claimed it first. */
  async function openPerpLeg(s: Strategy, market: MarketSnapshot): Promise<boolean> {
    const at = clock.now();
    const claimed = await store.transition(s.id, "ARMED", "EXECUTING", at, { probPpm: market.probPpm, result: market.result });
    if (!claimed) return false;
    await store.startExecution(s.id, s.mode);
    await runAttempt(s, 1);
    return true;
  }

  /**
   * Retry EXECUTING Strategies whose backoff has elapsed. The attempts CAS on
   * the executions row is the claim: concurrent ticks cannot both retry.
   */
  async function retryExecutions(): Promise<void> {
    const now = clock.now();
    for (const s of await store.listExecuting(mode)) {
      const exec = await store.getExecution(s.id);
      if (!exec) continue;
      // Attempt still in flight (possibly in another tick), or filled but not yet
      // transitioned (e.g. crash): never trade twice.
      if (exec.executedAt === null || exec.filledBaseLots !== null) continue;
      if (exec.attempts >= MAX_EXECUTION_ATTEMPTS) {
        // Crash recovery: the final failure was recorded but FAILED was not.
        await failStrategy(s, exec.lastError, exec.attempts, now);
        continue;
      }
      if (now.getTime() < exec.executedAt.getTime() + RETRY_BACKOFF_MS) continue;
      const claimed = await store.claimExecutionRetry(s.id, exec.attempts);
      if (!claimed) continue;
      await runAttempt(s, claimed.attempts);
    }
  }

  /**
   * Read every watched Market once per loop: one Jupiter Event request per Event
   * when the live source supports it, otherwise one Market read per Strategy.
   * Odds snapshots are written for every Market watched with live odds.
   */
  async function readWatchedSnapshots(watched: Strategy[]): Promise<{
    snapshots: Map<string, MarketSnapshot>;
    errors: TickResult["errors"];
  }> {
    const snapshots = new Map<string, MarketSnapshot>();
    const oddsRows = new Map<string, number>();
    const errors: TickResult["errors"] = [];
    const record = (s: Strategy, snapshot: MarketSnapshot) => {
      snapshots.set(s.id, snapshot);
      // odds_snapshots is real Market history (it feeds charts): never write Replay odds into it.
      if (s.oddsSource === "live" && snapshot.probPpm !== null && !oddsRows.has(s.marketId))
        oddsRows.set(s.marketId, snapshot.probPpm);
    };

    const getEvent = ports.liveOdds.getEvent;
    if (getEvent) {
      const liveByEvent = new Map<string, Strategy[]>();
      for (const s of watched) {
        if (s.oddsSource !== "live") continue;
        const group = liveByEvent.get(s.eventId) ?? [];
        group.push(s);
        liveByEvent.set(s.eventId, group);
      }
      for (const [eventId, group] of liveByEvent) {
        try {
          const event = await getEvent.call(ports.liveOdds, eventId);
          const byMarket = new Map(event.markets.map((m) => [m.marketId, m]));
          for (const s of group) {
            const m = byMarket.get(s.marketId);
            if (m) record(s, m);
            else errors.push({ strategyId: s.id, error: `Market ${s.marketId} not found in Event ${eventId}` });
          }
        } catch (err) {
          for (const s of group) errors.push({ strategyId: s.id, error: errorMessage(err) });
        }
      }
    } else {
      for (const s of watched) {
        if (s.oddsSource !== "live") continue;
        try {
          record(s, await ports.liveOdds.getMarketSnapshot(s.marketId));
        } catch (err) {
          errors.push({ strategyId: s.id, error: errorMessage(err) });
        }
      }
    }

    for (const s of watched) {
      if (s.oddsSource !== "replay") continue;
      try {
        record(s, await ports.oddsFor(s).getMarketSnapshot(s.marketId));
      } catch (err) {
        errors.push({ strategyId: s.id, error: errorMessage(err) });
      }
    }

    await store.insertOddsSnapshots(
      [...oddsRows].map(([marketId, probPpm]) => ({ marketId, probPpm })),
      clock.now(),
    );
    return { snapshots, errors };
  }

  /** Expire, confirm, or fire one ARMED Strategy. Returns true if this call fired it. */
  async function evaluateArmed(s: Strategy, now: Date, skipped: string[], snapshot?: MarketSnapshot): Promise<boolean> {
    const market = snapshot ?? (await ports.oddsFor(s).getMarketSnapshot(s.marketId));
    const closed = now.getTime() >= s.expiresAt.getTime();

    if (closed && isResolvedTrigger(s.triggerType)) {
      // RESOLVED_* waits past closeTime for the result, then expires on mismatch.
      if (market.result === null) return false;
      if (!triggerHolds(s.triggerType, s.thresholdPpm, market)) {
        await expireStrategy(s, now, { reason: "RESULT_MISMATCH", result: market.result, triggerType: s.triggerType });
        return false;
      }
    } else if (closed) {
      await expireStrategy(s, now, { reason: "MARKET_CLOSED", closeTime: s.expiresAt.toISOString() });
      return false;
    }

    const holds = triggerHolds(s.triggerType, s.thresholdPpm, market);
    const seen = nextConfirmations(s.confirmationsSeen, holds);
    if (seen !== s.confirmationsSeen) await store.setConfirmations(s.id, seen);
    if (!holds || seen < ports.triggerConfirmations) return false;
    // Armed on chain only once the Sub-account is delegated to the Keeper: not a failure, no order until then.
    if (mode === "live" && !(await isDelegated(s))) {
      skipped.push(s.id);
      return false;
    }
    return openPerpLeg(s, market);
  }

  /** The chain showed the Keeper as the Sub-account's position authority (#11 sync). */
  async function isDelegated(s: Strategy): Promise<boolean> {
    return (await store.getPhoenixAccount(s.id))?.delegatedAt != null;
  }

  /**
   * Live: look at the Sub-account of every ended Strategy once. Collateral left in it can
   * only be swept by the user (the Keeper's delegation cannot, #10), so flag "Withdraw to
   * main"; an empty Sub-account is simply marked swept so it is not read again.
   */
  async function flagWithdrawals(): Promise<TickResult["errors"]> {
    const errors: TickResult["errors"] = [];
    if (mode !== "live" || !ports.subaccounts) return errors;
    for (const { strategy, account } of await store.listUncheckedTerminalAccounts(mode)) {
      try {
        const collateral = await ports.subaccounts.collateralMicroUsd({
          wallet: account.wallet,
          subaccountIndex: account.subaccountIndex,
        });
        const at = clock.now();
        if (collateral <= 0n) await store.markSwept(strategy.id, at);
        else
          await store.flagWithdrawNeeded(strategy.id, at, {
            subaccountIndex: account.subaccountIndex,
            collateralMicroUsd: collateral.toString(),
            status: strategy.status,
          });
      } catch (err) {
        errors.push({ strategyId: strategy.id, error: errorMessage(err) });
      }
    }
    return errors;
  }

  /**
   * Settle every open paper YES Leg whose Market has a result. Runs for any
   * Strategy status (OPEN, EXPIRED, CANCELLED, …), independent of the Perp Leg.
   * The position CAS in the Store makes concurrent ticks settle exactly once.
   */
  async function settleYesLegs(
    yesLegs: Awaited<ReturnType<typeof store.listOpenYesPositions>>,
    snapshots: Map<string, MarketSnapshot>,
    now: Date,
  ): Promise<TickResult["errors"]> {
    const errors: TickResult["errors"] = [];
    for (const { strategy, position } of yesLegs) {
      const market = snapshots.get(strategy.id);
      if (!market || market.result === null) continue;
      try {
        const payoutMicroUsd = yesSettlementMicroUsd(position.size, market.result);
        await store.settleYesPosition({
          strategyId: strategy.id,
          wallet: strategy.wallet,
          mode: strategy.mode,
          at: now,
          payload: {
            result: market.result,
            shares: position.size.toString(),
            settlementPriceMicroUsd: (market.result === "yes" ? YES_SETTLEMENT_PRICE_MICRO_USD : 0n).toString(),
            payoutMicroUsd: payoutMicroUsd.toString(),
          },
        });
      } catch (err) {
        errors.push({ strategyId: strategy.id, error: errorMessage(err) });
      }
    }
    return errors;
  }

  /** One keeper loop run for the configured Mode. */
  async function keeperTick(): Promise<TickResult> {
    // Kill switch: no reads, no Trigger evaluation, no Perp Leg executions (open or close).
    if (!ports.keeperEnabled) return { armedCount: await store.countArmed(mode), fired: [], errors: [] };

    const watched = await store.listWatched(mode);
    // Open YES Legs ride the same one-read-per-Event pass, even once their Perp Leg is closed.
    // Only paper YES Legs auto-settle; live ones are claimed by the user (BRIEF).
    const yesLegs = mode === "paper" ? await store.listOpenYesPositions(mode) : [];
    const watchedIds = new Set(watched.map((s) => s.id));
    const reads = [...watched, ...yesLegs.map((l) => l.strategy).filter((s) => !watchedIds.has(s.id))];
    const { snapshots, errors } = await readWatchedSnapshots(reads);
    const fired: string[] = [];
    const skipped: string[] = [];
    const now = clock.now();
    // Snapshot OPEN Perp Legs before firing so a Leg opened this tick is refreshed next tick.
    const opens = await store.listOpen(mode);

    // YES Legs settle on Market resolution regardless of the Perp Leg's status.
    errors.push(...(await settleYesLegs(yesLegs, snapshots, now)));

    // One Strategy's failure (e.g. an odds fetch) must not block the others.
    for (const s of watched) {
      if (s.status !== "ARMED" || errors.some((e) => e.strategyId === s.id)) continue;
      try {
        if (await evaluateArmed(s, now, skipped, snapshots.get(s.id))) fired.push(s.id);
      } catch (err) {
        errors.push({ strategyId: s.id, error: errorMessage(err) });
      }
    }

    await retryExecutions();

    // Mark OPEN Perp Legs: liquidation, then Auto-close on resolution.
    for (const s of opens) {
      try {
        await refreshOpen(s, now, snapshots.get(s.id));
      } catch (err) {
        errors.push({ strategyId: s.id, error: errorMessage(err) });
      }
    }

    errors.push(...(await flagWithdrawals()));

    return { armedCount: await store.countArmed(mode), fired, errors, skipped };
  }

  /** Related Symbols for an Event: advisory Perp suggestions from the live catalog. */
  async function relatedSymbols(eventId: string): Promise<MarketInfo[]> {
    const getEvent = ports.liveOdds.getEvent;
    if (!getEvent) throw new Error("Live odds source does not support Event reads");
    const [event, markets] = await Promise.all([
      getEvent.call(ports.liveOdds, eventId),
      ports.catalog.listMarkets(),
    ]);
    return suggestRelatedSymbols(
      {
        category: event.category,
        title: event.title,
        tags: event.tags,
        marketTitles: event.markets.map((m) => m.title),
      },
      markets,
    );
  }

  return { ...createLiveYes(ports, ownStrategy), armStrategy, cancelStrategy, closePerp, listStrategies, listActivity, keeperTick, relatedSymbols };
}

export type Paras = ReturnType<typeof createParas>;
