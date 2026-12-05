import { and, asc, count, eq, inArray, isNotNull } from "drizzle-orm";
import {
  activity,
  executions,
  oddsSnapshots,
  paperPositions,
  strategies,
  users,
  type Db,
  type Mode,
  type NewStrategy,
  type Strategy,
  type StrategyStatus,
} from "@paras/db";
import type { PerpFill } from "./ports";

export type Store = ReturnType<typeof createDrizzleStore>;
export type NewPaperPosition = typeof paperPositions.$inferInsert;

export function createDrizzleStore(db: Db) {
  return {
    /** Insert a Strategy as ARMED (DRAFT → ARMED) with its activity row. */
    async insertArmedStrategy(s: Omit<NewStrategy, "status">, at: Date): Promise<Strategy> {
      return db.transaction(async (tx) => {
        await tx.insert(users).values({ wallet: s.wallet }).onConflictDoNothing();
        const [row] = await tx
          .insert(strategies)
          .values({ ...s, status: "ARMED", armedAt: at, createdAt: at, updatedAt: at })
          .returning();
        await tx.insert(activity).values({
          strategyId: row!.id,
          wallet: row!.wallet,
          mode: row!.mode,
          type: "ARMED",
          payload: { from: "DRAFT" },
          ts: at,
        });
        return row!;
      });
    },

    /**
     * Conditional status change: only applies if the Strategy is still in `from`.
     * This is the claim primitive: concurrent callers race on the WHERE, one wins.
     * Returns the updated row, or null if another actor got there first.
     */
    async transition(
      id: string,
      from: StrategyStatus,
      to: StrategyStatus,
      at: Date,
      payload: Record<string, unknown> = {},
      set: Partial<Pick<Strategy, "closeReason">> = {},
    ): Promise<Strategy | null> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(strategies)
          .set({ ...set, status: to, updatedAt: at })
          .where(and(eq(strategies.id, id), eq(strategies.status, from)))
          .returning();
        if (!row) return null;
        await tx
          .insert(activity)
          .values({ strategyId: id, wallet: row.wallet, mode: row.mode, type: to, payload: { from, ...payload }, ts: at });
        return row;
      });
    },

    /** Only ARMED Strategies track confirmations; a tick that lost the claim must not write. */
    async setConfirmations(id: string, n: number) {
      await db
        .update(strategies)
        .set({ confirmationsSeen: n })
        .where(and(eq(strategies.id, id), eq(strategies.status, "ARMED")));
    },

    getStrategy: async (id: string) => (await db.select().from(strategies).where(eq(strategies.id, id)))[0] ?? null,

    listArmed: (mode: Mode) =>
      db
        .select()
        .from(strategies)
        .where(and(eq(strategies.mode, mode), eq(strategies.status, "ARMED"))),

    listExecuting: (mode: Mode) =>
      db
        .select()
        .from(strategies)
        .where(and(eq(strategies.mode, mode), eq(strategies.status, "EXECUTING"))),

    listOpen: (mode: Mode) =>
      db
        .select()
        .from(strategies)
        .where(and(eq(strategies.mode, mode), eq(strategies.status, "OPEN"))),

    /** Markets the Keeper records odds for each loop: Armed and Open Strategies. */
    listWatched: (mode: Mode) =>
      db
        .select()
        .from(strategies)
        .where(and(eq(strategies.mode, mode), inArray(strategies.status, ["ARMED", "OPEN"]))),

    /** One odds snapshot per watched Market per loop. */
    async insertOddsSnapshots(rows: { marketId: string; probPpm: number }[], at: Date) {
      if (rows.length === 0) return;
      await db.insert(oddsSnapshots).values(rows.map((r) => ({ ...r, ts: at })));
    },

    getOddsSnapshots: (marketId: string) =>
      db.select().from(oddsSnapshots).where(eq(oddsSnapshots.marketId, marketId)).orderBy(asc(oddsSnapshots.ts)),

    countArmed: async (mode: Mode) =>
      (
        await db
          .select({ n: count() })
          .from(strategies)
          .where(and(eq(strategies.mode, mode), eq(strategies.status, "ARMED")))
      )[0]!.n,

    /** An activity row for events that do not change status (e.g. a failed attempt). */
    async recordActivity(input: {
      strategyId: string;
      wallet: string;
      mode: Mode;
      type: string;
      payload?: Record<string, unknown>;
      at: Date;
    }) {
      const { at, payload = {}, ...rest } = input;
      await db.insert(activity).values({ ...rest, payload, ts: at });
    },

    /** Strategies still holding a slot for the live cap: ARMED, EXECUTING or OPEN. */
    countOpenStrategies: async (wallet: string, mode: Mode) =>
      (
        await db
          .select({ n: count() })
          .from(strategies)
          .where(
            and(
              eq(strategies.wallet, wallet),
              eq(strategies.mode, mode),
              inArray(strategies.status, ["ARMED", "EXECUTING", "OPEN"]),
            ),
          )
      )[0]!.n,

    /**
     * One executions row per Strategy; the unique constraint rejects a second.
     * `executedAt` is null while an attempt is in flight and is set when it ends
     * (fill or recorded failure), so an in-flight attempt is never retried.
     */
    async startExecution(strategyId: string, mode: Mode) {
      await db.insert(executions).values({ strategyId, mode, attempts: 1, executedAt: null });
    },

    /**
     * Optimistic retry claim: bump attempts only if the last attempt has ended
     * (executedAt set) and nobody else bumped it since we read `expectedAttempts`.
     * Concurrent keeper ticks read the same value; exactly one wins the WHERE.
     * Marks the new attempt in flight (executedAt null).
     */
    async claimExecutionRetry(strategyId: string, expectedAttempts: number) {
      const [row] = await db
        .update(executions)
        .set({ attempts: expectedAttempts + 1, executedAt: null })
        .where(
          and(
            eq(executions.strategyId, strategyId),
            eq(executions.attempts, expectedAttempts),
            isNotNull(executions.executedAt),
          ),
        )
        .returning();
      return row ?? null;
    },

    async recordFill(strategyId: string, fill: PerpFill, at: Date) {
      await db
        .update(executions)
        .set({
          filledBaseLots: fill.filledBaseLots,
          fillPriceMicroUsd: fill.priceMicroUsd,
          feeMicroUsd: fill.feeMicroUsd,
          txSignature: fill.txSignature,
          executedAt: at,
        })
        .where(eq(executions.strategyId, strategyId));
    },

    /** Record a failed attempt; `executedAt` marks it ended and starts the backoff. */
    async recordExecutionFailure(strategyId: string, error: string, at: Date) {
      await db.update(executions).set({ lastError: error, executedAt: at }).where(eq(executions.strategyId, strategyId));
    },

    getExecution: async (strategyId: string) =>
      (await db.select().from(executions).where(eq(executions.strategyId, strategyId)))[0] ?? null,

    async insertPaperPosition(p: NewPaperPosition) {
      await db.insert(paperPositions).values(p);
    },

    getPaperPositions: (strategyId: string) =>
      db.select().from(paperPositions).where(eq(paperPositions.strategyId, strategyId)),

    /** Close the Perp Leg's paper position; the executor has already flattened it. */
    async closePaperPosition(strategyId: string, at: Date) {
      await db
        .update(paperPositions)
        .set({ status: "closed", closedAt: at })
        .where(and(eq(paperPositions.strategyId, strategyId), eq(paperPositions.kind, "perp")));
    },

    listActivity: (strategyId: string) =>
      db.select().from(activity).where(eq(activity.strategyId, strategyId)).orderBy(asc(activity.ts), asc(activity.id)),
  };
}
