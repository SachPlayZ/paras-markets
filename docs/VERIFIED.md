# VERIFIED.md

Answers to BRIEF.md **VERIFY** items. Source: `@ellipsis-labs/rise@0.13.0` source/d.ts, docs.phoenix.trade, live curl. Checked 5 Dec 2026.

Legend: ✅ confirmed (code/docs/live) · ❓ unclear (needs mainnet smoke test)

## Phoenix (Rise SDK)

| Item | Status | Answer |
|---|---|---|
| Runs under Node 22 | ✅ | `dist/` has no `Bun.*` / `bun:` usage; `import('@ellipsis-labs/rise')` loads on Node 22.22.2. Install with `--ignore-scripts` if building from source. |
| Live mark price route | ✅ | `GET /v1/market/{symbol}/mark-price` (public) → `{ markPrice: { price, slot } }`, where `price` is a decimal USD number (56.94), not micro-USD — convert at the edge. Also `GET /v1/market/{symbol}/stats/latest`, `GET /v1/markets/stats/latest`. Stream: `client.streams` `markPrice` channel. |
| 24h volume per market | ✅ | `/exchange/markets` has no volume field; `GET /v1/markets/stats/latest` returns `{ markets: [{ symbol, day_volume_usd, ... }] }` for all markets in one public request. |
| Maintenance risk factor | ✅ | `riskFactors.maintenanceBps` (5000 on SOL/BTC) is relative to **initial margin**: maintenance margin = initial margin × 50%, initial margin = notional / leverage-tier max (docs.phoenix.trade margin-math). SOL 25x → maintenance 2% of notional. |
| Lot decimals | ✅ | `baseLotsDecimals` may be negative for micro-priced markets (PUMP, kBONK, kSHIB = -2). |
| `getTraderStateSnapshot` auth | ✅ | No auth. `GET /v1/trader/state/{authority}?traderPdaIndex=`. |
| `DelegateTrader` semantics | ✅ | Signer `traderWallet`; sets single `newPositionAuthority` on one trader account (set, not append). |
| Revoke delegation | ❓ | No dedicated revoke ix. Re-call `DelegateTrader` with own wallet as authority — not confirmed on-chain. |
| Delegate can withdraw | ❓ | Withdraw ixs signed by trader wallet per docs/changelog; delegate likely trade-only. Not proven. |
| One key delegated by many traders | ❓ | Authority stored per trader account; SDK shows no 1:1 constraint. |
| Isolated sub-account | ✅ | `traderSubaccountIndex > 0` (0 = cross); `max_positions = 1`. Fund via deposit to cross → `TransferCollateral` to child; sweep back with `TransferCollateralChildToParent`. `assetId` = market id (SOL = 0). |
| Direct USDC deposit to isolated | ❓ | `DepositFunds` accepts subaccount index; not documented. Use cross → transfer. |
| Fee payer for delegated order | ❓ | Tx builder chooses payer; `traderWallet` readonly. Delegate not required as payer. |
| Reduce-only on delegated orders | ✅ (packet) / ❓ (on-chain) | IOC packet `orderFlags`, `OrderFlags.ReduceOnly = 128`. |
| Register from India | ❓ | Smoke test. |
| `placeMarketOrderDelegated` signer set on mainnet | ❓ | Smoke test. |

## Jupiter Prediction

| Item | Status | Answer |
|---|---|---|
| `POST /orders` body | ❓ | TODO |
| Minimum order size | ❓ | TODO |
| Single Event / Market reads | ✅ | `GET /events/{eventId}` and `GET /markets/{marketId}` are public, no key, and return the object directly (the list route wraps `{ data, pagination }`). Recorded in `fixtures/api/jupiter/`. |
| Market `result` values | ✅ | Lowercase `"yes"` / `"no"`, `null` while unresolved (checked live 5 Dec 2026 on closed economics markets). |
| YES price units | ✅ | `pricing.buyYesPriceUsd` / `sellYesPriceUsd` are integer micro-USD (968000 = $0.968); Probability in ppm is numerically the same, so mean = `(buy + sell) / 2`. |
| Event list + tabs | ✅ | `GET /events?provider=polymarket&category=…&includeMarkets=true&start=0&end=50` → `{ data, pagination }`; range capped at 100; returned in `volume24hr` order (observed), re-sorted locally anyway. `volume24hr` is a micro-USD decimal string; `metadata.closeTime` ISO. Tabs from `GET /events/categories?provider=polymarket` → `{ data: [{ category, eventCount }] }`. Recorded in `fixtures/api/jupiter/events-*.json`. |
