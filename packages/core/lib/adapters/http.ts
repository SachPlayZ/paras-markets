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
  /** Per-request timeout (AbortSignal); default 10s. */
  timeoutMs?: number;
}

/** A non-2xx answer; `body` is the parsed JSON error body when there was one. */
export class HttpError extends Error {
  constructor(
    readonly call: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`${call} HTTP ${status}`);
    this.name = "HttpError";
  }
}

export function httpClient(o: HttpOptions, headers: Record<string, string> = {}) {
  const base = o.baseUrl.replace(/\/+$/, "");
  const fetchImpl = o.fetchImpl ?? (fetch as FetchLike);
  const now = o.now ?? (() => Date.now());
  const timeoutMs = o.timeoutMs ?? 10_000;

  /**
   * GET base+path, zod-validate, and log one line with latency and outcome.
   * Logs "ok" only after the body parsed, so a schema failure logs "error".
   */
  async function getJson<T>(path: string, call: string, schema: z.ZodType<T>, detail: Record<string, unknown> = {}) {
    return requestJson("GET", path, call, schema, undefined, detail);
  }

  /** Any-method variant of getJson; a JSON `body` is sent with content-type. Non-2xx throws HttpError. */
  async function requestJson<T>(
    method: string,
    path: string,
    call: string,
    schema: z.ZodType<T>,
    body?: unknown,
    detail: Record<string, unknown> = {},
  ) {
    const started = now();
    let status: number | undefined;
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      if (!res.ok) throw new HttpError(call, res.status, await res.json().catch(() => null));
      const parsed = schema.parse(await res.json());
      o.log?.({ call, outcome: "ok", latencyMs: now() - started, status, detail });
      return parsed;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      o.log?.({ call, outcome: "error", latencyMs: now() - started, status, error, detail });
      throw err;
    }
  }

  return { getJson, requestJson, now };
}
