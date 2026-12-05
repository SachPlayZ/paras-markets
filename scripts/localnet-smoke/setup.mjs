// Snapshot the Phoenix accounts the smoke flow touches from mainnet (read-only RPC) into
// solana-test-validator --account files. Creates throwaway wallets with a fake PhUSD balance.
// No mainnet transaction is sent and no real key is used.
//
//   node setup.mjs            # exchange as on mainnet (gated)
//   UNGATE=1 node setup.mjs   # clear the gated bit to exercise the funded flow
import { createPhoenixClient, getAssociatedTokenAccountAddress } from "@ellipsis-labs/rise";
import { address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { webcrypto } from "node:crypto";
import fs from "node:fs";

const MAINNET = process.env.MAINNET_RPC ?? "https://api.mainnet-beta.solana.com";
const OUT = new URL("./.local/", import.meta.url).pathname;
const ACCOUNTS = `${OUT}accounts/`;
const SPL_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const WALLETS = ["user", "user2", "keeper"];
const FAKE_PHUSD = 5_000_000n; // $5, 6 dp

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(ACCOUNTS, { recursive: true });

const rpc = async (method, params) => {
  const r = await fetch(MAINNET, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
};
const enc = getAddressEncoder();
const writeAccount = (pubkey, { lamports, owner, executable = false }, data) =>
  fs.writeFileSync(`${ACCOUNTS}${pubkey}.json`, JSON.stringify({ pubkey, account: {
    lamports, data: [data.toString("base64"), "base64"], owner, executable, rentEpoch: 0, space: data.length } }));

const client = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade", rpcUrl: MAINNET, ws: false });
await client.exchange.ready();
const { exchange: ex, market } = client.exchange.instructionContext("SOL");

const slot = await rpc("getSlot", []);
const restartSlot = Buffer.from((await rpc("getAccountInfo",
  ["SysvarLastRestartS1ot1111111111111111111111", { encoding: "base64" }])).value.data[0], "base64");

const keys = [ex.globalConfig, ex.canonicalMint, ex.globalVault, ex.perpAssetMap, ...ex.globalTraderIndex,
  ...ex.activeTraderBuffer, ex.withdrawQueue, market.marketPubkey, market.splinePubkey];
const { value } = await rpc("getMultipleAccounts", [keys, { encoding: "base64" }]);

const wallets = {};
for (const name of WALLETS) {
  const pair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pk = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
  const sk = new Uint8Array((await webcrypto.subtle.exportKey("pkcs8", pair.privateKey)).slice(-32));
  fs.writeFileSync(`${OUT}${name}.json`, JSON.stringify([...sk, ...pk]));
  wallets[name] = getAddressDecoder().decode(pk);
}

let mintedSupply = 0n;
for (const name of ["user", "user2"]) {
  const ata = await getAssociatedTokenAccountAddress(wallets[name], ex.canonicalMint);
  const tok = Buffer.alloc(165);
  Buffer.from(enc.encode(address(ex.canonicalMint))).copy(tok, 0);
  Buffer.from(enc.encode(wallets[name])).copy(tok, 32);
  tok.writeBigUInt64LE(FAKE_PHUSD, 64);
  tok[108] = 1; // AccountState::Initialized
  writeAccount(ata, { lamports: 2_039_280, owner: SPL_PROGRAM_ID }, tok);
  mintedSupply += FAKE_PHUSD;
}

value.forEach((acct, i) => {
  if (!acct) throw new Error(`missing mainnet account ${keys[i]}`);
  const data = Buffer.from(acct.data[0], "base64");
  if (keys[i] === ex.globalConfig) {
    // The local LastRestartSlot sysvar is 0; zero acknowledgedRestartSlot so the exchange reads
    // "active" rather than "maintenance". Environment artifact only.
    const at = data.indexOf(restartSlot);
    if (at < 0 || data.indexOf(restartSlot, at + 1) >= 0) throw new Error("acknowledgedRestartSlot not unique");
    data.fill(0, at, at + 8);
    if (process.env.UNGATE === "1") {
      const status = data.indexOf(Buffer.from(enc.encode(address(ex.withdrawQueue)))) + 32;
      if (data[status] !== 131) throw new Error(`unexpected exchangeStatus ${data[status]}`);
      data[status] &= ~2; // clear "gated"
    }
  }
  if (keys[i] === ex.canonicalMint) data.writeBigUInt64LE(data.readBigUInt64LE(36) + mintedSupply, 36);
  writeAccount(keys[i], acct, data);
});

fs.writeFileSync(`${OUT}meta.json`, JSON.stringify({ slot, program: ex.programId, wallets, ungated: process.env.UNGATE === "1" }, null, 1));
console.log(`snapshot @ mainnet slot ${slot}: ${keys.length} accounts, wallets ${JSON.stringify(wallets)}${process.env.UNGATE === "1" ? ", UNGATED" : ""}`);
