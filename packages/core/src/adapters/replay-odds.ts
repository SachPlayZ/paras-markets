import { z } from "zod";
import type { Clock, OddsSource, ProbabilityPpm } from "../ports";

export const replayPathSchema = z.object({
  marketId: z.string(),
  points: z
    .array(z.object({ tOffsetSec: z.number().nonnegative(), prob: z.number().min(0).max(1) }))
    .min(1)
    .refine((ps) => ps.every((p, i) => i === 0 || p.tOffsetSec > ps[i - 1]!.tOffsetSec), "points must be sorted by tOffsetSec"),
});
export type ReplayPath = z.infer<typeof replayPathSchema>;

/**
 * Paper-only scripted Probability path, played from the Strategy's arm time.
 * Returns the last point at or before the elapsed (speed-scaled) offset.
 */
export function createReplayOddsSource(p: { path: ReplayPath; startAt: Date; clock: Clock; speed?: number }): OddsSource {
  const speed = p.speed ?? 1;
  return {
    async getMarketProbability(marketId): Promise<ProbabilityPpm | null> {
      if (marketId !== p.path.marketId) return null;
      const elapsedSec = ((p.clock.now().getTime() - p.startAt.getTime()) / 1000) * speed;
      let current = p.path.points[0]!;
      for (const pt of p.path.points) if (pt.tOffsetSec <= elapsedSec) current = pt;
      return Math.round(current.prob * 1_000_000);
    },
  };
}
