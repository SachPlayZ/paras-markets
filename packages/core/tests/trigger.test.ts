import { describe, expect, it } from "vitest";
import { isResolvedTrigger, nextConfirmations, triggerHolds } from "../domain";
import type { MarketSnapshot } from "../index";
import type { TriggerType } from "@paras/db";

const market = (overrides: Partial<MarketSnapshot> = {}): MarketSnapshot => ({
  probPpm: null,
  buyYesPriceMicroUsd: null,
  sellYesPriceMicroUsd: null,
  result: null,
  closeTime: null,
  ...overrides,
});

describe.each<{
  type: TriggerType;
  thresholdPpm: number;
  snapshot: MarketSnapshot;
  holds: boolean;
  why: string;
}>([
  // PROB_ABOVE is ≥.
  { type: "PROB_ABOVE", thresholdPpm: 750_000, snapshot: market({ probPpm: 750_000 }), holds: true, why: "exactly at threshold" },
  { type: "PROB_ABOVE", thresholdPpm: 750_000, snapshot: market({ probPpm: 750_001 }), holds: true, why: "above threshold" },
  { type: "PROB_ABOVE", thresholdPpm: 750_000, snapshot: market({ probPpm: 749_999 }), holds: false, why: "below threshold" },
  { type: "PROB_ABOVE", thresholdPpm: 750_000, snapshot: market({ probPpm: null }), holds: false, why: "null Probability" },
  // PROB_BELOW is ≤.
  { type: "PROB_BELOW", thresholdPpm: 250_000, snapshot: market({ probPpm: 250_000 }), holds: true, why: "exactly at threshold" },
  { type: "PROB_BELOW", thresholdPpm: 250_000, snapshot: market({ probPpm: 100_000 }), holds: true, why: "below threshold" },
  { type: "PROB_BELOW", thresholdPpm: 250_000, snapshot: market({ probPpm: 250_001 }), holds: false, why: "above threshold" },
  { type: "PROB_BELOW", thresholdPpm: 250_000, snapshot: market({ probPpm: null }), holds: false, why: "null Probability" },
  // RESOLVED_* read the Market result, never the Probability.
  { type: "RESOLVED_YES", thresholdPpm: 0, snapshot: market({ result: "yes" }), holds: true, why: "result yes" },
  { type: "RESOLVED_YES", thresholdPpm: 0, snapshot: market({ result: "no" }), holds: false, why: "result no" },
  { type: "RESOLVED_YES", thresholdPpm: 0, snapshot: market(), holds: false, why: "unresolved" },
  { type: "RESOLVED_NO", thresholdPpm: 0, snapshot: market({ result: "no" }), holds: true, why: "result no" },
  { type: "RESOLVED_NO", thresholdPpm: 0, snapshot: market({ result: "yes" }), holds: false, why: "result yes" },
  { type: "RESOLVED_NO", thresholdPpm: 0, snapshot: market(), holds: false, why: "unresolved" },
])("triggerHolds($type, $thresholdPpm) — $why", ({ type, thresholdPpm, snapshot, holds }) => {
  it(holds ? "holds" : "does not hold", () => {
    expect(triggerHolds(type, thresholdPpm, snapshot)).toBe(holds);
  });
});

describe("isResolvedTrigger", () => {
  it.each<[TriggerType, boolean]>([
    ["PROB_ABOVE", false],
    ["PROB_BELOW", false],
    ["RESOLVED_YES", true],
    ["RESOLVED_NO", true],
  ])("%s → %s", (type, expected) => {
    expect(isResolvedTrigger(type)).toBe(expected);
  });
});

describe("nextConfirmations", () => {
  it.each([
    [0, true, 1],
    [1, true, 2],
    [2, true, 3],
    [3, false, 0],
    [0, false, 0],
  ])("seen=%i holds=%s → %i", (seen, holds, expected) => {
    expect(nextConfirmations(seen, holds)).toBe(expected);
  });
});
