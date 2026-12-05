import type { z } from "zod";
import type { ExternalCallLogger } from "../ports";

export interface HttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface HttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type FetchLike = (url: string, init?: HttpRequestInit) => Promise<HttpResponseLike>;

/** Shared adapter options: injectable fetch/clock for tests, structured call log. */
export interface HttpOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  log?: ExternalCallLogger;
}

export function httpClient(o: HttpOptions, headers: Record<string, string> = {}) {
  const base = o.baseUrl.replace(/\/+$/, "");
  const fetchImpl = o.fetchImpl ?? (fetch as FetchLike);
  const now = o.now ?? (() => Date.now());

  /**
   * GET base+path, zod-validate, and log one line with latency and outcome.
   * Logs "ok" only after the body parsed, so a schema failure logs "error".
   */
  async function getJson<T>(path: string, call: string, schema: z.ZodType<T>, detail: Record<string, unknown> = {}) {
    const started = now();
    let status: number | undefined;
    try {
      const res = await fetchImpl(`${base}${path}`, { headers: { accept: "application/json", ...headers } });
      status = res.status;
      if (!res.ok) throw new Error(`${call} HTTP ${res.status}`);
      const body = schema.parse(await res.json());
      o.log?.({ call, outcome: "ok", latencyMs: now() - started, status, detail });
      return body;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      o.log?.({ call, outcome: "error", latencyMs: now() - started, status, error, detail });
      throw err;
    }
  }

  return { getJson, now };
}
