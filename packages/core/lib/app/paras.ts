import type { OddsSourceKind, Side, Strategy, TriggerType } from "@paras/db";
import type { Ports } from "../ports";
import { sizeBaseLots } from "../domain/sizing";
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
  slippageBps: number;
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
      throw new Error(`Odds source ${input.oddsSource} is not allowed in ${mode} mode`);
    const market = await ports.catalog.getMarket(input.symbol);
    if (!market) throw new Error(`Unknown or inactive symbol ${input.symbol}`);
    const price = await ports.price.getMarkPrice(input.symbol);
    const baseLots = sizeBaseLots({
      marginMicroUsd: input.marginMicroUsd,
      leverage: input.leverage,
      priceMicroUsd: price,
      baseLotsDecimals: market.baseLotsDecimals,
    });
    return store.insertArmedStrategy(
      {
        ...input,
        thesis: input.thesis ?? null,
        replayFile: input.replayFile ?? null,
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
