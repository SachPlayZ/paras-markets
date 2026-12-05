import type { TriggerType } from "@paras/db";
import type { ProbabilityPpm } from "../ports";

/** Level semantics: does the Trigger condition hold for this observation? */
export function triggerHolds(type: TriggerType, thresholdPpm: number, prob: ProbabilityPpm | null): boolean {
  if (prob === null) return false;
  switch (type) {
    case "PROB_ABOVE":
      return prob >= thresholdPpm;
    case "PROB_BELOW":
      return prob <= thresholdPpm;
    default:
      return false; // RESOLVED_* — #5
  }
}

/** Next consecutive-confirmation count: any miss (including null Probability) resets to 0. */
export function nextConfirmations(seen: number, holds: boolean): number {
  return holds ? seen + 1 : 0;
}
