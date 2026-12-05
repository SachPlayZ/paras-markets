#!/bin/sh
# Local validator with the Phoenix program cloned from mainnet and the snapshot from setup.mjs.
# Needs Agave >= 4.x (Phoenix is SBPF v3). Override binary with SOLANA_TEST_VALIDATOR.
set -eu
cd "$(dirname "$0")/.local"
SLOT=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("meta.json")).slot)')
PROGRAM=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("meta.json")).program)')
exec "${SOLANA_TEST_VALIDATOR:-solana-test-validator}" --reset --quiet --ledger ledger -u m \
  --clone-upgradeable-program "$PROGRAM" --account-dir accounts --warp-slot "$SLOT" --rpc-port 8899
