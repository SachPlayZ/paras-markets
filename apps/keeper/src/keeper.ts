import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Mode } from "@paras/db";
import type { TickResult } from "@paras/core";

export interface KeeperOptions {
  mode: Mode;
  enabled: boolean;
  pollIntervalMs: number;
  port: number;
  tick: () => Promise<TickResult>;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
}

export interface KeeperHandle {
  port: number;
  stop(): Promise<void>;
}

const jsonLog = (entry: Record<string, unknown>) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));

/** Runs the tick every poll interval (never overlapping) and serves GET /health. */
export async function startKeeper(o: KeeperOptions): Promise<KeeperHandle> {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? jsonLog;
  let lastLoopAt: Date | null = null;
  let armedCount: number | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const loop = async () => {
    const started = Date.now();
    try {
      const r = await o.tick();
      lastLoopAt = now();
      armedCount = r.armedCount;
      log({ msg: "tick", outcome: "ok", latencyMs: Date.now() - started, armedCount: r.armedCount, fired: r.fired, skipped: r.skipped ?? [], errors: r.errors });
    } catch (err) {
      log({ msg: "tick", outcome: "error", latencyMs: Date.now() - started, error: String(err) });
    }
    if (!stopped) timer = setTimeout(loop, o.pollIntervalMs);
  };

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ mode: o.mode, enabled: o.enabled, lastLoopAt, armedCount }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(o.port, resolve));
  void loop();

  return {
    port: (server.address() as AddressInfo).port,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
