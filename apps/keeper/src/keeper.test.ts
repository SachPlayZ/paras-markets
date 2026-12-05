import { afterEach, describe, expect, it } from "vitest";
import { startKeeper, type KeeperHandle } from "./keeper";

let k: KeeperHandle | undefined;
afterEach(async () => k?.stop());

describe("keeper process", () => {
  it("runs the tick on the poll interval and serves /health", async () => {
    let ticks = 0;
    k = await startKeeper({
      mode: "paper",
      enabled: true,
      pollIntervalMs: 10,
      port: 0,
      tick: async () => ({ armedCount: 3 + ticks++, fired: [], errors: [] }),
      now: () => new Date("2026-12-08T12:00:00Z"),
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(ticks).toBeGreaterThanOrEqual(2);

    const res = await fetch(`http://127.0.0.1:${k.port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { armedCount: number };
    expect(body).toMatchObject({ mode: "paper", enabled: true, lastLoopAt: "2026-12-08T12:00:00.000Z" });
    expect(body.armedCount).toBeGreaterThanOrEqual(4);

    expect((await fetch(`http://127.0.0.1:${k.port}/nope`)).status).toBe(404);
  });

  it("keeps looping after a failed tick", async () => {
    let calls = 0;
    k = await startKeeper({
      mode: "paper",
      enabled: true,
      pollIntervalMs: 10,
      port: 0,
      tick: async () => {
        calls++;
        throw new Error("boom");
      },
      now: () => new Date(),
      log: () => {},
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBeGreaterThanOrEqual(2);
    const body = await (await fetch(`http://127.0.0.1:${k.port}/health`)).json();
    expect(body).toMatchObject({ lastLoopAt: null, armedCount: null });
  });
});
