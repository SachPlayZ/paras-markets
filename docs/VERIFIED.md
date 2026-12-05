# VERIFIED.md

Answers to BRIEF.md **VERIFY** items. Source: `@ellipsis-labs/rise@0.13.0` source/d.ts, docs.phoenix.trade, live curl. Checked 5 Dec 2026.

Legend: ✅ confirmed (code/docs/live) · 🧪 confirmed on a local validator running the **mainnet Phoenix program and account snapshot** (`scripts/localnet-smoke`, no real funds) · 📄 docs only · ❓ unclear

Localnet smoke (5 Dec 2026, mainnet slot ~477677100, Agave 4.4.2): gated run 5/5, un-gated run 24/24 as expected. Signatures are local only, so there are no Solscan links. Caveats: the local copy needs `acknowledgedRestartSlot` zeroed to match its own restart sysvar, and the funded run clears the exchange `gated` bit. Orders fill against the snapshot order book.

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
| Revoke delegation | 🧪 | Re-calling `DelegateTrader` with the user's own wallet as `newPositionAuthority` works. The Keeper's next order fails with `IncorrectAuthority`. |
| Delegate can withdraw | 🧪 No | Keeper `WithdrawFunds` from cross or the Sub-account fails with `IncorrectAuthority`. Keeper `TransferCollateral` cross → Sub-account also fails with `IncorrectAuthority`. ADR-0001 holds. |
| One key delegated by many traders | 🧪 | Two wallets delegated their Sub-accounts to the same Keeper key, and the Keeper opened and closed a position for each. |
| Isolated sub-account | ✅🧪 | `traderSubaccountIndex > 0` (0 = cross); `max_positions = 1`. Fund via deposit to cross → `TransferCollateral` to child; sweep back with `TransferCollateralChildToParent`. `assetId` = market id (SOL = 0). |
| Delegate sweep child → cross | 🧪 No | Keeper `TransferCollateralChildToParent` fails with `IncorrectAuthority`. The user-signed sweep works. Use the ADR-0002 fallback: the user signs "Withdraw to main". |
| Direct USDC deposit to isolated | ❓ | `DepositFunds` accepts subaccount index; not documented. Use cross → transfer. |
| Fee payer for delegated order | 🧪 | The Keeper is the **only** signer and the fee payer. The trader wallet is read-only and does not sign. Use `placeMarketOrder({ authority: user, positionAuthority: keeper })`. |
| Reduce-only on delegated orders | 🧪 | Enforced on-chain. An oversized close is clamped to the position size (`Original order size: BaseLots(2), new order size: BaseLots(1)`). On a flat position it is rejected (`OrderReduceOnlyIncreaseExposure`) and never flips short. **Gotcha:** an IOC's `minBaseLotsToFill` defaults to the requested size, so a clamped close fails `OrderIocMinimumNotMet`. The Keeper must close with the exact position size, or set `minBaseUnitsToFill` to 1 lot. |
| Register from India | ❓ / 🧪 gating | On-chain `RegisterTrader` has no geo check and works for cross and isolated accounts. **Mainnet is `gated` (`exchangeStatus` 131)**, though. A fresh trader gets only `CAN_PLACE_LIMIT \| CAN_PLACE_MARKET`: deposit fails with `TraderCapabilityDenied` and orders are reduce-only (`OrderReduceOnlyViolation`). Onboarding needs Phoenix **referral activation**: `invite().activateReferral` with an authenticated session, or `activateReferralTx` for delegated onboarding. Untested: whether the activation API accepts India. |
| Delegated order signer set | 🧪 | Plain `PlaceMarketOrder` signed by the position authority works. `PlaceMarketOrderDelegated` is the separate permission-account path (TWAP/escrow), and Paras doesn't need it. |
| Live Perp executor (#12) | ❓ | Built on the #10 calls and unit-tested offline with a fake Rise client and RPC only; not run against a chain. OPEN-Q: a non-null `priceLimitUsd` on the IOC packet (smoke sent none; the SDK rounds it to the tick side-aware); `entryPriceUsd` and signed `basePositionLots` (negative = short) read from `getTraderStateSnapshot`; snapshot `collateral` is quote lots = micro-USD. The close fill price is the mark at close time (the snapshot has no exit price once flat). Open is full size or nothing (IOC min fill = size) and idempotent: an existing position is returned as the fill. |

## Jupiter Prediction

| Item | Status | Answer |
|---|---|---|
| `POST /orders` body | 📄 | `{ ownerPubkey, marketId, isYes, isBuy, depositAmount, depositMint, contracts? }`. `depositAmount` is in native units (USDC/JupUSD, 6 dp). The response includes `transaction` (base64, user signs), `txMeta`, `order.orderPubkey` and `order.positionPubkey`. Status: `GET /orders/status/{orderPubkey}` (`created\|partiallyfilled\|filled\|failed`). Close: `DELETE /positions/{positionPubkey}`. Claim: `POST /positions/{positionPubkey}/claim`; positions left unclaimed are auto-claimed after 24h. Source: developers.jup.ag/docs/prediction/open-positions.md |
| Minimum order size | 📄 | **$5** (`5000000`). Smaller orders return `400 Minimum order is $5`. Paper mode currently accepts any amount above zero, so #13 must enforce $5 on Live. |
| Live YES Leg (#13) open questions | ❓ | Implemented from docs only, never called live. OPEN-Q: `DELETE /positions/{id}` response (assumed `{ transaction }`); `GET /orders/status/{id}` body (accepts `{ status }` or `{ order: { status } }`; 404 / "no order history found" = pending); units of `order.contracts` (kept verbatim, shares are estimated as deposit / YES buy price). Claim 400 "Market not settled yet" maps to 409 `YES_NOT_SETTLED`; Jupiter 400 "Minimum order is $5" to `YES_BELOW_MIN_ORDER`. |
| Single Event / Market reads | ✅ | `GET /events/{eventId}` and `GET /markets/{marketId}` are public, no key, and return the object directly (the list route wraps `{ data, pagination }`). Recorded in `fixtures/api/jupiter/`. |
| Market `result` values | ✅ | Lowercase `"yes"` / `"no"`, `null` while unresolved (checked live 5 Dec 2026 on closed economics markets). |
| YES price units | ✅ | `pricing.buyYesPriceUsd` / `sellYesPriceUsd` are integer micro-USD (968000 = $0.968); Probability in ppm is numerically the same, so mean = `(buy + sell) / 2`. |
| Event list + tabs | ✅ | `GET /events?provider=polymarket&category=…&includeMarkets=true&start=0&end=50` → `{ data, pagination }`; range capped at 100; returned in `volume24hr` order (observed), re-sorted locally anyway. `volume24hr` is a micro-USD decimal string; `metadata.closeTime` ISO. Tabs from `GET /events/categories?provider=polymarket` → `{ data: [{ category, eventCount }] }`. Recorded in `fixtures/api/jupiter/events-*.json`. |
