import { z } from "zod";
import { ODDS_SOURCES, SIDES, TRIGGER_TYPES } from "@paras/db";
import { DomainError, UpstreamError, type DomainErrorCode } from "../domain/errors";
import type { Clock, EventCatalog } from "../ports";
import type { Store } from "../store";
import { AuthError, type Auth } from "./auth";
import type { Paras } from "./paras";
import type { Onboarding } from "./onboarding";
import { createTelegramLinker } from "./telegram";
import { solscanTxUrl } from "../domain/solscan";

/** Event tab shown first (BRIEF Q32). */
export const DEFAULT_EVENT_CATEGORY = "economics";

/** A JSON-ready HTTP answer; `session` is set only by sign-in, for the caller to store as a cookie. */
export interface ApiResponse {
  status: number;
  body: unknown;
  session?: { token: string; expiresAt: Date };
}

/** Session token from the cookie, or undefined when signed out. */
export type SessionToken = string | undefined | null;

/** A probability Trigger's threshold is 1–99% (BRIEF §7). */
const MIN_THRESHOLD_PPM = 10_000;
const MAX_THRESHOLD_PPM = 990_000;

const microUsd = z.string().regex(/^\d{1,15}$/, "integer micro-USD string").transform(BigInt);
const uuid = z.uuid();

const challengeSchema = z.object({ wallet: z.string().min(1).max(64) }).strict();
const signInSchema = z.object({ message: z.string().min(1).max(2000), signature: z.string().min(1).max(128) }).strict();
const eventsQuerySchema = z.object({ category: z.string().min(1).max(64).default(DEFAULT_EVENT_CATEGORY) });
const eventIdSchema = z.string().regex(/^[\w-]{1,100}$/);
const activityQuerySchema = z.object({ strategyId: uuid.optional() });
const strategyRefSchema = z.object({ strategyId: uuid }).strict();
/** A base58 Solana transaction signature (64 bytes). */
const signatureSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/, "base58 transaction signature");
const withdrawSyncSchema = z.object({ strategyId: uuid, signature: signatureSchema.optional() }).strict();
const registerSendSchema = z
  .object({ recentBlockhash: z.string().min(1).max(64), signedTransaction: z.string().min(1).max(4000) })
  .strict();
const confirmBodySchema = z.object({ orderId: uuid, signature: signatureSchema }).strict();

export const createStrategySchema = z
  .object({
    thesis: z.string().max(500).optional(),
    eventId: z.string().min(1).max(100),
    marketId: z.string().min(1).max(100),
    triggerType: z.enum(TRIGGER_TYPES),
    thresholdPpm: z.number().int().min(0).max(1_000_000),
    symbol: z.string().min(1).max(32),
    side: z.enum(SIDES),
    marginMicroUsd: microUsd,
    leverage: z.number().int(),
    slippageBps: z.number().int().min(0).optional(),
    autoClose: z.boolean().optional(),
    yesMicroUsd: microUsd.optional(),
    oddsSource: z.enum(ODDS_SOURCES).default("live"),
    replayFile: z.string().regex(/^[\w-]+\.json$/).optional(),
    expiresAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).optional(),
  })
  .strict()
  .refine(
    (b) => !b.triggerType.startsWith("PROB_") || (b.thresholdPpm >= MIN_THRESHOLD_PPM && b.thresholdPpm <= MAX_THRESHOLD_PPM),
    { message: "Probability threshold must be 1–99%", path: ["thresholdPpm"] },
  );

const STATUS_BY_CODE: Partial<Record<DomainErrorCode, number>> = {
  STRATEGY_NOT_FOUND: 404,
  STRATEGY_NOT_ARMED: 409,
  STRATEGY_NOT_OPEN: 409,
  TELEGRAM_NOT_CONFIGURED: 503,
  LIVE_NOT_CONFIGURED: 503,
  REFERRAL_NOT_CONFIGURED: 503,
  NOT_LIVE_MODE: 409,
  TRADER_NOT_ACTIVATED: 409,
  SUBACCOUNTS_EXHAUSTED: 409,
  PHOENIX_ACCOUNT_NOT_FOUND: 404,
  ALREADY_ARMED_ON_CHAIN: 409,
  JUPITER_NOT_CONFIGURED: 503,
  STRATEGY_NOT_ACTIVE: 409,
  YES_ORDER_EXISTS: 409,
  YES_ORDER_NOT_FOUND: 404,
  YES_ORDER_SIGNATURE_CONFLICT: 409,
  YES_NO_POSITION: 409,
  YES_NOT_SETTLED: 409,
  STRATEGY_STILL_ACTIVE: 409,
  NOTHING_TO_WITHDRAW: 409,
};

