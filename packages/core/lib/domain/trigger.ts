import type { TriggerType } from "@paras/db";
import type { MarketSnapshot } from "../ports";

/** RESOLVED_* Triggers wait for the Market result instead of a Probability. */
export function isResolvedTrigger(type: TriggerType): boolean {
  return type === "RESOLVED_YES" || type === "RESOLVED_NO";
}

/**
 * Level semantics: does the Trigger condition hold for this observation?
 * A null Probability never fires a Probability Trigger; a null result never
 * fires a RESOLVED_* Trigger.
 */
export function triggerHolds(type: TriggerType, thresholdPpm: number, market: MarketSnapshot): boolean {
  switch (type) {
    case "PROB_ABOVE":
      return market.probPpm !== null && market.probPpm >= thresholdPpm;
    case "PROB_BELOW":
      return market.probPpm !== null && market.probPpm <= thresholdPpm;
    case "RESOLVED_YES":
      return market.result === "yes";
    case "RESOLVED_NO":
      return market.result === "no";
  }
}

/** Next consecutive-confirmation count: any miss (including null Probability) resets to 0. */
export function nextConfirmations(seen: number, holds: boolean): number {
  return holds ? seen + 1 : 0;
}
