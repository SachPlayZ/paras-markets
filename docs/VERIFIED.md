# VERIFIED.md

Answers to BRIEF.md **VERIFY** items. Source: `@ellipsis-labs/rise@0.13.0` source/d.ts, docs.phoenix.trade, live curl. Checked 5 Dec 2026.

Legend: ✅ confirmed (code/docs/live) · ❓ unclear (needs mainnet smoke test)

## Phoenix (Rise SDK)

| Item | Status | Answer |
|---|---|---|
| Runs under Node 22 | ✅ | `dist/` has no `Bun.*` / `bun:` usage; `import('@ellipsis-labs/rise')` loads on Node 22.22.2. Install with `--ignore-scripts` if building from source. |
| Live mark price route | ✅ | `GET /v1/market/{symbol}/mark-price` (public) → `{ markPrice: { price, slot } }`. Also `GET /v1/market/{symbol}/stats/latest`, `GET /v1/markets/stats/latest`. Stream: `client.streams` `markPrice` channel. |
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
