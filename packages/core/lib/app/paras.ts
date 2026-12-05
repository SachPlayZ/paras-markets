import type { OddsSourceKind, Side, Strategy, TriggerType } from "@paras/db";
import type { Ports } from "../ports";
import { DomainError } from "../domain/errors";
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, maxAllowedLeverage } from "../domain/risk";
import { minimumMarginForOneLot, sizeBaseLots } from "../domain/sizing";
import { nextConfirmations, triggerHolds } from "../domain/trigger";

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
  expiresAt: Date;
}

export interface TickResult {
  armedCount: number;
  fired: string[];
}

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

    return store.insertArmedStrategy(
      {
        ...input,
        thesis: input.thesis ?? null,
        replayFile: input.replayFile ?? null,
        slippageBps,
        mode,
        baseLots,
        baseLotsDecimals: market.baseLotsDecimals,
        takerFeePpm: market.takerFeePpm,
      },
      clock.now(),
    );
  }

  /** Claim an ARMED Strategy and open its Perp Leg. No-op if another tick claimed it first. */
  async function openPerpLeg(s: Strategy, probPpm: number) {
    const claimed = await store.transition(s.id, "ARMED", "EXECUTING", clock.now(), { probPpm });
    if (!claimed) return false;
    try {
      await store.startExecution(s.id, s.mode);
      const fill = await ports.perp.openMarket({
        strategyId: s.id,
        symbol: s.symbol,
        side: s.side,
        baseLots: s.baseLots,
        slippageBps: s.slippageBps,
      });
      const at = clock.now();
      await store.recordFill(s.id, fill, at);
      const payload = {
        filledBaseLots: fill.filledBaseLots.toString(),
        priceMicroUsd: fill.priceMicroUsd.toString(),
        feeMicroUsd: fill.feeMicroUsd.toString(),
        txSignature: fill.txSignature,
      };
      await store.transition(s.id, "EXECUTING", "OPEN", at, payload);
      await ports.notifier.notify({ type: "PERP_OPENED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload });
    } catch (err) {
      // Retries / backoff: #5
      const error = err instanceof Error ? err.message : String(err);
      await store.recordExecutionError(s.id, error);
      await store.transition(s.id, "EXECUTING", "FAILED", clock.now(), { error });
      await ports.notifier.notify({ type: "FAILED", wallet: s.wallet, mode: s.mode, strategyId: s.id, payload: { error } });
    }
    return true;
  }

  /** One keeper loop run for the configured Mode. */
  async function keeperTick(): Promise<TickResult> {
    // Kill switch: no Trigger evaluation, no Perp Leg executions.
    if (!ports.keeperEnabled) return { armedCount: await store.countArmed(mode), fired: [] };

    const fired: string[] = [];
    for (const s of await store.listArmed(mode)) {
      const prob = await ports.oddsFor(s).getMarketProbability(s.marketId);
      const seen = nextConfirmations(s.confirmationsSeen, triggerHolds(s.triggerType, s.thresholdPpm, prob));
      if (seen !== s.confirmationsSeen) await store.setConfirmations(s.id, seen);
      if (prob !== null && seen >= ports.triggerConfirmations && (await openPerpLeg(s, prob))) fired.push(s.id);
    }
    return { armedCount: await store.countArmed(mode), fired };
  }

  return { armStrategy, keeperTick };
}

export type Paras = ReturnType<typeof createParas>;
