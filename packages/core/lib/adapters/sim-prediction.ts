import { SHARE_SCALE } from "../domain/yes";
import type { PredictionExecutor } from "../ports";

/**
 * Paper YES Leg: fill at the live YES buy price, sized as usd / price in
 * micro-shares, and marked at the YES sell price until resolution.
 */
export function createSimPredictionExecutor(): PredictionExecutor {
  return {
    async buyYes({ usdMicroUsd, buyYesPriceMicroUsd, sellYesPriceMicroUsd }) {
      if (buyYesPriceMicroUsd <= 0n) throw new Error("NO_YES_BUY_PRICE: Market has no usable YES buy price");
      const shares = (usdMicroUsd * SHARE_SCALE) / buyYesPriceMicroUsd;
      if (shares <= 0n) throw new Error(`ZERO_YES_SHARES: ${usdMicroUsd} micro-USD fills no shares`);
      return {
        shares,
        avgPriceMicroUsd: buyYesPriceMicroUsd,
        markPriceMicroUsd: sellYesPriceMicroUsd ?? buyYesPriceMicroUsd,
        jupiterOrderId: null,
        txSignature: null,
      };
    },
  };
}
