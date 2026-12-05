// #10 Live-mode smoke test against a local validator running the real mainnet Phoenix program
// (see README.md). Every step states what must happen; the run exits non-zero on any surprise.
import { createPhoenixClient, MarginType, OrderFlags, Side } from "@ellipsis-labs/rise";
import {
  appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc,
  createTransactionMessage, getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import fs from "node:fs";

const RPC = process.env.RPC ?? "http://127.0.0.1:8899";
const LOCAL = new URL("./.local/", import.meta.url).pathname;
const meta = JSON.parse(fs.readFileSync(`${LOCAL}meta.json`));
const rpc = createSolanaRpc(RPC);
const phoenix = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade", rpcUrl: RPC, ws: false });
const load = (name) => createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(fs.readFileSync(`${LOCAL}${name}.json`))));
const [user, user2, keeper] = await Promise.all(["user", "user2", "keeper"].map(load));

const raw = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
};

const KEEP_LOG = /Program log: (?!Phoenix Eternal|Instruction|after settle)/;
/** Simulate (to capture logs), then send and confirm. Throws with the program's own logs on failure. */
const send = async (feePayer, ixs) => {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const tx = await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstructions(ixs, m)));
  const wire = getBase64EncodedWireTransaction(tx);
  const sim = await raw("simulateTransaction", [wire, { encoding: "base64", sigVerify: true, commitment: "confirmed" }]);
  const logs = (sim.value.logs ?? []).filter((l) => KEEP_LOG.test(l) || /failed:/.test(l));
  if (sim.value.err) throw Object.assign(new Error(JSON.stringify(sim.value.err)), { logs });
  const sig = getSignatureFromTransaction(tx);
  await raw("sendTransaction", [wire, { encoding: "base64", skipPreflight: true }]);
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    if (value[0]?.confirmationStatus) {
      if (value[0].err) throw Object.assign(new Error(JSON.stringify(value[0].err)), { logs });
      return { sig, logs };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`unconfirmed ${sig}`);
};

/** Rise returns kit instructions with bare addresses; attach the signer objects kit needs. */
const signedBy = (ix, ...signers) => ({ ...ix, accounts: ix.accounts.map((a) => {
  const s = signers.find((k) => k.address === a.address);
  return s && a.role >= 2 ? { ...a, signer: s } : a;
}) });
/** Same instruction, but a different wallet signs in the trader-wallet slot (impersonation attempt). */
const impersonate = (ix, victim, attacker) => ({ ...ix, accounts: ix.accounts.map((a) =>
  a.address === victim.address ? { ...a, address: attacker.address, signer: attacker } : a) });

const results = [];
/** expect: "ok" | RegExp the on-chain failure must match. */
const step = async (name, expect, fn) => {
  let outcome;
  try {
    const r = await fn();
    outcome = { ok: expect === "ok", got: "ok", detail: r?.sig ?? "", logs: r?.logs ?? [] };
  } catch (e) {
    const text = `${e.message}\n${(e.logs ?? []).join("\n")}`;
    outcome = { ok: expect !== "ok" && expect.test(text), got: "fail", detail: e.message, logs: e.logs ?? [] };
  }
  results.push({ name, expect: String(expect), ...outcome });
  console.log(`${outcome.ok ? "PASS" : "FAIL"}  ${name}  [${outcome.got}] ${outcome.detail}`);
  if (!outcome.ok || process.env.VERBOSE) outcome.logs.slice(-6).forEach((l) => console.log(`        ${l}`));
};

await phoenix.exchange.ready();
const ix = phoenix.ixs;
const SUB = 1; // Strategy Sub-account index (isolated)
const marketPacket = (side, baseUnits, extra = {}) =>
  ix.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side, baseUnits, ...extra });
const keeperOrder = async (owner, packet) => signedBy(await ix.buildPlaceMarketOrder({
  authority: owner.address, positionAuthority: keeper.address, symbol: "SOL", orderPacket: packet,
  traderPdaIndex: 0, traderSubaccountIndex: SUB }), keeper);

const onboard = async (owner, tag) => {
  await step(`${tag}: register cross account (idx 0)`, "ok", async () =>
    send(owner, [signedBy(await ix.buildRegisterTrader({ authority: owner.address, marginType: MarginType.Cross }), owner)]));
  await step(`${tag}: register isolated Strategy Sub-account (idx ${SUB})`, "ok", async () =>
    send(owner, [signedBy(await ix.buildRegisterTrader({ authority: owner.address, marginType: MarginType.Isolated,
      traderSubaccountIndex: SUB }), owner)]));
};
const fundAndDelegate = async (owner, tag) => {
  await step(`${tag}: deposit $5 to cross`, "ok", async () =>
    send(owner, [signedBy(await ix.buildDepositFunds({ authority: owner.address, amount: 5_000_000n,
      traderPdaIndex: 0, traderSubaccountIndex: 0 }), owner)]));
  await step(`${tag}: transfer $5 cross -> Sub-account`, "ok", async () =>
    send(owner, [signedBy(await ix.buildTransferCollateral({ authority: owner.address, traderPdaIndex: 0,
      srcSubaccountIndex: 0, dstSubaccountIndex: SUB, amount: 5_000_000n }), owner)]));
  await step(`${tag}: delegate Sub-account to Keeper`, "ok", async () =>
    send(owner, [signedBy(await ix.buildDelegateTrader({ traderWallet: owner.address, traderPdaIndex: 0,
      traderSubaccountIndex: SUB, newPositionAuthority: keeper.address }), owner)]));
};

