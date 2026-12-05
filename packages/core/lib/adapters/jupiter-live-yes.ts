import { z } from "zod";
import { DomainError, UpstreamError } from "../domain/errors";
import { MIN_LIVE_YES_ORDER_MICRO_USD } from "../domain/yes";
import type { BuiltYesOrder, LiveYesOrders, UnsignedJupiterTx, YesOrderStatus } from "../ports";
import { HttpError, httpClient, type HttpOptions } from "./http";

/** USDC mint: the deposit currency of a Live YES order. */
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface JupiterLiveYesOptions extends HttpOptions {
  /** JUPITER_API_KEY, sent as `x-api-key`. Server only: never reaches the browser. */
  apiKey: string;
}

const txMetaSchema = z.object({ blockhash: z.string(), lastValidBlockHeight: z.number() });

const orderResponseSchema = z.object({
  transaction: z.string().min(1),
  txMeta: txMetaSchema.nullish(),
  order: z.object({
    orderPubkey: z.string().min(1),
    positionPubkey: z.string().min(1),
    contracts: z.union([z.string(), z.number()]).nullish(),
  }),
});

// OPEN-Q: DELETE /positions/{id} response shape is undocumented (docs/VERIFIED.md).
// We assume `{ transaction }` (base64, like the order and claim routes) and validate loosely.
const txResponseSchema = z.object({ transaction: z.string().min(1), txMeta: txMetaSchema.nullish() });

// OPEN-Q: the status body shape is undocumented; accept `{ status }` or `{ order: { status } }`.
const statusResponseSchema = z.union([
  z.object({ status: z.string() }).transform((b) => b.status),
  z.object({ order: z.object({ status: z.string() }) }).transform((b) => b.order.status),
]);

const STATUSES: Record<string, YesOrderStatus> = {
  created: "created",
  partiallyfilled: "partiallyfilled",
  filled: "filled",
  failed: "failed",
};

/** Jupiter's error text, whatever field it is in. */
function errorText(err: HttpError): string {
  const b = err.body;
  if (typeof b === "string") return b;
  if (b && typeof b === "object") {
    const o = b as Record<string, unknown>;
    for (const k of ["message", "error", "detail"]) if (typeof o[k] === "string") return o[k];
  }
  return "";
}

const toUnsigned = (r: z.infer<typeof txResponseSchema>): UnsignedJupiterTx => ({
  transaction: r.transaction,
  txMeta: r.txMeta ?? null,
});

/**
 * Jupiter Prediction write API for the Live YES Leg. Builds unsigned
 * transactions only; the user's wallet signs, and nothing here ever holds a key
 * other than the Jupiter API key.
 */
export function createJupiterLiveYesOrders(o: JupiterLiveYesOptions): LiveYesOrders {
  const { requestJson } = httpClient(o, { "x-api-key": o.apiKey });
  const seg = encodeURIComponent;
  return guarded(raw());

  /** Any failure not already a DomainError becomes the typed UpstreamError (the API's 502). */
  function guarded(inner: LiveYesOrders): LiveYesOrders {
    const wrap =
      <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
      async (...a: A): Promise<R> => {
        try {
          return await fn(...a);
        } catch (err) {
          throw err instanceof DomainError || err instanceof UpstreamError ? err : new UpstreamError(err);
        }
      };
    return {
      buildBuy: wrap(inner.buildBuy),
      orderStatus: wrap(inner.orderStatus),
      buildClose: wrap(inner.buildClose),
      buildClaim: wrap(inner.buildClaim),
    };
  }

  function raw(): LiveYesOrders {
  return {
    async buildBuy({ wallet, marketId, depositMicroUsd }) {
      // Backstop: callers check this first, before any network call.
      if (depositMicroUsd < MIN_LIVE_YES_ORDER_MICRO_USD)
        throw new DomainError("YES_BELOW_MIN_ORDER", "Minimum order is $5", { minMicroUsd: MIN_LIVE_YES_ORDER_MICRO_USD.toString() });
      try {
        const r = await requestJson(
          "POST",
          "/orders",
          "jupiter.orders.create",
          orderResponseSchema,
          { ownerPubkey: wallet, marketId, isYes: true, isBuy: true, depositAmount: depositMicroUsd.toString(), depositMint: USDC_MINT },
          { marketId },
        );
        const built: BuiltYesOrder = {
          ...toUnsigned(r),
          orderPubkey: r.order.orderPubkey,
          positionPubkey: r.order.positionPubkey,
          contracts: r.order.contracts == null ? null : String(r.order.contracts),
        };
        return built;
      } catch (err) {
        if (err instanceof HttpError && err.status === 400 && /minimum order/i.test(errorText(err)))
          throw new DomainError("YES_BELOW_MIN_ORDER", "Minimum order is $5", { minMicroUsd: MIN_LIVE_YES_ORDER_MICRO_USD.toString() });
        throw err;
      }
    },

    async orderStatus(orderPubkey) {
      try {
        const status = await requestJson("GET", `/orders/status/${seg(orderPubkey)}`, "jupiter.orders.status", statusResponseSchema);
        // An unknown word is treated as still pending rather than a failure.
        return STATUSES[status.toLowerCase()] ?? "pending";
      } catch (err) {
        // Right after submit Jupiter may answer "no order history found".
        if (err instanceof HttpError && (err.status === 404 || /no order history/i.test(errorText(err)))) return "pending";
        throw err;
      }
    },

    async buildClose({ positionPubkey }) {
      return toUnsigned(
        await requestJson("DELETE", `/positions/${seg(positionPubkey)}`, "jupiter.positions.close", txResponseSchema),
      );
    },

    async buildClaim({ wallet, positionPubkey }) {
      try {
        return toUnsigned(
          await requestJson(
            "POST",
            `/positions/${seg(positionPubkey)}/claim`,
            "jupiter.positions.claim",
            txResponseSchema,
            { ownerPubkey: wallet },
          ),
        );
      } catch (err) {
        if (err instanceof HttpError && err.status === 400 && /not settled/i.test(errorText(err)))
          throw new DomainError("YES_NOT_SETTLED", "Market not settled yet: nothing to claim");
        throw err;
      }
    },
  };
  }
}
