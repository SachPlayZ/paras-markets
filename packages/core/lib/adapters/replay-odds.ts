import { z } from "zod";
import type { Clock, MarketSnapshot, OddsSource } from "../ports";

export const replayPathSchema = z.object({
  marketId: z.string(),
  points: z
    .array(z.object({ tOffsetSec: z.number().nonnegative(), prob: z.number().min(0).max(1) }))
    .min(1)
    .refine((ps) => ps.every((p, i) => i === 0 || p.tOffsetSec > ps[i - 1]!.tOffsetSec), "points must be sorted by tOffsetSec"),
  /** Optional replay-only resolution: RESOLVED_* Triggers see it from the first poll. */
  result: z.enum(["yes", "no"]).optional(),
  /** Optional Market close time (ISO 8601), used as the Strategy's expires_at at arm. */
  closeTime: z.iso.datetime().optional(),
});
export type ReplayPath = z.infer<typeof replayPathSchema>;

/**
 * Paper-only scripted Probability path, played from the Strategy's arm time.
 * Returns the last point at or before the elapsed offset.
 */
export function createReplayOddsSource(p: { path: ReplayPath; startAt: Date; clock: Clock }): OddsSource {
  const closeTime = p.path.closeTime ? new Date(p.path.closeTime) : null;
  return {
    async getMarketSnapshot(marketId): Promise<MarketSnapshot> {
      if (marketId !== p.path.marketId) return { probPpm: null, result: null, closeTime };
      const elapsedSec = (p.clock.now().getTime() - p.startAt.getTime()) / 1000;
      let current = p.path.points[0]!;
      for (const pt of p.path.points) if (pt.tOffsetSec <= elapsedSec) current = pt;
      return {
        probPpm: Math.round(current.prob * 1_000_000),
        result: p.path.result ?? null,
        closeTime,
      };
    },
  };
}
