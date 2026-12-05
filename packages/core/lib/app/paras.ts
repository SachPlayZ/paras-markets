import type { CloseReason, OddsSourceKind, Side, Strategy, TriggerType } from "@paras/db";
import type { MarketResult, MarketSnapshot, PerpFill, Ports } from "../ports";
import { DomainError } from "../domain/errors";
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, maxAllowedLeverage } from "../domain/risk";
import { minimumMarginForOneLot, sizeBaseLots } from "../domain/sizing";
import { isResolvedTrigger, nextConfirmations, triggerHolds } from "../domain/trigger";
import { liquidationCheck, positionPnlMicroUsd, type LiquidationCheck } from "../domain/liquidation";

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

    return store.insertArmedStrategy(
      {
        ...input,
        expiresAt,
        thesis: input.thesis ?? null,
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
  }

  /** Cancel an ARMED Strategy. Scoped to the owning wallet. */
  async function cancelStrategy(id: string, wallet: string): Promise<Strategy> {
    const s = await store.getStrategy(id);
    if (!s) throw new Error(`Strategy ${id} not found`);
    if (s.wallet !== wallet) throw new Error(`Strategy ${id} belongs to another wallet`);
    const cancelled = await store.transition(id, "ARMED", "CANCELLED", clock.now());
    if (!cancelled) throw new Error(`Strategy ${id} is not ARMED`);
    return cancelled;
  }

  /** Close an OPEN Perp Leg on user command. Scoped to the owning wallet. */
  async function closePerp(id: string, wallet: string): Promise<Strategy> {
    const s = await store.getStrategy(id);
    if (!s) throw new Error(`Strategy ${id} not found`);
    if (s.wallet !== wallet) throw new Error(`Strategy ${id} belongs to another wallet`);
    if (s.status !== "OPEN") throw new Error(`Strategy ${id} is not OPEN`);
    if (!(await closePosition(s, "CLOSED", "USER", clock.now()))) throw new Error(`Strategy ${id} is not OPEN`);
    return (await store.getStrategy(id))!;
  }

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

    try {
      const position = await ports.perp.getPosition({ strategyId: s.id, symbol: s.symbol });
      if (!position) {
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

      const fill = await ports.perp.close({ strategyId: s.id, symbol: s.symbol, slippageBps: s.slippageBps });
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
    } catch (err) {
      await store.transition(s.id, to, "OPEN", clock.now(), { reason: "CLOSE_FAILED", error: errorMessage(err) }, {
        closeReason: null,
      });
      throw err;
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
  async function refreshOpen(s: Strategy, now: Date): Promise<void> {
    const position = await ports.perp.getPosition({ strategyId: s.id, symbol: s.symbol });
    if (position) {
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
        maintenanceMarginBps: market.maintenanceMarginBps,
      });
      if (check.breached) {
        await liquidate(s, markPriceMicroUsd, check, now);
        return;
      }
    }

    if (!s.autoClose) return;
    const market = await ports.oddsFor(s).getMarketSnapshot(s.marketId);
    if (market.result !== null) await autoCloseResolved(s, market.result, now);
  }

  function errorMessage(err: unknown): string {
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

  /** Expire, confirm, or fire one ARMED Strategy. Returns true if this call fired it. */
  async function evaluateArmed(s: Strategy, now: Date): Promise<boolean> {
    const market = await ports.oddsFor(s).getMarketSnapshot(s.marketId);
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
    return holds && seen >= ports.triggerConfirmations && (await openPerpLeg(s, market));
  }

  /** One keeper loop run for the configured Mode. */
  async function keeperTick(): Promise<TickResult> {
    // Kill switch: no Trigger evaluation, no Perp Leg executions (open or close).
    if (!ports.keeperEnabled) return { armedCount: await store.countArmed(mode), fired: [], errors: [] };

    const fired: string[] = [];
    const errors: TickResult["errors"] = [];
    const now = clock.now();
    // Snapshot OPEN Perp Legs before firing so a Leg opened this tick is refreshed next tick.
    const opens = await store.listOpen(mode);

    // One Strategy's failure (e.g. an odds fetch) must not block the others.
    for (const s of await store.listArmed(mode)) {
      try {
        if (await evaluateArmed(s, now)) fired.push(s.id);
      } catch (err) {
        errors.push({ strategyId: s.id, error: errorMessage(err) });
      }
    }

    await retryExecutions();

    // Mark OPEN Perp Legs: liquidation, then Auto-close on resolution.
    for (const s of opens) {
      try {
        await refreshOpen(s, now);
      } catch (err) {
        errors.push({ strategyId: s.id, error: errorMessage(err) });
      }
    }

    return { armedCount: await store.countArmed(mode), fired, errors };
  }

  return { armStrategy, cancelStrategy, closePerp, keeperTick };
}

export type Paras = ReturnType<typeof createParas>;
