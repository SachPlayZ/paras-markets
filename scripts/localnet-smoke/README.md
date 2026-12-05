# Localnet smoke test (#10)

Runs the Live-mode flow against the **real mainnet Phoenix program**, cloned onto a local `solana-test-validator`, with a snapshot of the mainnet accounts it touches. Mainnet is only read: no mainnet transaction is sent, no real key is used, and the PhUSD balances are fake.

Requires Agave ≥ 4.x, because Phoenix is SBPF v3. Surfpool 1.0 can't load the program.

```sh
pnpm --filter @paras/localnet-smoke setup             # snapshot; exchange gated, as on mainnet
pnpm --filter @paras/localnet-smoke validator         # terminal 2; set SOLANA_TEST_VALIDATOR=/path/to/agave/bin/solana-test-validator if needed
pnpm --filter @paras/localnet-smoke smoke             # 5 steps: onboarding is gated

UNGATE=1 pnpm --filter @paras/localnet-smoke setup    # clear the gated bit; restart the validator
pnpm --filter @paras/localnet-smoke smoke             # 24 steps: full delegated flow
```

The full flow:
1. Register cross + isolated Strategy Sub-account, deposit $5, transfer to the Sub-account, delegate it to the Keeper.
2. The Keeper opens a 1-lot SOL long, then closes it reduce-only, clamped to the position.
3. The Keeper tries to sweep, transfer and withdraw; all must fail.
4. The user sweeps.
5. A second wallet uses the same Keeper.
6. The user revokes; the Keeper's next order must fail. The user withdraws.

Results land in `.local/results-*.json`. Findings are in `docs/VERIFIED.md`.

Local-only patches:
- `acknowledgedRestartSlot` is zeroed to match the validator's restart sysvar.
- `UNGATE=1` clears the `gated` bit.

Neither changes delegation or authority checks.
