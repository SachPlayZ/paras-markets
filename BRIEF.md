# BRIEF.md — Paras

> **Status:** open questions resolved 5 Dec 2026 (see §13, `GLOSSARY.md`, `docs/adr/`). Where this brief and an ADR disagree, the ADR wins.
>
> Build brief for coding agents. Read fully before writing code. Anything marked **VERIFY** is not yet confirmed — confirm it against the live API/SDK before relying on it, and record the answer in `docs/VERIFIED.md`. All open questions are resolved (§13); if a new one arises, don't invent an answer — ask, and leave a `// OPEN-Q` comment meanwhile.

---

## 1. What Paras is

**One line:** Paras lets a trader turn a belief about a real-world event into an automatic perp trade — "If the Fed cuts, go long SOL" — using live prediction-market odds as the trigger.

**How it works:**
1. User picks a prediction market (e.g. *Fed Decision in December?* on Jupiter Prediction).
2. User writes a **thesis**: outcome to watch + probability threshold + the perp trade to open when it's crossed.
3. Optionally, user buys a small **YES position** immediately (the cheap, early leg).
4. A **keeper** watches the odds. When the trigger condition holds, it opens the perp position on **Phoenix** from a **delegated, isolated sub-account** that only holds the margin the user put in.
5. A dashboard shows event odds, trigger line, prediction position, and perp position together.

**Pitch:** "Trade the event, not the candle." The prediction market is the *signal*; the perp is the *exposure*. Both are on Solana, so one keeper reads one and trades the other within seconds, with the user's risk capped to the sub-account.

**Hackathon:** Solana Foundation — Perps and Prediction Markets Hackathon, main track only (not the pm-AMM bounty).
- Submissions close **Tue 8 Dec 2026, 4:00pm ET** (= Wed 9 Dec, 02:30 IST). Target submitting by **Tue 8 Dec, 20:00 IST**.
- Judged by World, Phoenix, Solflare on: real user + problem, working end-to-end demo, clear reason it's on Solana, execution quality.
- Submission needs a GitHub repo + live demo URL + video (≤3 min).

---

## 2. Modes: `paper` and `live`

Neither Phoenix perps nor Jupiter Prediction has a devnet. Therefore:

| | `paper` (default) | `live` |
|---|---|---|
| Market data (odds, perp prices) | **Live mainnet, read-only** | Live mainnet |
| Prediction leg (YES buy) | **Simulated** (paper fill at live `buyYesPriceUsd`) | Real Jupiter order, signed by user's wallet |
| Perp leg | **Simulated** (paper fill at live Phoenix price + taker fee + slippage) | Real Phoenix order, signed by keeper as delegated position authority |
| Wallet | Connected for identity only; network shown as "Paper" | Solana mainnet |
| Funds at risk | None | Only the isolated sub-account margin |
| Odds source options | Live Jupiter **or** Replay (scripted path, for demos) | Live Jupiter only |

Rules:
- Modes were renamed from `testnet`/`mainnet` (Q28): paper mode reads **live mainnet data**, so "testnet" was misleading. Both modes are on Solana mainnet; only execution differs.
- Mode is set by `NEXT_PUBLIC_PARAS_MODE` / `PARAS_MODE` (`paper` | `live`) **and** a UI toggle in the header. The toggle is only shown if `PARAS_ALLOW_LIVE=true`.
- Every strategy, execution and position row stores its `mode`. Paper and live data never mix in queries or UI.
- Switching to live in the UI requires a confirmation modal ("Real funds. Max margin per strategy: $X.").
- Paper UI shows a persistent **PAPER** badge; live shows **LIVE** in red.
- Replay odds source is **disabled** in live mode (hard error if configured).
- All mode-dependent behaviour goes through the adapter interfaces in §5. No `if (mode === ...)` scattered in business logic — only in the adapter factory.

---

## 3. Verified facts (as of 5 Dec 2026)

Use these exactly. Re-check if something fails.

