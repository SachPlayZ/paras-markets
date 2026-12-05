import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { addressFromSecretKey, assertKeeperKeyMatches, loadConfig } from "../index";
import { wallet } from "./harness";

describe("config", () => {
  it("defaults to paper mode with brief defaults", () => {
    expect(loadConfig({})).toMatchObject({
      mode: "paper",
      allowLive: false,
      keeperEnabled: true,
      pollIntervalMs: 15_000,
      triggerConfirmations: 2,
      liveMaxMarginMicroUsd: 20_000_000n,
      oddsSource: "live",
    });
  });

  it("parses env strings", () => {
    expect(
      loadConfig({ PARAS_MODE: "live", PARAS_ALLOW_LIVE: "true", PARAS_KEEPER_ENABLED: "false", PARAS_POLL_INTERVAL_MS: "5000" }),
    ).toMatchObject({ mode: "live", allowLive: true, keeperEnabled: false, pollIntervalMs: 5000 });
  });

  it.each([
    [{ PARAS_MODE: "testnet" }],
    [{ PARAS_POLL_INTERVAL_MS: "-1" }],
    [{ PARAS_MODE: "live", PARAS_ODDS_SOURCE: "replay" }],
  ])("rejects invalid env %o", (env) => {
    expect(() => loadConfig(env)).toThrow();
  });
});

describe("keeper address", () => {
  it("accepts a base58 32-byte address and rejects anything else", () => {
    const { address } = wallet();
    expect(loadConfig({ PARAS_KEEPER_ADDRESS: address }).keeperAddress).toBe(address);
    for (const bad of ["not-an-address", "0OIl", "1".repeat(40), address + address])
      expect(() => loadConfig({ PARAS_KEEPER_ADDRESS: bad })).toThrow();
  });

  it("the boot check passes only when the secret key derives the configured address", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(16);
    const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
    const secret = JSON.stringify([...seed, ...pub]);
    const address = addressFromSecretKey(secret);

    expect(() => assertKeeperKeyMatches({ keeperSecretKey: secret, keeperAddress: address })).not.toThrow();
    expect(() => assertKeeperKeyMatches({ keeperSecretKey: secret, keeperAddress: wallet().address })).toThrow(/does not match/);
    expect(() => assertKeeperKeyMatches({ keeperAddress: address })).not.toThrow();
    expect(() => assertKeeperKeyMatches({ keeperSecretKey: secret })).not.toThrow();
  });
});
