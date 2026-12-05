import type { OddsSourceKind, Side, Strategy, TriggerType } from "@paras/db";
import type { MarketSnapshot, PerpFill, Ports } from "../ports";
import { DomainError } from "../domain/errors";
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, maxAllowedLeverage } from "../domain/risk";
import { minimumMarginForOneLot, sizeBaseLots } from "../domain/sizing";
import { isResolvedTrigger, nextConfirmations, triggerHolds } from "../domain/trigger";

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

  function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  /** Record a failed attempt; retry on the next eligible tick or FAIL after 3. */
  async function recordAttemptFailure(s: Strategy, attempt: number, error: string): Promise<AttemptOutcome> {
    const at = clock.now();
    await store.recordExecutionFailure(s.id, error, at);
    if (attempt >= MAX_EXECUTION_ATTEMPTS) {
      const failed = await store.transition(s.id, "EXECUTING", "FAILED", at, { error, attempts: attempt });
      if (failed)
        await ports.notifier.notify({
          type: "FAILED",
          wallet: s.wallet,
          mode: s.mode,
          strategyId: s.id,
          payload: { error, attempts: attempt },
        });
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
    await store.transition(s.id, "EXECUTING", "OPEN", at, payload);
    await ports.notifier.notify({ type: "PERP_OPENED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
    return "OPEN";
  }

  /** Claim an ARMED Strategy and open its Perp Leg. No-op if another tick claimed it first. */
  async function openPerpLeg(s: Strategy, market: MarketSnapshot): Promise<boolean> {
    const at = clock.now();
    const claimed = await store.transition(s.id, "ARMED", "EXECUTING", at, { probPpm: market.probPpm, result: market.result });
    if (!claimed) return false;
    await store.startExecution(s.id, s.mode, at);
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
      // Filled but not yet transitioned (e.g. crash): never trade twice.
      if (exec.filledBaseLots !== null) continue;
      if (exec.attempts >= MAX_EXECUTION_ATTEMPTS) {
        // Crash recovery only: an in-flight final attempt is still within its
        // backoff window, so a concurrent tick must not fail it out from under it.
        if (exec.executedAt && now.getTime() < exec.executedAt.getTime() + RETRY_BACKOFF_MS) continue;
        const failed = await store.transition(s.id, "EXECUTING", "FAILED", now, {
          error: exec.lastError,
          attempts: exec.attempts,
        });
        if (failed)
          await ports.notifier.notify({
            type: "FAILED",
            wallet: s.wallet,
            mode: s.mode,
            strategyId: s.id,
            payload: { error: exec.lastError, attempts: exec.attempts },
          });
        continue;
      }
      if (exec.executedAt && now.getTime() < exec.executedAt.getTime() + RETRY_BACKOFF_MS) continue;
      const claimed = await store.claimExecutionRetry(s.id, exec.attempts, now);
      if (!claimed) continue;
      await runAttempt(s, claimed.attempts);
    }
  }

  /** One keeper loop run for the configured Mode. */
  async function keeperTick(): Promise<TickResult> {
    // Kill switch: no Trigger evaluation, no Perp Leg executions.
    if (!ports.keeperEnabled) return { armedCount: await store.countArmed(mode), fired: [] };

    const fired: string[] = [];
    const now = clock.now();

    for (const s of await store.listArmed(mode)) {
      const market = await ports.oddsFor(s).getMarketSnapshot(s.marketId);
      const closed = now.getTime() >= s.expiresAt.getTime();

      if (closed && isResolvedTrigger(s.triggerType)) {
        // RESOLVED_* waits past closeTime for the result, then expires on mismatch.
        if (market.result === null) continue;
        if (!triggerHolds(s.triggerType, s.thresholdPpm, market)) {
          await store.transition(s.id, "ARMED", "EXPIRED", now, {
            reason: "RESULT_MISMATCH",
            result: market.result,
            triggerType: s.triggerType,
          });
          continue;
        }
      } else if (closed) {
        await store.transition(s.id, "ARMED", "EXPIRED", now, {
          reason: "MARKET_CLOSED",
          closeTime: s.expiresAt.toISOString(),
        });
        continue;
      }

      const holds = triggerHolds(s.triggerType, s.thresholdPpm, market);
      const seen = nextConfirmations(s.confirmationsSeen, holds);
      if (seen !== s.confirmationsSeen) await store.setConfirmations(s.id, seen);
      if (holds && seen >= ports.triggerConfirmations && (await openPerpLeg(s, market))) fired.push(s.id);
    }

    await retryExecutions();

    return { armedCount: await store.countArmed(mode), fired };
  }

  return { armStrategy, cancelStrategy, keeperTick };
}

export type Paras = ReturnType<typeof createParas>;