### 3.1 Phoenix perps (Ellipsis Labs)
- SDK: `@ellipsis-labs/rise` **v0.13.0** (npm). ESM (`"type": "module"`). `package.json` declares `engines.bun >= 1.4.4` — **VERIFY** it runs under Node 22; if not, run the keeper with Bun.
- Do **not** use `@ellipsis-labs/phoenix-sdk` or `@jup-ag/phoenix-sdk` (legacy spot).
- Uses `@solana/kit` types (`Address`, etc.), not `@solana/web3.js`.
- API base: `https://perp-api.phoenix.trade`. WebSocket: `wss://perp-api.phoenix.trade/v1/ws`. Docs index: `https://docs.phoenix.trade/llms.txt`.
- `GET /exchange/markets` works publicly (no auth) and returns 115 markets. (`/v1/markets` → 404.)
- **SOL market:** `symbol: "SOL"`, `marketPubkey: 71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2`, `baseLotsDecimals: 2` (1 lot = 0.01 SOL), `tickSize: 100`, `takerFee: 0.00035`, `makerFee: 0.00005`, max leverage 25.
- **BTC market:** `symbol: "BTC"`, `marketPubkey: AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7`, `baseLotsDecimals: 4` (1 lot = 0.0001 BTC), max leverage 40.
- SDK entry: `createPhoenixClient(config)` → `client.api`, `client.pda`, `client.auth`, `client.streams`, `client.exchange`, `client.orderPackets`, `client.ixs`, `client.rpc`.
- Trader state: `client.api.traders.getTraderStateSnapshot(authority, { traderPdaIndex })` → every sub-account with optional `margin` / `marginError`.
- Liquidation price: Hawkeye view helper `buildHawkeyeViewLiquidationPriceIx` (returns `liquidationPriceTicks`).
- Onboarding without referral: `POST /v1/exchange/build-register-ixs` → build tx locally → sign with fee payer → `POST /v1/exchange/send-register-ixs` (Phoenix co-signs, simulates, submits). `pda_index` and `subaccount_index` must be `0`. Trader authority need not sign.
- Isolated sub-account: `allocateIsolatedSubaccount(client, authority, pdaIndex, assetId)` → `{ index, address, needsRegistration }`.
- **Delegation:**
  - `buildDelegateTrader({ traderWallet, traderPdaIndex, traderSubaccountIndex, newPositionAuthority })` — user signs; sets keeper as position authority on that sub-account.
  - `placeMarketOrderDelegated(client, { authority, positionAuthority, traderWallet?, permissionAccount?, symbol, orderPacket }, { traderPdaIndex, traderSubaccountIndex, commitment })` — keeper signs as `positionAuthority`.
  - Order packet type: `ImmediateOrCancelOrderPacket` (build via `client.orderPackets`).
  - SDK also has escrow permissions (`delegatedKey`, `expiresAtTimestamp`, `allowedSignerActions`) — **not used in v1**.
