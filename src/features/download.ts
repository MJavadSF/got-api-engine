// ── Resumable downloads to a file ────────────────────────────────
//
// Data goes to `<file>.part`, renamed to `<file>` once complete, so `file`
// never holds a partial body. `<file>.part.json` keeps the validator needed
// to resume safely (`If-Range`): a changed resource always starts over.

import { createHash } from "node:crypto";
import { type FileHandle, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fail } from "../core/result";
import { classifyTransportError, isAbortError } from "../errors/classify";
import { getHeader } from "../http/headers";
import { backoffDelay, sleep } from "../resilience/backoff";
import type { HeaderMap } from "../types/http";
import type { RequestOptions } from "../types/request";
import type { ApiResult, ErrorResult } from "../types/result";
import type { StreamRequester } from "./events";

export interface DownloadOptions
  extends Omit<
    RequestOptions<never, unknown>,
    | "endpoint"
    | "method"
    | "body"
    | "schema"
    | "responseType"
    | "responseSchema"
    | "fallback"
    | "throwOnError"
    | "transformKeys"
    | "cache"
    | "dedupe"
    | "maxResponseBytes"
  > {
  /** Continue interrupted transfers, also ones left by an earlier call. @default true */
  resume?: boolean;
  /** Consecutive interruptions without progress before giving up. @default 5 */
  maxInterruptions?: number;
  /** Fail (`RESPONSE_TOO_LARGE`) when the file would exceed this size. @default unlimited */
  maxBytes?: number;
}

export interface DownloadResult {
  /** Absolute path of the file. */
  file: string;
  bytes: number;
  /** At least one part was fetched with a `Range` request. */
  resumed: boolean;
}

interface Validator {
  /** Hash of the request target (it may hold secrets, e.g. a signed URL). */
  target: string;
  value: string;
}

/** Strong ETag, else Last-Modified; undefined when the response cannot be resumed safely. */
function validatorOf(headers: HeaderMap): string | undefined {
  const etag = getHeader(headers, "etag");
  if (etag?.startsWith('"')) return etag;
  return getHeader(headers, "last-modified");
}

function parseContentRange(value: string | undefined): { start: number; total: number | undefined } | undefined {
  const m = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(value ?? "");
  return m ? { start: Number(m[1]), total: m[2] === "*" ? undefined : Number(m[2]) } : undefined;
}

const BACKOFF = { baseDelayMs: 500, maxDelayMs: 10_000, jitter: 0.2 };

