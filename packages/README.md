# Packages are deep modules

Each folder here is a package: a lot of behaviour behind a small interface.

```
packages/<name>/
  index.ts        ← entry point (public). Import this from outside.
  domain.ts       ← another entry point. Packages may expose several.
  lib/            ← implementation: private, files import each other freely.
  tests/          ← tests + fixtures: private, test through entry points.
```

Copy `packages/example/` to start a new one.

**Entry-point boundary.** Code outside a package (apps, other packages) imports only its root files, never anything in a subfolder.

**Intra-package freedom.** A package's own files import each other freely.

**Tests through the entry points.** Files in `<pkg>/tests/` import entry points (any package's) and their own `tests/` fixtures, never `lib/` internals, not even their own.

**No cycles.**

**No barrels.** Don't funnel a whole subtree through one `export *` index. Expose several small entry points with explicit exports (e.g. `core/index.ts` for the application layer, `core/domain.ts` for pure rules).

Check with `pnpm lint:boundaries` (also part of `pnpm check`). Rules: `.dependency-cruiser.cjs`.
