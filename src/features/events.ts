// ── Event streams: SSE with reconnection, NDJSON ─────────────────
//
//   for await (const e of api.sse("/events")) console.log(e.event, e.data);
//   for await (const row of api.ndjson<Row>("/export")) …
//
// Failures are thrown as `ApiError`; leaving the loop closes the connection.

import { fail } from "../core/result";
import { ApiError } from "../errors/api-error";
import { classifyTransportError, isAbortError } from "../errors/classify";
import { getHeader, hasHeader } from "../http/headers";
import { validateSchema } from "../http/schema";
import { parseNdjson, parseSse, type SseEvent } from "../http/sse";
import { sleep } from "../resilience/backoff";
import type { RequestOptions } from "../types/request";
import type { ApiResult } from "../types/result";
import type { Schema } from "../types/schema";

export type { SseEvent };

export type StreamRequester = (options: RequestOptions<unknown, unknown>) => Promise<ApiResult<unknown>>;

type StreamRequestOptions = Omit<
  RequestOptions<unknown, unknown>,
  "endpoint" | "responseType" | "responseSchema" | "fallback" | "throwOnError" | "transformKeys" | "cache" | "dedupe"
>;

export interface SseReconnectOptions {
  /** Consecutive reconnections without receiving an event before giving up. @default 10 */
  maxAttempts?: number;
  /** First delay, doubled per failure; the server's `retry:` takes precedence. @default 1000 */
  delayMs?: number;
  /** @default 30000 */
  maxDelayMs?: number;
}

export interface SseOptions extends StreamRequestOptions {
  /**
   * Reconnect when the connection ends or drops, sending `Last-Event-ID`.
   * Use `false` for finite streams (e.g. LLM completions).
   * @default true for GET, false for other methods
   */
  reconnect?: boolean | SseReconnectOptions;
  /** Resume after this event id. */
  lastEventId?: string;
  /** Upper bound for one event (bytes). @default 10 MiB */
  maxEventBytes?: number;
}

export interface NdjsonOptions<T> extends StreamRequestOptions {
  /** Validates (and transforms) every item. */
  itemSchema?: Schema<T>;
  /** Upper bound for one line (bytes). @default 10 MiB */
  maxLineBytes?: number;
}

/** An error raised while reading an open stream, as an `ApiError`. */
function streamError(err: unknown, signal: AbortSignal | undefined): ApiError {
  if (err instanceof ApiError) return err;
  if (signal?.aborted) return new ApiError(fail("Request aborted.", 499, { code: "ABORTED" }));
  if (isAbortError(err)) return new ApiError(fail("Engine has been disposed.", 503, { code: "ENGINE_DISPOSED" }));
  if (err instanceof SyntaxError) {
    return new ApiError(fail(`The server sent an invalid response. ${err.message}`, 502, { code: "PARSE_ERROR" }));
  }
  const cls = classifyTransportError(err);
  return new ApiError(fail(cls.message, cls.status, { code: cls.code }));
}

async function open(
  request: StreamRequester,
  endpoint: string,
  options: StreamRequestOptions,
  headers: Record<string, string>,
): Promise<{ status: number; type: string; body: ReadableStream<Uint8Array> }> {
  const merged = { ...options.headers };
  for (const [k, v] of Object.entries(headers)) if (!hasHeader(merged, k)) merged[k] = v;
  const res = await request({ ...options, endpoint, headers: merged, responseType: "stream", throwOnError: false });
  if (!res.ok) throw new ApiError(res);
  return {
    status: res.status,
    type: getHeader(res.headers ?? {}, "content-type") ?? "",
    body: res.data as ReadableStream<Uint8Array>,
  };
}

const PERMANENT = new Set(["ABORTED", "ENGINE_DISPOSED", "RESPONSE_TOO_LARGE", "PARSE_ERROR"]);
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export async function* sse(
  request: StreamRequester,
  endpoint: string,
  options: SseOptions = {},
): AsyncGenerator<SseEvent, void, undefined> {
  const { reconnect = (options.method ?? "GET") === "GET", lastEventId, maxEventBytes, ...base } = options;
  const policy = { maxAttempts: 10, delayMs: 1000, maxDelayMs: 30_000, ...(typeof reconnect === "object" ? reconnect : {}) };
  let lastId = lastEventId ?? "";
  let serverRetry: number | undefined;
  let failures = 0;
  let connected = false;

  for (;;) {
    let error: ApiError | undefined;
    try {
      const { status, type, body } = await open(request, endpoint, base, {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        ...(lastId ? { "Last-Event-ID": lastId } : {}),
      });
      if (status === 204) {
        await body.cancel();
        return; // the server asks clients to stop reconnecting
      }
      if (!/^text\/event-stream\b/i.test(type)) {
        await body.cancel();
        throw new ApiError(
          fail(`Expected text/event-stream, received "${type || "no content type"}".`, 502, { code: "PARSE_ERROR" }),
        );
      }
      connected = true;
      for await (const e of parseSse(body, maxEventBytes)) {
        failures = 0;
        if (e.id) lastId = e.id;
        if (e.retry !== undefined) serverRetry = e.retry;
        yield e.id || !lastId ? e : { ...e, id: lastId };
      }
    } catch (err) {
      error = streamError(err, options.signal);
      const permanent = PERMANENT.has(error.code ?? "") || (error.code === "HTTP_ERROR" && !RETRYABLE_STATUS.has(error.status));
      if (!reconnect || !connected || permanent) throw error;
    }
    if (!reconnect) return;
    if (failures >= policy.maxAttempts) {
      throw error ?? new ApiError(fail("The event stream keeps closing without events.", 502, { code: "NETWORK_ERROR" }));
    }
    const delay = Math.min(policy.maxDelayMs, (serverRetry ?? policy.delayMs) * 2 ** failures);
    failures++;
    try {
      await sleep(delay, options.signal);
    } catch (err) {
      throw streamError(err, options.signal);
    }
  }
}

export async function* ndjson<T>(
  request: StreamRequester,
  endpoint: string,
  options: NdjsonOptions<T> = {},
): AsyncGenerator<T, void, undefined> {
  const { itemSchema, maxLineBytes, ...base } = options;
  const { body } = await open(request, endpoint, base, { Accept: "application/x-ndjson, application/jsonl, */*;q=0.5" });
  const items = parseNdjson<T>(body, maxLineBytes);
  try {
    for (;;) {
      let next: IteratorResult<T, void>;
      try {
        next = await items.next();
      } catch (err) {
        throw streamError(err, options.signal);
      }
      if (next.done) return;
      if (!itemSchema) {
        yield next.value;
        continue;
      }
      const v = await validateSchema(itemSchema, next.value);
      if (!v.ok) {
        throw new ApiError(fail("Response validation error.", 502, { code: "RESPONSE_VALIDATION", details: v.details }));
      }
      yield v.data;
    }
  } finally {
    await items.return();
  }
}
