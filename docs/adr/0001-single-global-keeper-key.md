# One global Keeper key, sponsored by Paras

All users delegate position authority on their isolated Phoenix sub-accounts to a single Keeper keypair (`KEEPER_SECRET_KEY`, VM only), and Paras pays its SOL fees. The brief originally proposed a key per user, stored encrypted; we dropped that. A compromised Keeper exposes every per-user key anyway, since it holds them all decrypted. Delegation is trade-only (withdrawals need the trader wallet), so the worst case is bad trades inside capped isolated margin. One key removes key generation, encrypted storage, and per-user SOL funding.

## Consequences

- No `keeper_keys` table; wizard has no "fund keeper" step.
- Rotating the key means every user must re-delegate.
- Withdrawal restriction confirmed on the localnet smoke (mainnet program): a delegate cannot withdraw, transfer collateral or sweep (`IncorrectAuthority`). One Keeper key serves many wallets.