export async function download(
  request: StreamRequester,
  endpoint: string,
  target: string,
  options: DownloadOptions = {},
): Promise<ApiResult<DownloadResult>> {
  const { resume = true, maxInterruptions = 5, maxBytes = Number.POSITIVE_INFINITY, onDownloadProgress, ...base } = options;
  const file = resolve(target);
  const part = `${file}.part`;
  const sidecar = `${part}.json`;
  const targetId = createHash("sha256")
    .update(JSON.stringify([endpoint, options.params ?? {}]))
    .digest("hex");
  const tooLarge = (): ErrorResult => fail(`The file exceeds ${maxBytes} bytes.`, 502, { code: "RESPONSE_TOO_LARGE" });

  let offset = 0;
  let validator: string | undefined;
  if (resume) {
    try {
      const saved = JSON.parse(await readFile(sidecar, "utf8")) as Validator;
      if (saved.target === targetId) {
        offset = (await stat(part)).size;
        validator = saved.value;
      }
    } catch {
      // No usable partial file: start from the beginning.
    }
  }

  const discard = async (): Promise<void> => {
    offset = 0;
    validator = undefined;
    await Promise.all([rm(part, { force: true }), rm(sidecar, { force: true })]);
  };

  let resumed = false;
  let interruptions = 0;
  let furthest = offset;
  for (;;) {
    const ranged = offset > 0 && validator !== undefined;
    const res = await request({
      ...(base as RequestOptions<unknown, unknown>),
      endpoint,
      method: "GET",
      responseType: "stream",
      throwOnError: false,
      headers: {
        ...base.headers,
        "Accept-Encoding": "identity", // byte offsets must match the file
        ...(ranged ? { Range: `bytes=${offset}-`, "If-Range": validator as string } : {}),
      },
    });

    if (!res.ok) {
      // Our offset is not valid for the current resource: fetch it from the start.
      if (res.status === 416 && ranged) {
        await discard();
        continue;
      }
      return res;
    }

    const headers = res.headers ?? {};
    const body = res.data as ReadableStream<Uint8Array>;
    const range = res.status === 206 ? parseContentRange(getHeader(headers, "content-range")) : undefined;
    const append = ranged && range?.start === offset;
    if (res.status !== 200 && !append) {
      await body.cancel();
      if (ranged) {
        await discard();
        continue;
      }
      return fail(`Unexpected status ${res.status} for a download.`, 502, { code: "PARSE_ERROR" });
    }
    if (append) resumed = true;
    else {
      offset = 0;
      resumed = false;
    }

    const encoded = getHeader(headers, "content-encoding");
    const length = Number(getHeader(headers, "content-length") ?? Number.NaN);
    const total = append ? range?.total : Number.isFinite(length) && !encoded ? length : undefined;
    validator = resume && !encoded ? validatorOf(headers) : undefined;
    if ((total ?? 0) > maxBytes) {
      await body.cancel();
      await discard();
      return tooLarge();
    }

    const reader = body.getReader();
    let handle: FileHandle | undefined;
    let interrupted: unknown;
    try {
      if (validator) await writeFile(sidecar, JSON.stringify({ target: targetId, value: validator } satisfies Validator));
      else await rm(sidecar, { force: true });
      handle = await open(part, append ? "a" : "w");
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err) {
          interrupted = err ?? new Error("Interrupted");
          break;
        }
        if (chunk.done) break;
        if (offset + chunk.value.byteLength > maxBytes) {
          await reader.cancel();
          await handle.close();
          handle = undefined;
          await discard();
          return tooLarge();
        }
        await handle.writeFile(chunk.value);
        offset += chunk.value.byteLength;
        onDownloadProgress?.({ percent: total ? offset / total : 0, transferred: offset, total });
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      return fail(`Could not write the file: ${err instanceof Error ? err.message : String(err)}`, 500, {
        code: "INTERNAL_ERROR",
      });
    } finally {
      await handle?.close();
    }

    if (interrupted === undefined && total !== undefined && offset !== total) {
      interrupted = new Error(`Received ${offset} of ${total} bytes.`);
    }
    if (interrupted === undefined) {
      try {
        await rename(part, file);
        await rm(sidecar, { force: true });
      } catch (err) {
        return fail(`Could not write the file: ${err instanceof Error ? err.message : String(err)}`, 500, {
          code: "INTERNAL_ERROR",
        });
      }
      return { ...res, data: { file, bytes: offset, resumed }, status: 200 };
    }

    if (options.signal?.aborted) return fail("Request aborted.", 499, { code: "ABORTED" });
    if (isAbortError(interrupted)) return fail("Engine has been disposed.", 503, { code: "ENGINE_DISPOSED" });
    // Only bytes never reached before count as progress, or a server that always
    // drops a non-resumable transfer would be asked forever.
    interruptions = offset > furthest ? 1 : interruptions + 1;
    furthest = Math.max(furthest, offset);
    if (!resume || interruptions > maxInterruptions) {
      const cls = classifyTransportError(interrupted);
      return fail(cls.message, cls.status, { code: cls.code });
    }
    try {
      await sleep(backoffDelay(interruptions - 1, BACKOFF), options.signal);
    } catch {
      return fail("Request aborted.", 499, { code: "ABORTED" });
    }
  }
}
