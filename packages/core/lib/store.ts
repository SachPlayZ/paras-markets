import { and, asc, count, eq, inArray } from "drizzle-orm";
import {
  activity,
  executions,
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
    ): Promise<Strategy | null> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(strategies)
          .set({ status: to, updatedAt: at })
          .where(and(eq(strategies.id, id), eq(strategies.status, from)))
          .returning();
        if (!row) return null;
        await tx
          .insert(activity)
          .values({ strategyId: id, wallet: row.wallet, mode: row.mode, type: to, payload: { from, ...payload }, ts: at });
        return row;
      });
    },

    async setConfirmations(id: string, n: number) {
      await db.update(strategies).set({ confirmationsSeen: n }).where(eq(strategies.id, id));
    },

    getStrategy: async (id: string) => (await db.select().from(strategies).where(eq(strategies.id, id)))[0] ?? null,

    listArmed: (mode: Mode) =>
      db
        .select()
        .from(strategies)
        .where(and(eq(strategies.mode, mode), eq(strategies.status, "ARMED"))),

    countArmed: async (mode: Mode) =>
      (
        await db
          .select({ n: count() })
          .from(strategies)
          .where(and(eq(strategies.mode, mode), eq(strategies.status, "ARMED")))
      )[0]!.n,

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

    /** One executions row per Strategy; the unique constraint rejects a second. */
    async startExecution(strategyId: string, mode: Mode) {
      await db.insert(executions).values({ strategyId, mode, attempts: 1 });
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

    async recordExecutionError(strategyId: string, error: string) {
      await db.update(executions).set({ lastError: error }).where(eq(executions.strategyId, strategyId));
    },

    getExecution: async (strategyId: string) =>
      (await db.select().from(executions).where(eq(executions.strategyId, strategyId)))[0] ?? null,

    async insertPaperPosition(p: NewPaperPosition) {
      await db.insert(paperPositions).values(p);
    },

    getPaperPositions: (strategyId: string) =>
      db.select().from(paperPositions).where(eq(paperPositions.strategyId, strategyId)),

    listActivity: (strategyId: string) =>
      db.select().from(activity).where(eq(activity.strategyId, strategyId)).orderBy(asc(activity.ts), asc(activity.id)),
  };
}
