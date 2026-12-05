import type { Store } from "../store";
import type { Clock, MarketCatalog, PerpExecutor, PerpPriceSource } from "../ports";

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** Half the slippage in bps: price × (2·10_000 ± bps) / (2·10_000). */
const HALF_BPS_DENOM = 20_000n;

/**
 * Paper Perp Executor: fills the full size at live mark ± half the slippage against
 * the trader, charges the taker fee on notional, and records a paper position.
 */
export function createSimPerpExecutor(deps: {
  price: PerpPriceSource;
  catalog: MarketCatalog;
  store: Store;
  clock: Clock;
}): PerpExecutor {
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
      const notional = (baseLots * price) / 10n ** BigInt(market.baseLotsDecimals);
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
  };
}
