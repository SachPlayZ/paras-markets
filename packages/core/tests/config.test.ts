import { describe, expect, it } from "vitest";
import { loadConfig } from "../index";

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
