import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, ne } from "drizzle-orm";
import {
  activity,
  authNonces,
  executions,
  oddsSnapshots,
  paperPositions,
  phoenixAccounts,
  predictionOrders,
  strategies,
  TERMINAL_STATUSES,
  telegramLinks,
  users,
  type Db,
  type Mode,
  type NewStrategy,
  type PhoenixAccount,
  type Strategy,
  type StrategyStatus,
} from "@paras/db";
import type { PerpFill } from "./ports";

export type Store = ReturnType<typeof createDrizzleStore>;
export type NewPaperPosition = typeof paperPositions.$inferInsert;
export type NewPhoenixAccount = typeof phoenixAccounts.$inferInsert;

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

    /** Record a YES Leg fill: its order and its paper position, atomically. */
    /** Order, YES position and YES_OPENED activity in one transaction. */
    async recordYesFill(input: {
      strategyId: string;
      wallet: string;
      mode: Mode;
      payload: Record<string, unknown>;
      shares: bigint;
      avgPriceMicroUsd: bigint;
      jupiterOrderId: string | null;
      txSignature: string | null;
      at: Date;
    }) {
      return db.transaction(async (tx) => {
        const [order] = await tx
          .insert(predictionOrders)
          .values({
            strategyId: input.strategyId,
            mode: input.mode,
            jupiterOrderId: input.jupiterOrderId,
            txSignature: input.txSignature,
            shares: input.shares,
            avgPriceMicroUsd: input.avgPriceMicroUsd,
            status: "filled",
            createdAt: input.at,
          })
          .returning();
        await tx.insert(paperPositions).values({
          strategyId: input.strategyId,
          mode: input.mode,
          kind: "yes",
          side: "long",
          size: input.shares,
          entryPriceMicroUsd: input.avgPriceMicroUsd,
          status: "open",
          openedAt: input.at,
        });
        await tx.insert(activity).values({
          strategyId: input.strategyId,
          wallet: input.wallet,
          mode: input.mode,
          type: "YES_OPENED",
          payload: input.payload,
          ts: input.at,
        });
        return order!;
      });
    },

    getPredictionOrders: (strategyId: string) =>
      db.select().from(predictionOrders).where(eq(predictionOrders.strategyId, strategyId)),

    getPredictionOrder: async (id: string) =>
      (await db.select().from(predictionOrders).where(eq(predictionOrders.id, id)))[0] ?? null,

    /**
     * Live YES order awaiting the user's signature. Any older unsigned order of the
     * Strategy is superseded (failed) in the same transaction.
     */
    async insertPendingYesOrder(input: {
      strategyId: string;
      mode: Mode;
      jupiterOrderId: string;
      jupiterPositionId: string;
      unsignedBuild: Record<string, unknown>;
      shares: bigint;
      avgPriceMicroUsd: bigint;
      at: Date;
    }) {
      return db.transaction(async (tx) => {
        await tx
          .update(predictionOrders)
          .set({ status: "failed" })
          .where(
            and(
              eq(predictionOrders.strategyId, input.strategyId),
              eq(predictionOrders.status, "pending"),
              isNull(predictionOrders.txSignature),
            ),
          );
        const [order] = await tx
          .insert(predictionOrders)
          .values({
            strategyId: input.strategyId,
            mode: input.mode,
            jupiterOrderId: input.jupiterOrderId,
            jupiterPositionId: input.jupiterPositionId,
            unsignedBuild: input.unsignedBuild,
            shares: input.shares,
            avgPriceMicroUsd: input.avgPriceMicroUsd,
            status: "pending",
            createdAt: input.at,
          })
          .returning();
        return order!;
      });
    },

    /**
     * Record the user's submission signature on an unfilled order that has none yet.
     * Null when it already has one (the first writer wins), or left that state.
     */
    async recordYesSignature(orderId: string, txSignature: string) {
      const [order] = await db
        .update(predictionOrders)
        .set({ txSignature, status: "submitted" })
        .where(
          and(
            eq(predictionOrders.id, orderId),
            isNull(predictionOrders.txSignature),
            inArray(predictionOrders.status, ["pending", "submitted"]),
          ),
        )
        .returning();
      return order ?? null;
    },

    /** Move an unfilled Live YES order to `partial` or `failed`; null if it was no longer unfilled. */
    async advanceYesOrder(orderId: string, status: "partial" | "failed") {
      const [order] = await db
        .update(predictionOrders)
        .set({ status })
        .where(and(eq(predictionOrders.id, orderId), inArray(predictionOrders.status, ["pending", "submitted", "partial"])))
        .returning();
      return order ?? null;
    },

    /**
     * A Live YES order filled: order, YES position and YES_OPENED activity in one
     * transaction. The conditional update is the claim, so concurrent confirms write once.
     */
    async fillYesOrder(input: {
      orderId: string;
      wallet: string;
      payload: Record<string, unknown>;
      at: Date;
    }) {
      return db.transaction(async (tx) => {
        const [order] = await tx
          .update(predictionOrders)
          .set({ status: "filled" })
          .where(
            and(eq(predictionOrders.id, input.orderId), inArray(predictionOrders.status, ["pending", "submitted", "partial"])),
          )
          .returning();
        if (!order) return null;
        await tx.insert(paperPositions).values({
          strategyId: order.strategyId,
          mode: order.mode,
          kind: "yes",
          side: "long",
          size: order.shares,
          entryPriceMicroUsd: order.avgPriceMicroUsd,
          status: "open",
          openedAt: input.at,
        });
        await tx.insert(activity).values({
          strategyId: order.strategyId,
          wallet: input.wallet,
          mode: order.mode,
          type: "YES_OPENED",
          payload: input.payload,
          ts: input.at,
        });
        return order;
      });
    },

    /**
     * Every open YES Leg in this Mode, whatever the Perp Leg's status. Returns
     * the Strategy too so the keeper can resolve its Market.
     */
    listOpenYesPositions: (mode: Mode) =>
      db
        .select({ strategy: strategies, position: paperPositions })
        .from(paperPositions)
        .innerJoin(strategies, eq(paperPositions.strategyId, strategies.id))
        .where(
          and(
            eq(paperPositions.mode, mode),
            eq(paperPositions.kind, "yes"),
            eq(paperPositions.status, "open"),
          ),
        ),

    /**
     * Settle one YES Leg. The conditional update on `status = 'open'` is the
     * claim: concurrent keeper ticks race on it and exactly one writes.
     */
    async settleYesPosition(input: {
      strategyId: string;
      wallet: string;
      mode: Mode;
      payload: Record<string, unknown>;
      at: Date;
    }): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [position] = await tx
          .update(paperPositions)
          .set({ status: "closed", closedAt: input.at })
          .where(
            and(
              eq(paperPositions.strategyId, input.strategyId),
              eq(paperPositions.kind, "yes"),
              eq(paperPositions.status, "open"),
            ),
          )
          .returning();
        if (!position) return false;
        await tx
          .update(predictionOrders)
          .set({ status: "settled" })
          .where(and(eq(predictionOrders.strategyId, input.strategyId), eq(predictionOrders.status, "filled")));
        await tx.insert(activity).values({
          strategyId: input.strategyId,
          wallet: input.wallet,
          mode: input.mode,
          type: "YES_SETTLED",
          payload: input.payload,
          ts: input.at,
        });
        return true;
      });
    },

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

    /** A wallet's Strategies in one Mode, newest first. */
    listStrategies: (wallet: string, mode: Mode) =>
      db
        .select()
        .from(strategies)
        .where(and(eq(strategies.wallet, wallet), eq(strategies.mode, mode)))
        .orderBy(desc(strategies.createdAt)),

    /** A wallet's activity in one Mode, newest first, optionally for one Strategy. */
    listWalletActivity: (wallet: string, mode: Mode, strategyId?: string) =>
      db
        .select()
        .from(activity)
        .where(
          and(
            eq(activity.wallet, wallet),
            eq(activity.mode, mode),
            strategyId ? eq(activity.strategyId, strategyId) : undefined,
          ),
        )
        .orderBy(desc(activity.ts), desc(activity.id))
        .limit(500),

    /**
     * Issue a pending Telegram link token. Any earlier pending token for the
     * wallet is dropped: only the latest deep link can bind a chat.
     */
    async insertTelegramLink(input: { wallet: string; linkToken: string; expiresAt: Date }, at: Date) {
      await db.transaction(async (tx) => {
        await tx.insert(users).values({ wallet: input.wallet }).onConflictDoNothing();
        // Only unclaimed tokens expire; a claimed link outlives its token.
        await tx
          .delete(telegramLinks)
          .where(and(lt(telegramLinks.expiresAt, at), isNull(telegramLinks.linkedAt)));
        await tx
          .delete(telegramLinks)
          .where(and(eq(telegramLinks.wallet, input.wallet), isNull(telegramLinks.linkedAt)));
        await tx.insert(telegramLinks).values({ ...input, createdAt: at });
      });
    },

    /**
     * One-use claim: bind `chat_id` to the token's wallet only while the token
     * is unclaimed and unexpired. Concurrent `/start` updates race on the WHERE.
     */
    async claimTelegramLink(linkToken: string, chatId: string, at: Date): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(telegramLinks)
          .set({ chatId, linkedAt: at })
          .where(
            and(
              eq(telegramLinks.linkToken, linkToken),
              isNull(telegramLinks.linkedAt),
              gt(telegramLinks.expiresAt, at),
            ),
          )
          .returning();
        if (!row) return false;
        // A chat belongs to one wallet: drop its earlier link instead of duplicating alerts.
        await tx
          .delete(telegramLinks)
          .where(and(eq(telegramLinks.chatId, chatId), ne(telegramLinks.linkToken, linkToken)));
        return true;
      });
    },

    /** Every chat linked to a wallet (one alert goes to each). */
    async listTelegramChats(wallet: string): Promise<string[]> {
      const rows = await db
        .select({ chatId: telegramLinks.chatId })
        .from(telegramLinks)
        .where(and(eq(telegramLinks.wallet, wallet), isNotNull(telegramLinks.chatId)));
      return [...new Set(rows.map((r) => r.chatId!))];
    },

    getPhoenixAccount: async (strategyId: string) =>
      (await db.select().from(phoenixAccounts).where(eq(phoenixAccounts.strategyId, strategyId)))[0] ?? null,

    /** Sub-account indexes a wallet's Strategies already hold (pda index 0). */
    async listSubaccountIndexes(wallet: string): Promise<number[]> {
      const rows = await db
        .select({ i: phoenixAccounts.subaccountIndex })
        .from(phoenixAccounts)
        .where(and(eq(phoenixAccounts.wallet, wallet), eq(phoenixAccounts.traderPdaIndex, 0)));
      return rows.map((r) => r.i);
    },

    /**
     * Reserve a sub-account for a Strategy. Null when the Strategy already has a
     * row or the index was just taken by a concurrent arm: the caller re-reads
     * and re-allocates.
     */
    async insertPhoenixAccount(a: NewPhoenixAccount, at: Date): Promise<PhoenixAccount | null> {
      const [row] = await db
        .insert(phoenixAccounts)
        .values({ ...a, createdAt: at })
        .onConflictDoNothing()
        .returning();
      return row ?? null;
    },

    /** Record who holds position authority and since when (null `at` clears the Keeper delegation time). */
    async setDelegation(strategyId: string, delegatedTo: string | null, delegatedAt: Date | null) {
      await db.update(phoenixAccounts).set({ delegatedTo, delegatedAt }).where(eq(phoenixAccounts.strategyId, strategyId));
    },

    /**
     * Sub-accounts of ended Strategies the Keeper has not yet looked at: not flagged
     * "Withdraw to main" and not seen empty. Oldest first.
     */
    async listUncheckedTerminalAccounts(mode: Mode): Promise<{ strategy: Strategy; account: PhoenixAccount }[]> {
      const rows = await db
        .select({ strategy: strategies, account: phoenixAccounts })
        .from(phoenixAccounts)
        .innerJoin(strategies, eq(strategies.id, phoenixAccounts.strategyId))
        .where(
          and(
            eq(strategies.mode, mode),
            inArray(strategies.status, [...TERMINAL_STATUSES]),
            isNull(phoenixAccounts.withdrawNeededAt),
            isNull(phoenixAccounts.sweptAt),
          ),
        )
        .orderBy(asc(strategies.updatedAt));
      return rows;
    },

    /**
     * Flag a Sub-account "Withdraw to main" once, with its activity row. False when
     * already flagged or swept, so concurrent ticks record it exactly once.
     */
    async flagWithdrawNeeded(strategyId: string, at: Date, payload: Record<string, unknown>): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(phoenixAccounts)
          .set({ withdrawNeededAt: at })
          .where(
            and(
              eq(phoenixAccounts.strategyId, strategyId),
              isNull(phoenixAccounts.withdrawNeededAt),
              isNull(phoenixAccounts.sweptAt),
            ),
          )
          .returning();
        if (!row) return false;
        const [s] = await tx.select().from(strategies).where(eq(strategies.id, strategyId));
        await tx
          .insert(activity)
          .values({ strategyId, wallet: row.wallet, mode: s!.mode, type: "WITHDRAW_TO_MAIN_NEEDED", payload, ts: at });
        return true;
      });
    },

    /**
     * The Sub-account was seen empty: clear the flag and stop checking it. With
     * `activityPayload` also records WITHDRAWN_TO_MAIN (the user swept it). False when already swept.
     */
    async markSwept(strategyId: string, at: Date, activityPayload?: Record<string, unknown>): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(phoenixAccounts)
          .set({ sweptAt: at, withdrawNeededAt: null })
          .where(and(eq(phoenixAccounts.strategyId, strategyId), isNull(phoenixAccounts.sweptAt)))
          .returning();
        if (!row) return false;
        if (activityPayload) {
          const [s] = await tx.select().from(strategies).where(eq(strategies.id, strategyId));
          await tx
            .insert(activity)
            .values({ strategyId, wallet: row.wallet, mode: s!.mode, type: "WITHDRAWN_TO_MAIN", payload: activityPayload, ts: at });
        }
        return true;
      });
    },

    /** Issue a nonce, dropping expired ones so unanswered challenges don't pile up. */
    async insertAuthNonce(n: { nonce: string; wallet: string; message: string; expiresAt: Date }, at: Date) {
      await db.delete(authNonces).where(lt(authNonces.expiresAt, at));
      await db.insert(authNonces).values(n);
    },

    getAuthNonce: async (nonce: string) =>
      (await db.select().from(authNonces).where(eq(authNonces.nonce, nonce)))[0] ?? null,

    /** One-use claim on an unexpired nonce; registers the wallet as a user. False if already used or expired. */
    async consumeAuthNonce(nonce: string, at: Date): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(authNonces)
          .set({ usedAt: at })
          .where(and(eq(authNonces.nonce, nonce), isNull(authNonces.usedAt), gt(authNonces.expiresAt, at)))
          .returning();
        if (!row) return false;
        await tx.insert(users).values({ wallet: row.wallet }).onConflictDoNothing();
        return true;
      });
    },
  };
}
