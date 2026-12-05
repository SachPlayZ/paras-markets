import type { PredictionOrder, Strategy } from "@paras/db";
import { DomainError } from "../domain/errors";
import { MIN_LIVE_YES_ORDER_MICRO_USD, SHARE_SCALE, yesPositionValueMicroUsd } from "../domain/yes";
import type { LiveYesOrders, Ports, UnsignedJupiterTx } from "../ports";

/** Strategies a YES order may still be bought for. */
const BUYABLE: readonly Strategy["status"][] = ["ARMED", "EXECUTING", "OPEN"];
/** Orders that hold (or may hold) a Jupiter position. */
/**
 * How long an unsigned build (or an order Jupiter still has no history of) stays
 * usable: a Solana blockhash lives about 60-90s, so after this it cannot land.
 */
export const YES_BUILD_TTL_MS = 2 * 60_000;
const HOLDING: readonly PredictionOrder["status"][] = ["filled", "partial"];

/**
 * The Live YES Leg (BRIEF 5.5): Paras builds Jupiter transactions, the user's
 * wallet signs them. Nothing here signs, and the Keeper never calls it. A
 * failure only ever fails the YES order, never the Strategy (Q26); there is no
 * auto-claim (Jupiter keepers claim unclaimed winners after 24h).
 */
