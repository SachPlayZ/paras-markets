import { describe, expect, it } from "vitest";
import { minimumMarginForOneLot, sizeBaseLots } from "../domain";

interface Case {
  name: string;
  marginMicroUsd: bigint;
  leverage: number;
  priceMicroUsd: bigint;
  baseLotsDecimals: number;
  expectedBaseLots: bigint;
}

const cases: Case[] = [
  { name: "SOL $5 × 3x at $150", marginMicroUsd: 5_000_000n, leverage: 3, priceMicroUsd: 150_000_000n, baseLotsDecimals: 2, expectedBaseLots: 10n },
  { name: "SOL $5 × 1x at $150 floors", marginMicroUsd: 5_000_000n, leverage: 1, priceMicroUsd: 150_000_000n, baseLotsDecimals: 2, expectedBaseLots: 3n },
  { name: "SOL $20 × 5x at $200", marginMicroUsd: 20_000_000n, leverage: 5, priceMicroUsd: 200_000_000n, baseLotsDecimals: 2, expectedBaseLots: 50n },
  { name: "BTC $10 × 2x at $100k", marginMicroUsd: 10_000_000n, leverage: 2, priceMicroUsd: 100_000_000_000n, baseLotsDecimals: 4, expectedBaseLots: 2n },
  { name: "BTC $5 × 1x at $100k is below one lot", marginMicroUsd: 5_000_000n, leverage: 1, priceMicroUsd: 100_000_000_000n, baseLotsDecimals: 4, expectedBaseLots: 0n },
  { name: "ETH $9 × 4x at $3000", marginMicroUsd: 9_000_000n, leverage: 4, priceMicroUsd: 3_000_000_000n, baseLotsDecimals: 3, expectedBaseLots: 12n },
  { name: "rounding floors, never rounds up", marginMicroUsd: 1_000_000n, leverage: 5, priceMicroUsd: 3_000_000n, baseLotsDecimals: 2, expectedBaseLots: 166n },
  { name: "sub-cent price", marginMicroUsd: 1_000_000n, leverage: 1, priceMicroUsd: 500_000n, baseLotsDecimals: 2, expectedBaseLots: 200n },
  { name: "micro-priced $5 × 1x at $0.01 (negative lot decimals)", marginMicroUsd: 5_000_000n, leverage: 1, priceMicroUsd: 10_000n, baseLotsDecimals: -2, expectedBaseLots: 5n },
];

describe("sizeBaseLots", () => {
  it.each(cases)("$name → $expectedBaseLots lots", (c) => {
    expect(
      sizeBaseLots({
        marginMicroUsd: c.marginMicroUsd,
        leverage: c.leverage,
        priceMicroUsd: c.priceMicroUsd,
        baseLotsDecimals: c.baseLotsDecimals,
      }),
    ).toBe(c.expectedBaseLots);
  });

  it("rejects a non-positive price", () => {
    expect(() =>
      sizeBaseLots({ marginMicroUsd: 5_000_000n, leverage: 3, priceMicroUsd: 0n, baseLotsDecimals: 2 }),
    ).toThrow(RangeError);
  });
});

describe("minimumMarginForOneLot", () => {
  it.each(cases.filter((c) => c.expectedBaseLots > 0n))("$name is exactly one lot at the minimum", (c) => {
    const minimum = minimumMarginForOneLot({
      leverage: c.leverage,
      priceMicroUsd: c.priceMicroUsd,
      baseLotsDecimals: c.baseLotsDecimals,
    });
    expect(
      sizeBaseLots({
        marginMicroUsd: minimum,
        leverage: c.leverage,
        priceMicroUsd: c.priceMicroUsd,
        baseLotsDecimals: c.baseLotsDecimals,
      }),
    ).toBe(1n);
    expect(
      sizeBaseLots({
        marginMicroUsd: minimum - 1n,
        leverage: c.leverage,
        priceMicroUsd: c.priceMicroUsd,
        baseLotsDecimals: c.baseLotsDecimals,
      }),
    ).toBe(0n);
  });

  it.each(cases.filter((c) => c.expectedBaseLots === 0n))("$name reports a minimum above the rejected margin", (c) => {
    const minimum = minimumMarginForOneLot({
      leverage: c.leverage,
      priceMicroUsd: c.priceMicroUsd,
      baseLotsDecimals: c.baseLotsDecimals,
    });
    expect(minimum).toBeGreaterThan(c.marginMicroUsd);
  });
});