/** bigint → decimal string, Date → ISO string, recursively, so the body JSON-encodes losslessly. */
export function toJson(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(toJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  return v;
}

/**
 * The web API as plain functions: validate input, resolve the session, call a
 * core command, map the outcome to a status and JSON body. Next.js routes only
 * move bytes and cookies in and out of these.
 */
export interface TelegramApiDeps {
  store: Store;
  clock: Clock;
  /** Bot username without the leading @ (TELEGRAM_BOT_USERNAME). */
  botUsername: string;
}

export function createApi(deps: {
  paras: Paras;
  auth: Auth;
  events: EventCatalog;
  /** Omit when Telegram is not configured: the link route then answers 503. */
  telegram?: TelegramApiDeps;
  /** Omit when Live onboarding is not configured: the setup routes then answer 503. */
  onboarding?: Onboarding;
  log?: (err: unknown) => void;
}) {
  const { paras, auth, events } = deps;

  async function run(fn: () => Promise<ApiResponse>): Promise<ApiResponse> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof z.ZodError)
        return { status: 400, body: { error: "INVALID_INPUT", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } };
      if (err instanceof AuthError) return { status: 401, body: { error: "UNAUTHORIZED", message: err.message } };
      if (err instanceof DomainError)
        return { status: STATUS_BY_CODE[err.code] ?? 400, body: { error: err.code, message: err.message, details: err.details } };
      deps.log?.(err);
      return err instanceof UpstreamError
        ? { status: 502, body: { error: "UPSTREAM_UNAVAILABLE" } }
        : { status: 500, body: { error: "INTERNAL" } };
    }
  }

  /** Event reads hit Jupiter: a failure there is a 502, not our 500. */
  const upstream = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (err) {
      throw new UpstreamError(err);
    }
  };

  const live = (): Onboarding => {
    if (!deps.onboarding) throw new DomainError("LIVE_NOT_CONFIGURED", "Live onboarding is not configured on this server");
    return deps.onboarding;
  };

  const ok = (body: unknown, status = 200): ApiResponse => ({ status, body: toJson(body) });

  /** Runs fn for the signed-in wallet; 401 without a valid session. */
  const authed = (token: SessionToken, fn: (wallet: string) => Promise<ApiResponse>) =>
    run(async () => {
      const wallet = auth.session(token);
      if (!wallet) throw new AuthError("Sign in first");
      return fn(wallet);
    });

  return {
    /** The signed-in wallet, or null. */
    me: (token: SessionToken) => ok({ wallet: auth.session(token) }),

    challenge: (body: unknown) => run(async () => ok(await auth.challenge(challengeSchema.parse(body).wallet))),

    signIn: (body: unknown) =>
      run(async () => {
        const { wallet, token, expiresAt } = await auth.signIn(signInSchema.parse(body));
        return { ...ok({ wallet, expiresAt }), session: { token, expiresAt } };
      }),

    categories: () =>
      run(async () => ok({ categories: await upstream(events.listCategories), defaultCategory: DEFAULT_EVENT_CATEGORY })),

    events: (query: unknown) =>
      run(async () => {
        const { category } = eventsQuerySchema.parse(query);
        // Only real tabs reach Jupiter (and the cache).
        if (!(await upstream(events.listCategories)).includes(category))
          throw new z.ZodError([{ code: "custom", path: ["category"], message: `Unknown category ${category}`, input: category }]);
        return ok({ events: await upstream(() => events.listEvents(category)) });
      }),

    event: (eventId: unknown) =>
      run(async () => {
        const id = eventIdSchema.parse(eventId);
        return ok({ event: await upstream(() => events.getEvent(id)) });
      }),

    createStrategy: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => ok({ strategy: await paras.armStrategy({ ...createStrategySchema.parse(body), wallet }) }, 201)),

    strategies: (token: SessionToken) => authed(token, async (wallet) => ok({ strategies: await paras.listStrategies(wallet) })),

    cancelStrategy: (token: SessionToken, id: unknown) =>
      authed(token, async (wallet) => ok({ strategy: await paras.cancelStrategy(uuid.parse(id), wallet) })),

    closePerp: (token: SessionToken, id: unknown) =>
      authed(token, async (wallet) => ok({ strategy: await paras.closePerp(uuid.parse(id), wallet) })),

    /** Build the unsigned Live YES buy transaction (JUPITER_API_KEY stays on the server). */
    buildYesOrder: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { strategyId } = strategyRefSchema.parse(body);
        return ok(await paras.buildYesOrder(strategyId, wallet), 201);
      }),

    /** Record the user's signature on a YES order and poll its status once; call again until filled. */
    confirmYesOrder: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { orderId, signature } = confirmBodySchema.parse(body);
        return ok(await paras.confirmYesOrder(orderId, wallet, signature));
      }),

    /** Unsigned close of the YES position, for the user to sign. */
    closeYes: (token: SessionToken, id: unknown) =>
      authed(token, async (wallet) => {
        const strategyId = uuid.parse(id);
        return ok(await paras.closeYes(strategyId, wallet));
      }),

    /** Unsigned claim of YES winnings, for the user to sign. Paras never claims on its own. */
    claimYes: (token: SessionToken, id: unknown) =>
      authed(token, async (wallet) => {
        const strategyId = uuid.parse(id);
        return ok(await paras.claimYes(strategyId, wallet));
      }),

    activity: (token: SessionToken, query: unknown) =>
      authed(token, async (wallet) => {
        const rows = await paras.listActivity(wallet, activityQuerySchema.parse(query).strategyId);
        // Solscan links are built here, from the signature stored in the payload.
        return ok({ activity: rows.map((r) => ({ ...r, solscanUrl: solscanTxUrl(r.payload.txSignature) })) });
      }),

    /** Unsigned register + referral-activation tx for the signed-in wallet (once per wallet). */
    setupRegister: (token: SessionToken) =>
      authed(token, async (wallet) => ok(await live().registerTx(wallet))),

    /** Submit the user-signed register tx; Phoenix co-signs and sends it. */
    setupRegisterSend: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const signed = registerSendSchema.parse(body);
        return ok(await live().sendRegister(wallet, signed));
      }),

    /** Allocate the Strategy Sub-account and return its unsigned arm tx(s). */
    setupArmTx: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { strategyId } = strategyRefSchema.parse(body);
        return ok(await live().armTx(wallet, strategyId));
      }),

    /** Unsigned tx re-delegating the Strategy Sub-account to the wallet itself. */
    setupRevoke: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { strategyId } = strategyRefSchema.parse(body);
        return ok(await live().revokeTx(wallet, strategyId));
      }),

    /** Unsigned "Withdraw to main" (Sub-account to cross) for the user's own ended Strategy. */
    setupWithdrawTx: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { strategyId } = strategyRefSchema.parse(body);
        return ok(await live().withdrawTx(wallet, strategyId));
      }),

    /** After signing the sweep: read the chain and clear the "Withdraw to main" flag once empty. */
    setupWithdrawSync: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { strategyId, signature } = withdrawSyncSchema.parse(body);
        return ok(await live().syncWithdraw(wallet, strategyId, signature));
      }),

    /** After signing: read the chain and record who holds position authority. */
    setupSync: (token: SessionToken, body: unknown) =>
      authed(token, async (wallet) => {
        const { strategyId } = strategyRefSchema.parse(body);
        return ok({ account: await live().syncDelegation(wallet, strategyId) });
      }),

    /** Issue a one-time Telegram link deep link for the signed-in wallet. */
    telegramLink: (token: SessionToken) =>
      authed(token, async (wallet) => {
        if (!deps.telegram)
          throw new DomainError("TELEGRAM_NOT_CONFIGURED", "Telegram linking is not configured on this server");
        const link = await createTelegramLinker(deps.telegram).link(wallet);
        return ok({ link }, 201);
      }),
  };
}

export type Api = ReturnType<typeof createApi>;