- TP/SL trigger orders exist in the SDK (`conditionalOrders.ts`) — stretch goal only.
- **VERIFY:** see `docs/VERIFIED.md`. Resolved: Node 22 works; mark price `GET /v1/market/{symbol}/mark-price`; `getTraderStateSnapshot` needs no auth; isolated sub-accounts hold max 1 position, funded cross → `TransferCollateral`. Localnet smoke (#10, `scripts/localnet-smoke`) settled the rest: the Keeper signs and pays for orders alone, revoke works, a delegate **cannot** sweep or withdraw, and reduce-only holds. **Mainnet is gated**: onboarding needs Phoenix referral activation.

### 3.2 Jupiter Prediction API
- Base: `https://api.jup.ag/prediction/v1`. Beta, may break.
- Reads (`GET /events`, filters `category`, `provider`, `includeMarkets=true`) answered **without** an API key from India. Writes need `x-api-key` (from Jupiter Portal). The user has confirmed **orders can be placed from India**.
- `POST /orders` returns a **base64 unsigned transaction**; the user's wallet signs and submits; Jupiter's keepers fill. Also: list orders, order status, `GET` positions, close position(s), claim winnings.
- Providers: `polymarket` (default), `bisonfi` (Jupiter Forecast short BTC up/down; uses `POST /execute`), `kalshi` (legacy, new buys rejected). **Use `polymarket` only in v1.**
- Response shape: `{ data: Event[], pagination }`.
  - `Event`: `eventId`, `isActive`, `isLive`, `category`, `subcategory`, `tags[]`, `metadata { slug, title, series, eventId, imageUrl, subtitle, closeTime }`, `volumeUsd`, `volume24hr`, `beginAt`, `closeCondition`, `rulesPdf`, `markets[]`, `sportsMarketGroups[]`.
  - `Market`: `provider`, `marketId`, `status`, `result`, `marketResultPubkey`, `title`, `openTime`, `closeTime` (unix s), `rulesPrimary`, `rulesSecondary`, `resolveAt`, `pricing { buyYesPriceUsd, sellYesPriceUsd, buyNoPriceUsd, sellNoPriceUsd, volume }`, `outcomes`, `marketOptions`, `conditionId`, `clobTokenIds`.
  - **All USD figures are micro-USD (×1e6).** `buyYesPriceUsd: 965000` = $0.965 = 96.5%.
- **Demo event:** "Fed Decision in December?" — `eventId: POLY-770450`, `closeTime: 2026-12-09T23:59:00Z`, 5 bracket markets (e.g. `POLY-3215008` "25 bps increase"). FOMC statement Dec 8–9 2026.
- **VERIFY:** `POST /orders` request body fields; minimum order size; whether the 5-minute BTC `bisonfi` markets are worth adding later.

### 3.3 Not used
- DFlow (Kalshi) — API unreachable from the user's machine; dropped.
- pm-AMM — not entering that bounty; do not integrate.

---

## 4. Tech stack (decided)

- **Monorepo:** pnpm workspaces.
  - `apps/web` — Next.js 15 (App Router), TypeScript strict, Tailwind, shadcn/ui.
  - `apps/keeper` — long-running Node 22 worker (Bun fallback, see §3.1).
  - `packages/core` — shared types, adapters, sizing math, trigger evaluation, state machine. No framework code.
  - `packages/db` — Drizzle ORM schema + migrations.
- **DB:** Postgres (Neon) via Drizzle. Web and keeper share it.
- **Wallet:** Solana Wallet Adapter with Solflare and Phantom. App must work inside Solflare's and Phantom's in-app browsers (judging partner Solflare).
- **Solana libs:** `@solana/kit` (matches Rise). Use `@solana/web3.js` only where the wallet adapter forces it; convert at the edge.
- **Validation:** zod for all API inputs and all external API responses.
- **Tests:** Vitest.
- **Hosting:** web + all `/api/*` on Vercel; keeper + Telegram bot + `/health` on a VM (EC2 or similar, systemd/pm2); DB on Neon shared by both.

---

## 5. Modules (`packages/core`)

### 5.1 `config`
- Loads and zod-validates env (§10). Exposes `mode`, `allowLive`, caps, poll interval, and the odds source.

### 5.2 `odds` — interface `OddsSource`
```ts
interface OddsSource {
  getEvent(eventId: string): Promise<EventSnapshot>;          // markets + prices
  getMarketProbability(marketId: string): Promise<Probability>; // 0..1, see rule below
}
```
- `JupiterOddsSource` — live reads; caches 10s.
- `ReplayOddsSource` (paper only) — reads a JSON path file `{ marketId, points: [{ tOffsetSec, prob }] }` from `fixtures/replays/` and plays it from strategy arm time.
- **Probability rule:** `prob = (buyYesPriceUsd + sellYesPriceUsd) / 2 / 1e6`. If either is null or 0, use the other. If both are missing, return `null` (the trigger does not fire).

### 5.3 `perp-price` — interface `PerpPriceSource`
- `PhoenixPriceSource` — live mark for a symbol via `GET /v1/market/{symbol}/mark-price` (or `client.streams` `markPrice`). Used in both modes.
- `PhoenixMarketCatalog` — all **active** Phoenix markets from `/exchange/markets` (cached): symbol, `baseLotsDecimals`, fees, max leverage, risk factors, 24h volume. Any active symbol is allowed (Q17).

### 5.4 `perp-exec` — interface `PerpExecutor`
```ts
interface PerpExecutor {
  openMarket(p: { strategyId; symbol: string; side: "long" | "short"; baseLots: bigint; slippageBps: number }): Promise<PerpFill>;
  close(p: { strategyId; symbol }): Promise<PerpFill>;   // reduce-only IOC
  getPosition(p: { strategyId; symbol }): Promise<PerpPosition | null>;
}
```
- `SimPerpExecutor` — fill price = live mid ± (slippageBps/2) against the trader; fee = notional × `takerFee`; records a paper position; mark-to-market from `PerpPriceSource`; simulated liquidation when equity ≤ maintenance (use the market's `riskFactors.maintenanceBps`).
- `PhoenixPerpExecutor` — Keeper-signed `placeMarketOrderDelegated` on the Strategy Sub-account (ADR-0002); close = reduce-only IOC (`OrderFlags.ReduceOnly`); position read via `getTraderStateSnapshot`.
- **Fills (Q25):** partial fill ≥ 1 lot → accept, OPEN at filled size, activity note. Zero fill → failed attempt (3 attempts, 5s backoff, then FAILED).

### 5.5 `prediction-exec` — interface `PredictionExecutor`
- `SimPredictionExecutor` — paper YES buy at `buyYesPriceUsd`; shares = usd / price; mark at `sellYesPriceUsd`; auto-settles at $1/$0 on market `result`.
- `JupiterPredictionExecutor` — builds the order via the Next.js API route (holds `JUPITER_API_KEY`), returns the unsigned tx to the browser, the user signs, then it records the signature and polls order status. **Never** signed by the keeper. On resolution the dashboard shows "Claim winnings" (user-signed; no auto-claim, Q18b). A failed YES order does **not** block arming (Q26).
- Implemented as the user-signed `LiveYesOrders` port (#13): on Live, arming does not buy YES; the user orders afterwards via `/api/prediction/order`.

### 5.6 `sizing`
- Inputs: `marginUsd`, `leverage`, `price`, the market's `baseLotsDecimals`.
- `baseLots = floor(marginUsd × leverage / price × 10^baseLotsDecimals)`.
- Reject if `baseLots < 1` with error `ORDER_BELOW_MIN_LOT` (show the minimum margin needed).
- Pure functions, 100% unit-tested.

### 5.7 `trigger`
- Trigger types (v1):
  - `PROB_ABOVE` — prob ≥ threshold.
  - `PROB_BELOW` — prob ≤ threshold.
  - `RESOLVED_YES` — market `result` = yes.
  - `RESOLVED_NO` — market `result` = no (Q31).
- **Level, not crossing (Q29):** if the condition already holds at arm time, it fires after the confirmations; the builder warns "will fire on next check".
- **Debounce:** the condition must hold for `PARAS_TRIGGER_CONFIRMATIONS` consecutive polls (default 2) before firing.
- If prob is `null`, reset the confirmation count.
- Fires at most once per strategy.

### 5.8 `strategy` — state machine
```
DRAFT → (setup done) → ARMED → (trigger) → EXECUTING → OPEN → (user closes) → CLOSED
ARMED → CANCELLED (user) | EXPIRED (market closeTime passed, no trigger; RESOLVED_* triggers instead wait for the result, then EXPIRE if it doesn't match)
EXECUTING → FAILED (after 3 attempts, 5s backoff)
OPEN → CLOSED (user close, or Auto-close: reason RESOLVED)
OPEN → LIQUIDATED (detected from position read)
```
- **Auto-close (Q18):** per-Strategy toggle `auto_close`, default on. When the watched Market gets a result (YES or NO), the Keeper closes an OPEN Perp Leg with a reduce-only IOC. Forced off (hidden) for `RESOLVED_*` triggers (Q30).
- **Live end-of-life sweep (ADR-0002):** on CLOSED / CANCELLED / EXPIRED / FAILED / LIQUIDATED, the Keeper sweeps the Strategy Sub-account to cross (`TransferCollateralChildToParent`) if a delegate may; otherwise the dashboard shows a user-signed "Withdraw to main".
- Every transition writes an `activity` row.
- Executions are idempotent: one `executions` row per strategy with a unique constraint; the keeper claims a strategy with `UPDATE … WHERE status='ARMED' RETURNING` before acting.

### 5.9 `risk` (hard caps, enforced server-side)
- Max leverage: min(5x, market max) (both modes).
- Live max margin per strategy: `PARAS_LIVE_MAX_MARGIN_USD` (default 20).
- Live max open strategies per wallet: 3.
- Symbols: any active Phoenix market (default `SOL`). Strategy snapshots lot decimals and fees at arm time.
- Paper mode has no paper balance; each Strategy just reserves its stated margin (Q27).
- Slippage default 100 bps, max 300.
- Global kill switch: `PARAS_KEEPER_ENABLED=false` stops all executions; the UI shows "Keeper paused".

---

## 6. Keeper (`apps/keeper`)
- Loop every `PARAS_POLL_INTERVAL_MS` (default 15000): load ARMED strategies for the current mode → batch-fetch odds per event → evaluate triggers → execute the fired ones.
- Also each loop: refresh OPEN positions (mark-to-market, liquidation detection), Auto-close on resolution, expire strategies, sweep ended Live Strategy Sub-accounts.
- Respect Jupiter rate limits: one events request per event per loop. Cache.
- Live signing: **one global Keeper keypair** (`KEEPER_SECRET_KEY`, VM only) delegated by all users (ADR-0001). Paras sponsors its SOL fees.
- **Telegram bot (Q19)** runs in the keeper process (long polling). Linking: user clicks "Connect Telegram" → `t.me/<bot>?start=<one-time token>` → bot binds `chat_id` to wallet. Alerts (per wallet, per mode): trigger fired + perp opened (Solscan link), FAILED, auto-closed, LIQUIDATED, EXPIRED.
- Structured JSON logs; every external call logs latency and outcome.
- Health endpoint `GET /health` → `{ mode, enabled, lastLoopAt, armedCount }`.

---

## 7. Web app (`apps/web`) — screens

1. **Landing / connect** — one-line pitch, connect wallet, mode badge, "How it works" in 3 steps.
2. **Events** — Jupiter events (polymarket only), tabs built from API categories (default `economics`), sorted by `volume24hr`. Card: title, close time, top markets with % probability. Click → event detail with all markets + rules text.
3. **Strategy builder** (from a market):
   - Thesis text (free text, optional, shown on the dashboard).
   - Trigger: type, threshold slider (1–99%), current prob shown live.
   - Perp: symbol (any active Phoenix market; **Related Symbols** suggested from a static category→symbol map + title matching, Q13c), side, margin USD, leverage (1–min(5, market max)), slippage, Auto-close toggle. Live preview: size, notional, est. fee, est. liquidation price, "min margin for 1 lot".
   - Optional YES leg: USD amount, current price, shares.
   - Summary + "Arm strategy".
4. **Live onboarding + arm** (live only):

   a) First time per wallet: register a Phoenix trader (`build-register-ixs` → `send-register-ixs`).
   b) Every Live arm, one user-signed tx (2 if it doesn't fit): allocate + register the Strategy Sub-account → deposit USDC to cross → `TransferCollateral` to the sub-account → `DelegateTrader` to the Keeper.
   c) "Revoke keeper": user re-signs `DelegateTrader` with own wallet as authority (hide if the smoke test shows it fails).
   Each step shows status and the tx link (Solscan).
5. **Dashboard** — one card per strategy: thesis, odds chart (last 24h) with trigger line, status pill, perp position (size, entry, mark, PnL, liq price), YES position (shares, avg, mark, PnL), actions (Cancel / Close perp / Close YES / Claim winnings / Withdraw to main), "Market resolved" notice.
6. **Activity** — chronological log of all transitions and txs, filterable by strategy.
7. **Demo controls** (paper only, hidden behind `?demo=1`): choose Replay vs Live odds per strategy; "Speed ×10" for replay. Clearly labelled **DEMO REPLAY** on any chart using it.

API routes (Next.js, all zod-validated): `GET /api/events`, `GET /api/events/:id`, `POST /api/strategies`, `GET /api/strategies`, `POST /api/strategies/:id/cancel`, `POST /api/strategies/:id/close-perp`, `POST /api/prediction/order` (returns unsigned tx), `POST /api/prediction/order/confirm`, `POST /api/setup/*` (register, arm-tx, revoke), `POST /api/telegram/link`, `GET /api/activity`.

Auth: Sign-In With Solana (message signature) → httpOnly session cookie. All writes are scoped to the signed-in wallet.

---

## 8. Data model (`packages/db`)

- `users` — `wallet` (pk), `created_at`.
- `phoenix_accounts` — one per Live Strategy: `strategy_id` (unique), `wallet`, `trader_pda_index`, `symbol`, `subaccount_index` (>0), `delegated_to` (Keeper pubkey), `delegated_at`, `swept_at`. (No `keeper_keys` table — ADR-0001.)
- `telegram_links` — `wallet`, `chat_id`, `link_token`, `linked_at`.
- `strategies` — `id`, `wallet`, `mode`, `thesis`, `event_id`, `market_id`, `trigger_type`, `threshold`, `confirmations_seen`, `symbol`, `side`, `margin_usd`, `leverage`, `slippage_bps`, `base_lots`, `base_lots_decimals`, `taker_fee`, `auto_close`, `close_reason`, `yes_usd`, `odds_source` (`live`|`replay`), `replay_file`, `status`, `expires_at`, timestamps.
- `executions` — `strategy_id` (unique), `attempts`, `last_error`, `tx_signature`, `fill_price`, `fee_usd`, `executed_at`.
- `prediction_orders` — `strategy_id`, `mode`, `jupiter_order_id`, `tx_signature`, `shares`, `avg_price`, `status`.
- `paper_positions` — paper only: `strategy_id`, `kind` (`perp`|`yes`), size, entry, status.
- `odds_snapshots` — `market_id`, `ts`, `prob` (written by the keeper every loop; feeds the charts).
- `activity` — `id`, `strategy_id`, `wallet`, `mode`, `type`, `payload` (json), `ts`.

All money as integer micro-USD (`bigint`); lots as `bigint`; never floats in the DB.

---

## 9. Build order and acceptance

**Day 1 (Sat 5 Dec)**
1. Monorepo, env, DB schema, config.
2. `JupiterOddsSource`, `PhoenixPriceSource`, `sizing`, `trigger` + unit tests.
3. `scripts/mainnet-smoke.ts`: register (if needed) → isolated SOL sub-account → deposit $5 → delegate to the global Keeper key → Keeper places a 1-lot SOL long → reduce-only close → Keeper sweeps child→cross → Keeper attempts a withdraw (must fail) → user re-delegates to self (revoke). Write the results into `docs/VERIFIED.md`. **This decides whether live mode is real or stays simulated.**

**Day 2 (Sun)** — Sim executors, keeper loop, state machine, strategy API. Acceptance: a paper strategy on the Fed market with a replay path fires and shows a paper SOL long + paper YES position.

**Day 3 (Mon)** — Web screens 1–3, 5, 6; paper end-to-end in Solflare's in-app browser.

**Day 4 (Tue)** — Live executors + onboarding/arm flow + Telegram (if the smoke test passed), demo video, README, submit by 20:00 IST.

**Done means:**
- [ ] Paper: create → arm → trigger (replay) → paper perp + paper YES → close, all visible in the dashboard and activity log.
- [ ] Paper with live odds works (no replay).
- [ ] Live: at least one real delegated Phoenix SOL order placed by the keeper and one real Jupiter YES order signed by the user, both with Solscan links (if the smoke test passed).
- [ ] Mode toggle works; data is isolated per mode.
- [ ] Unit tests pass for sizing, trigger, state machine.
- [ ] README: what it is, why Solana, architecture diagram, how to run both modes, what was built during the hackathon.

---

## 10. Environment variables

```
PARAS_MODE=paper                        # paper | live
NEXT_PUBLIC_PARAS_MODE=paper
PARAS_ALLOW_LIVE=false
PARAS_KEEPER_ENABLED=true
PARAS_POLL_INTERVAL_MS=15000
PARAS_TRIGGER_CONFIRMATIONS=2
PARAS_LIVE_MAX_MARGIN_USD=20
DATABASE_URL=
SOLANA_RPC_URL=                         # mainnet RPC (OrbitFlare free plan available for the hackathon)
PHOENIX_API_URL=https://perp-api.phoenix.trade
JUPITER_PREDICTION_API_URL=https://api.jup.ag/prediction/v1
JUPITER_API_KEY=                        # server only
KEEPER_SECRET_KEY=                      # global Keeper keypair, VM only (ADR-0001)
TELEGRAM_BOT_TOKEN=                     # VM only
TELEGRAM_BOT_USERNAME=                  # bot username without @, for t.me deep links
SESSION_SECRET=
```
Never commit `.env`. Ship `.env.example`.

---

## 11. Out of scope (do not build)
- Creating our own prediction markets, oracles or tokens.
- pm-AMM, DFlow, Kalshi, `bisonfi` markets.
- Liquidation Shield (perp → prediction hedge) — possible later feature.
- Multiple perp legs per strategy, limit orders, TP/SL (stretch only).
- Mobile native app; push/email notifications (Telegram is **in**, §6).
- Any AI/LLM features.

---

## 12. Demo script (video, ≤3 min)
1. Problem (15s): event traders watch odds, then scramble to trade the move.
2. Pick "Fed Decision in December?" → write thesis "If *25 bps cut* passes 75%, go 3x long SOL with $5".
3. Buy a small YES (real in live mode if available).
4. Arm → dashboard shows live odds vs the trigger line.
5. Trigger fires (live, or labelled replay) → keeper opens a delegated Phoenix long → Solscan link.
6. Why Solana (20s): odds and perps on one chain; the keeper acts within seconds; risk capped to an isolated, delegated sub-account.

---

## 13. Decisions (resolved 5 Dec 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Hosting | Vercel (web + API) + VM (keeper, Telegram bot) + Neon |
| 2 | Paper identity | Wallet connect + SIWS required |
| 3 | Symbols | Any active Phoenix market; SOL default |
| 4 | Keeper key | One global key (ADR-0001) |
| 5 | Keeper fees | Paras sponsors |
| 6 | YES Leg | Optional; failure doesn't block arming |
| 7 | Short | Allowed |
| 8 | Revoke | User re-delegates to self; smoke test confirms |
| 9 | Auto-close | Yes, per-Strategy toggle default on; off for `RESOLVED_*` |
| 10 | Telegram | In v1 |
| 11 | Branding | "Paras"; visuals deferred to UI phase (user supplies assets) |
| 12 | Built during hackathon | All of it |
| 13 | Markets | One Market per Strategy; browse any Event; Related Symbols suggested |
| 15 | Live close | Keeper, delegated reduce-only IOC |
| 16 | Funding | Cross deposit → transfer to Strategy Sub-account at arm |
| 17 | Symbol catalog | Live from `/exchange/markets`, cached |
| 18 | Resolution | Auto-close perp; paper YES auto-settles, live YES "Claim winnings" |
| 19 | Telegram link | Deep-link one-time token; alerts: fired/opened, FAILED, auto-closed, LIQUIDATED, EXPIRED |
| 21 | Sub-accounts | One isolated sub-account per Live Strategy (ADR-0002) |
| 22 | Arm | Margin moved at arm; 1–2 user signatures |
| 23 | Sweep | Keeper sweeps if allowed, else "Withdraw to main" |
| 24 | Expiry | At market `closeTime`; `RESOLVED_*` waits for result |
| 25 | Fills | Partial accepted; zero = failed attempt |
| 27 | Paper balance | None |
| 28 | Mode names | `paper` / `live` |
| 29 | Trigger semantics | Level, with "already true" warning |
| 31 | `RESOLVED_NO` | Added |
| 32 | Event tabs | From API categories, default economics, polymarket only |