console.log(`exchange ${meta.ungated ? "UNGATED (local patch)" : "as on mainnet (gated)"}; user ${user.address}, keeper ${keeper.address}`);
for (const w of [user, user2, keeper]) await raw("requestAirdrop", [w.address, 2_000_000_000]);
await new Promise((r) => setTimeout(r, 1500));

if (!meta.ungated) {
  await onboard(user, "gated");
  await step("gated: un-onboarded trader cannot deposit", /TraderCapabilityDenied/, async () =>
    send(user, [signedBy(await ix.buildDepositFunds({ authority: user.address, amount: 5_000_000n,
      traderPdaIndex: 0, traderSubaccountIndex: 0 }), user)]));
  await step("gated: delegate still allowed", "ok", async () =>
    send(user, [signedBy(await ix.buildDelegateTrader({ traderWallet: user.address, traderPdaIndex: 0,
      traderSubaccountIndex: SUB, newPositionAuthority: keeper.address }), user)]));
  await step("gated: un-onboarded trader is reduce-only, Keeper cannot open", /OrderReduceOnlyViolation/, async () =>
    send(keeper, [await keeperOrder(user, await marketPacket(Side.Bid, "0.01"))]));
} else {
  await onboard(user, "user");
  await fundAndDelegate(user, "user");
  await step("Keeper opens 1-lot (0.01 SOL) long; Keeper is sole signer + fee payer", "ok", async () =>
    send(keeper, [await keeperOrder(user, await marketPacket(Side.Bid, "0.01"))]));
  await step("reduce-only 2-lot close without min-fill relief fails (IOC min = requested size)", /OrderIocMinimumNotMet/,
    async () => send(keeper, [await keeperOrder(user, await marketPacket(Side.Ask, "0.02", { orderFlags: OrderFlags.ReduceOnly }))]));
  await step("reduce-only 2-lot close with minBaseUnitsToFill=1 lot is clamped to 1 lot", "ok", async () => {
    const r = await send(keeper, [await keeperOrder(user, await marketPacket(Side.Ask, "0.02",
      { orderFlags: OrderFlags.ReduceOnly, minBaseUnitsToFill: "0.01" }))]);
    if (!r.logs.some((l) => /new order size: BaseLots\(1\)/.test(l))) throw new Error("no clamp log");
    return r;
  });
  await step("position is flat: another reduce-only sell is rejected (no flip short)", /ReduceOnly|reduce-only|IocMinimum/i,
    async () => send(keeper, [await keeperOrder(user, await marketPacket(Side.Ask, "0.01", { orderFlags: OrderFlags.ReduceOnly }))]));
  await step("Keeper CANNOT sweep Sub-account -> cross", /IncorrectAuthority/, async () =>
    send(keeper, [signedBy(await ix.buildTransferCollateralChildToParent({ authority: user.address,
      positionAuthority: keeper.address, traderPdaIndex: 0, childSubaccountIndex: SUB }), keeper)]));
  await step("Keeper cannot move cross -> Sub-account", /IncorrectAuthority/, async () =>
    send(keeper, [signedBy(await ix.buildTransferCollateral({ authority: user.address, positionAuthority: keeper.address,
      traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: SUB, amount: 1_000_000n }), keeper)]));
  await step("Keeper cannot withdraw from Sub-account", /IncorrectAuthority/, async () =>
    send(keeper, [impersonate(await ix.buildWithdrawFunds({ authority: user.address, amount: 1_000_000n,
      traderPdaIndex: 0, traderSubaccountIndex: SUB }), user, keeper)]));
  await step("user sweeps Sub-account -> cross (user signs)", "ok", async () =>
    send(user, [signedBy(await ix.buildTransferCollateralChildToParent({ authority: user.address,
      traderPdaIndex: 0, childSubaccountIndex: SUB }), user)]));
  await step("Keeper cannot withdraw from cross", /IncorrectAuthority/, async () =>
    send(keeper, [impersonate(await ix.buildWithdrawFunds({ authority: user.address, amount: 1_000_000n,
      traderPdaIndex: 0, traderSubaccountIndex: 0 }), user, keeper)]));

  await onboard(user2, "user2");
  await fundAndDelegate(user2, "user2");
  await step("same Keeper key trades for a second wallet", "ok", async () =>
    send(keeper, [await keeperOrder(user2, await marketPacket(Side.Bid, "0.01"))]));
  await step("Keeper closes user2 reduce-only", "ok", async () =>
    send(keeper, [await keeperOrder(user2, await marketPacket(Side.Ask, "0.01", { orderFlags: OrderFlags.ReduceOnly }))]));

  await step("user revokes: re-delegate Sub-account to self", "ok", async () =>
    send(user, [signedBy(await ix.buildDelegateTrader({ traderWallet: user.address, traderPdaIndex: 0,
      traderSubaccountIndex: SUB, newPositionAuthority: user.address }), user)]));
  await step("Keeper order after revoke is rejected", /IncorrectAuthority/, async () =>
    send(keeper, [await keeperOrder(user, await marketPacket(Side.Bid, "0.01"))]));
  await step("user withdraws $1 from cross to wallet", "ok", async () =>
    send(user, [signedBy(await ix.buildWithdrawFunds({ authority: user.address, amount: 1_000_000n,
      traderPdaIndex: 0, traderSubaccountIndex: 0 }), user)]));
}

fs.writeFileSync(`${LOCAL}results-${meta.ungated ? "ungated" : "gated"}.json`, JSON.stringify({ meta, results }, null, 1));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} as expected`);
process.exit(failed.length ? 1 : 0);