export function createLiveYes(ports: Ports, ownStrategy: (id: string, wallet: string) => Promise<Strategy>) {
  const { store, clock } = ports;

  function liveOrders(): LiveYesOrders {
    if (ports.mode !== "live") throw new DomainError("NOT_LIVE_MODE", "YES orders are signed by the user in Live mode only");
    if (!ports.liveYes) throw new DomainError("JUPITER_NOT_CONFIGURED", "Jupiter order building is not configured on this server");
    return ports.liveYes;
  }

  async function failureActivity(s: Strategy, error: string, extra: Record<string, unknown> = {}) {
    await store.recordActivity({
      strategyId: s.id,
      wallet: s.wallet,
      mode: s.mode,
      type: "YES_LEG_FAILED",
      payload: { error, usdMicroUsd: s.yesMicroUsd?.toString() ?? null, ...extra },
      at: clock.now(),
    });
  }

  /** Build the unsigned buy transaction for the Strategy's YES Leg amount. */
  async function buildYesOrder(strategyId: string, wallet: string) {
    const orders = liveOrders();
    const s = await ownStrategy(strategyId, wallet);
    if (!BUYABLE.includes(s.status))
      throw new DomainError("STRATEGY_NOT_ACTIVE", `Strategy ${s.id} is ${s.status}`, { id: s.id, status: s.status });
    if (s.yesMicroUsd === null) throw new DomainError("YES_NO_AMOUNT", "Strategy has no YES Leg amount", { id: s.id });
    assertMinOrder(s.yesMicroUsd);

    const all = await store.getPredictionOrders(s.id);
    const existing = all.find((o) => !["pending", "failed"].includes(o.status));
    if (existing)
      throw new DomainError("YES_ORDER_EXISTS", "Strategy already has a YES order", { orderId: existing.id, status: existing.status });

    // An unsigned build still inside its blockhash window may be in the user's wallet right now: hand it back.
    const live = all.find(
      (o) => o.status === "pending" && o.unsignedBuild && clock.now().getTime() - o.createdAt.getTime() < YES_BUILD_TTL_MS,
    );
    if (live) return { orderId: live.id, strategyId: s.id, ...buildView(live) };

    const market = await ports.oddsFor(s).getMarketSnapshot(s.marketId);
    const price = market.buyYesPriceMicroUsd;
    if (price === null || price <= 0n)
      throw new DomainError("INVALID_MARKET_PRICE", `Market ${s.marketId} has no usable YES buy price`, { marketId: s.marketId });

    let built;
    try {
      built = await orders.buildBuy({ wallet, marketId: s.marketId, depositMicroUsd: s.yesMicroUsd });
    } catch (err) {
      await failureActivity(s, err instanceof Error ? err.message : String(err));
      throw err;
    }

    // Shares are our estimate at the quoted buy price; Jupiter's own `contracts` is kept verbatim in the payload.
    const shares = (s.yesMicroUsd * SHARE_SCALE) / price;
    const order = await store.insertPendingYesOrder({
      unsignedBuild: {
        transaction: built.transaction,
        txMeta: built.txMeta,
        orderPubkey: built.orderPubkey,
        positionPubkey: built.positionPubkey,
        contracts: built.contracts,
      },
      strategyId: s.id,
      mode: s.mode,
      jupiterOrderId: built.orderPubkey,
      jupiterPositionId: built.positionPubkey,
      shares,
      avgPriceMicroUsd: price,
      at: clock.now(),
    });
    return { orderId: order.id, strategyId: s.id, ...buildView(order) };
  }

  /** The response body for a stored unsigned build. */
  function buildView(order: PredictionOrder) {
    return { ...order.unsignedBuild, shares: order.shares, avgPriceMicroUsd: order.avgPriceMicroUsd };
  }

  /**
   * Record the signature the user submitted and poll Jupiter once. Idempotent:
   * the client calls it again until the order is filled or failed. A status
   * read failure leaves the order as it was (it is retried on the next call).
   */
  async function confirmYesOrder(orderId: string, wallet: string, signature: string) {
    const orders = liveOrders();
    const found = await store.getPredictionOrder(orderId);
    const s = found ? await ownStrategy(found.strategyId, wallet).catch(() => null) : null;
    if (!found || !s || found.mode !== ports.mode)
      throw new DomainError("YES_ORDER_NOT_FOUND", `YES order ${orderId} not found`, { orderId });
    if (found.txSignature !== null && found.txSignature !== signature)
      throw new DomainError("YES_ORDER_SIGNATURE_CONFLICT", "A different signature is already recorded for this order", { orderId });

    // First writer wins: a concurrent confirm with another signature gets the conflict.
    let order = await store.recordYesSignature(orderId, signature);
    if (!order) {
      order = (await store.getPredictionOrder(orderId)) ?? found;
      if (order.txSignature !== null && order.txSignature !== signature)
        throw new DomainError("YES_ORDER_SIGNATURE_CONFLICT", "A different signature is already recorded for this order", { orderId });
    }
    if (order.jupiterOrderId && ["submitted", "partial"].includes(order.status)) {
      let status;
      try {
        status = await orders.orderStatus(order.jupiterOrderId);
      } catch {
        status = "pending" as const;
      }
      if (status === "filled") order = (await fillOrder(order, s)) ?? (await store.getPredictionOrder(orderId)) ?? order;
      else if (status === "partiallyfilled") order = (await store.advanceYesOrder(orderId, "partial")) ?? order;
      else if (status === "failed" || (status === "pending" && expired(order))) {
        // Jupiter reports failure, or still has no history once the blockhash can no longer land: free the slot.
        const failed = await store.advanceYesOrder(orderId, "failed");
        if (failed)
          await failureActivity(s, status === "failed" ? "Jupiter order failed" : "Order expired before Jupiter saw it", {
            orderId,
            txSignature: signature,
          });
        order = failed ?? order;
      }
    }
    return { order };
  }

  const expired = (o: PredictionOrder) => clock.now().getTime() - o.createdAt.getTime() >= YES_BUILD_TTL_MS;

  async function fillOrder(order: PredictionOrder, s: Strategy) {
    const markPrice = (await ports.oddsFor(s).getMarketSnapshot(s.marketId).catch(() => null))?.sellYesPriceMicroUsd ?? order.avgPriceMicroUsd;
    return store.fillYesOrder({
      orderId: order.id,
      wallet: s.wallet,
      at: clock.now(),
      payload: {
        usdMicroUsd: s.yesMicroUsd?.toString() ?? null,
        shares: order.shares.toString(),
        avgPriceMicroUsd: order.avgPriceMicroUsd.toString(),
        markPriceMicroUsd: markPrice.toString(),
        markValueMicroUsd: yesPositionValueMicroUsd(order.shares, markPrice).toString(),
        jupiterOrderId: order.jupiterOrderId,
        txSignature: order.txSignature,
      },
    });
  }

  /** The Strategy's order holding a Jupiter position, for close and claim. */
  async function holdingOrder(strategyId: string, wallet: string, statuses: readonly PredictionOrder["status"][]) {
    const orders = liveOrders();
    const s = await ownStrategy(strategyId, wallet);
    const order = (await store.getPredictionOrders(s.id))
      .filter((o) => statuses.includes(o.status) && o.jupiterPositionId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!order) throw new DomainError("YES_NO_POSITION", "Strategy has no YES position", { id: s.id });
    return { orders, order, positionPubkey: order.jupiterPositionId!, wallet: s.wallet };
  }

  /** Unsigned close of the YES position (before resolution). The user signs it. */
  async function closeYes(strategyId: string, wallet: string): Promise<UnsignedJupiterTx & { orderId: string; positionPubkey: string }> {
    const h = await holdingOrder(strategyId, wallet, HOLDING);
    const tx = await h.orders.buildClose({ positionPubkey: h.positionPubkey });
    return { ...tx, orderId: h.order.id, positionPubkey: h.positionPubkey };
  }

  /** Unsigned claim of winnings once the Market settled. The user signs it; Paras never claims for them. */
  async function claimYes(strategyId: string, wallet: string): Promise<UnsignedJupiterTx & { orderId: string; positionPubkey: string }> {
    const h = await holdingOrder(strategyId, wallet, [...HOLDING, "settled"]);
    const tx = await h.orders.buildClaim({ wallet: h.wallet, positionPubkey: h.positionPubkey });
    return { ...tx, orderId: h.order.id, positionPubkey: h.positionPubkey };
  }

  return { buildYesOrder, confirmYesOrder, closeYes, claimYes };
}

/** Jupiter rejects orders under $5: refuse them before calling it. */
export function assertMinOrder(usdMicroUsd: bigint): void {
  if (usdMicroUsd < MIN_LIVE_YES_ORDER_MICRO_USD)
    throw new DomainError("YES_BELOW_MIN_ORDER", "Minimum order is $5", {
      yesMicroUsd: usdMicroUsd.toString(),
      minMicroUsd: MIN_LIVE_YES_ORDER_MICRO_USD.toString(),
    });
}
