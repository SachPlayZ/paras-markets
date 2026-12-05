import type { Store } from "../store";
import { ceilDiv, notionalMicroUsd } from "../domain/sizing";
import type { Clock, MarketCatalog, PerpExecutor, PerpPosition, PerpPriceSource } from "../ports";

/** Half the slippage in bps: price × (2·10_000 ± bps) / (2·10_000). */
const HALF_BPS_DENOM = 20_000n;

/**
 * Paper Perp Executor: fills the full size at live mark ± half the slippage against
 * the trader, charges the taker fee on notional, and records a paper position.
 * Closing fills at the mark ∓ half the slippage (against the trader) and closes
 * the paper position; simulated liquidation is detected by the keeper (§5.4).
 */
export function createSimPerpExecutor(deps: {
  price: PerpPriceSource;
  catalog: MarketCatalog;
  store: Store;
  clock: Clock;
}): PerpExecutor {
  async function getPosition({ strategyId }: { strategyId: string }): Promise<PerpPosition | null> {
    const row = (await deps.store.getPaperPositions(strategyId)).find(
      (p) => p.kind === "perp" && p.status === "open",
    );
    if (!row || !row.side) return null;
    return { side: row.side, sizeBaseLots: row.size, entryPriceMicroUsd: row.entryPriceMicroUsd };
  }

  return {
    async openMarket({ strategyId, symbol, side, baseLots, slippageBps }) {
      const market = await deps.catalog.getMarket(symbol);
      if (!market) throw new Error(`Unknown market ${symbol}`);
      const mark = await deps.price.getMarkPrice(symbol);
      const bps = BigInt(slippageBps);
      const price =
        side === "long"
          ? ceilDiv(mark * (HALF_BPS_DENOM + bps), HALF_BPS_DENOM)
          : (mark * (HALF_BPS_DENOM - bps)) / HALF_BPS_DENOM;
      const notional = notionalMicroUsd(baseLots, price, market.baseLotsDecimals);
      const fee = ceilDiv(notional * BigInt(market.takerFeePpm), 1_000_000n);
      await deps.store.insertPaperPosition({
        strategyId,
        kind: "perp",
        side,
        size: baseLots,
        entryPriceMicroUsd: price,
        status: "open",
        openedAt: deps.clock.now(),
      });
      return { filledBaseLots: baseLots, priceMicroUsd: price, feeMicroUsd: fee, txSignature: null };
    },

    async close({ strategyId, symbol, slippageBps = 0 }) {
      const position = await getPosition({ strategyId });
      if (!position) throw new Error(`No open Perp Leg for Strategy ${strategyId}`);
      const market = await deps.catalog.getMarket(symbol);
      if (!market) throw new Error(`Unknown market ${symbol}`);
      const mark = await deps.price.getMarkPrice(symbol);
      const bps = BigInt(slippageBps);
      // Closing a long sells at mark − half the slippage; closing a short buys at mark + half.
      const price =
        position.side === "long"
          ? (mark * (HALF_BPS_DENOM - bps)) / HALF_BPS_DENOM
          : ceilDiv(mark * (HALF_BPS_DENOM + bps), HALF_BPS_DENOM);
      const notional = notionalMicroUsd(position.sizeBaseLots, price, market.baseLotsDecimals);
      const fee = ceilDiv(notional * BigInt(market.takerFeePpm), 1_000_000n);
      await deps.store.closePaperPosition(strategyId, deps.clock.now());
      return { filledBaseLots: position.sizeBaseLots, priceMicroUsd: price, feeMicroUsd: fee, txSignature: null };
    },

    getPosition,
  };
}
