// Streamed responses: cancellation, timeouts, SSE, NDJSON and downloads.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiError, parseNdjson, parseSse, type SseEvent } from "../src/index";
import { numberV, useHarness } from "./harness";
import { json, sleep } from "./server";

const h = useHarness();

const streamOf = (...chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(new TextEncoder().encode(x));
      c.close();
    },
  });

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  return p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: ApiError) => e,
  );
}

/** Writes `tick` every 40 ms until the client goes away. */
function ticker(res: http.ServerResponse, onClose?: () => void): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let i = 0;
  const t = setInterval(() => res.write(`data: ${i++}\n\n`), 40);
  res.on("close", () => {
    clearInterval(t);
    onClose?.();
  });
}

async function readFor(body: ReadableStream<Uint8Array>, ms: number): Promise<number> {
  const reader = body.getReader();
  const end = Date.now() + ms;
  let n = 0;
  while (Date.now() < end) {
    if ((await reader.read()).done) break;
    n++;
  }
  await reader.cancel();
  return n;
}

describe("open response streams", () => {
  it("timeoutMs and totalTimeoutMs cover the headers, not the lifetime of the stream", async () => {
    const s = await h.serve((_q, res) => ticker(res));
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, timeoutMs: 150, totalTimeoutMs: 200 });
    const r = await api.get<ReadableStream<Uint8Array>>("/sse", { responseType: "stream" });
    if (!r.ok) throw new Error(r.error);
    expect(await readFor(r.data, 500)).toBeGreaterThan(6);
  });

  it("times out while waiting for the headers", async () => {
    const s = await h.serve(() => undefined);
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, timeoutMs: 80, retryLimit: 0 });
    expect(await api.get("/never", { responseType: "stream" })).toMatchObject({ ok: false, code: "TIMEOUT", status: 504 });
  });

  it("the caller's signal, cancel() and dispose() stop the upstream after the headers", async () => {
    let closed = 0;
    const s = await h.serve((_q, res) => ticker(res, () => closed++));
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const open = async (signal?: AbortSignal) => {
      const r = await api.get<ReadableStream<Uint8Array>>("/sse", { responseType: "stream", ...(signal ? { signal } : {}) });
      if (!r.ok) throw new Error(r.error);
      return r.data;
    };

    const ctl = new AbortController();
    const aborted = await open(ctl.signal);
    setTimeout(() => ctl.abort(), 60);
    await expect(readFor(aborted, 2000)).rejects.toThrow();

    await (await open()).cancel();

    const disposed = await open();
    setTimeout(() => void api.dispose(), 60);
    await expect(readFor(disposed, 2000)).rejects.toThrow();
    await sleep(50);
    expect(closed).toBe(3);
  });

  it("fails when no data arrives for streamIdleTimeoutMs, but not for a slow reader", async () => {
    const s = await h.serve((req, res) => {
      res.writeHead(200);
      res.write("a");
      if (req.url === "/ok") res.end("b");
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, streamIdleTimeoutMs: 80 });
    const stuck = await api.get<ReadableStream<Uint8Array>>("/stuck", { responseType: "stream" });
    if (!stuck.ok) throw new Error(stuck.error);
    await expect(collect(stuck.data)).rejects.toThrow(/No data received for 80ms/);

    const ok = await api.get<ReadableStream<Uint8Array>>("/ok", { responseType: "stream" });
    if (!ok.ok) throw new Error(ok.error);
    await sleep(200);
    expect(Buffer.concat(await collect(ok.data)).toString()).toBe("ab");
  });

  it("closes a stream that middleware discarded", async () => {
    let closed = false;
    const s = await h.serve((_q, res) =>
      ticker(res, () => {
        closed = true;
      }),
    );
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    api.use(async (_ctx, next) => {
      await next();
      return { ok: true, data: "replaced", status: 200 };
    });
    expect(await api.get("/x", { responseType: "stream" })).toMatchObject({ data: "replaced" });
    await sleep(60);
    expect(closed).toBe(true);
  });
});

describe("SSE", () => {
  it("parses fields, comments, all line endings and chunk boundaries", async () => {
    const text =
      "\uFEFF: hi\r\nid: 1\r\nevent: a\r\ndata: x\r\ndata:y\r\n\r\ndata\n\nretry: 20\rdata: é\r\rretry: no\nid: b\0d\ndata: z\n\ndata: cut";
    const bytes = new TextEncoder().encode(text);
    const expected: SseEvent[] = [
      { event: "a", data: "x\ny", id: "1" },
      { event: "message", data: "", id: "1" },
      { event: "message", data: "é", id: "1", retry: 20 },
      { event: "message", data: "z", id: "1", retry: 20 },
    ];
    for (const size of [1, 2, 3, 7, bytes.length]) {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
          c.close();
        },
      });
      expect(await collect(parseSse(body)), `chunk size ${size}`).toEqual(expected);
    }
  });

  it("bounds the size of an event", async () => {
    await expect(collect(parseSse(streamOf("data: ", "x".repeat(50)), 20))).rejects.toThrow(/exceeds 20/);
    await expect(collect(parseSse(streamOf("data: aaaaaaa\n".repeat(5)), 20))).rejects.toThrow(/exceeds 20/);
  });

  it("reconnects with Last-Event-ID and the server's retry delay, and stops on 204", async () => {
    const s = await h.serve((_q, res, { hit }) => {
      if (hit === 3) {
        res.statusCode = 204;
        return void res.end();
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`retry: 10\nid: ${hit}\ndata: n${hit}\n\n`);
      if (hit === 1) res.end();
      else setTimeout(() => res.destroy(), 200);
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const events = await collect(api.sse("/events"));
    expect(events.map((e) => e.data)).toEqual(["n1", "n2"]);
    expect(s.requests.map((r) => r.headers["last-event-id"])).toEqual([undefined, "1", "2"]);
    expect(s.requests[0]?.headers.accept).toBe("text/event-stream");
  });

  it("does not reconnect finite streams, errors or a wrong content type", async () => {
    const s = await h.serve((req, res) => {
      if (req.url === "/html") return void res.setHeader("content-type", "text/html").end("<p>");
      if (req.url === "/no") return json(res, 403, { message: "no" });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: done\n\n");
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    expect(await collect(api.sse("/chat", { method: "POST", body: { q: 1 } }))).toHaveLength(1);
    expect(s.requests[0]?.body).toBe('{"q":1}');
    expect(await rejection(collect(api.sse("/html")))).toMatchObject({ name: "ApiError", code: "PARSE_ERROR" });
    expect(await rejection(collect(api.sse("/no")))).toMatchObject({ status: 403, code: "HTTP_ERROR" });
    expect(s.hits).toBe(3);
  });

  it("gives up after maxAttempts without events", async () => {
    const s = await h.serve((_q, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).end());
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const err = await rejection(collect(api.sse("/x", { reconnect: { maxAttempts: 2, delayMs: 1 } })));
    expect(err.code).toBe("NETWORK_ERROR");
    expect(s.hits).toBe(3);
  });

  it("closes the connection on break, and reports abort and dispose", async () => {
    let closed = 0;
    const s = await h.serve((_q, res) => ticker(res, () => closed++));
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    for await (const e of api.sse("/a")) {
      expect(e.data).toBe("0");
      break;
    }
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 60);
    expect((await rejection(collect(api.sse("/b", { signal: ctl.signal })))).code).toBe("ABORTED");
    setTimeout(() => void api.dispose(), 60);
    expect((await rejection(collect(api.sse("/c")))).code).toBe("ENGINE_DISPOSED");
    await sleep(50);
    expect(closed).toBe(3);
  });

  it("an abort while waiting to reconnect ends promptly", async () => {
    const s = await h.serve((_q, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).end());
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 60);
    const err = await rejection(
      collect(api.sse("/x", { signal: ctl.signal, reconnect: { delayMs: 60_000, maxDelayMs: 60_000 } })),
    );
    expect(err.code).toBe("ABORTED");
  });
});

describe("NDJSON", () => {
  it("parses lines across chunks, skips blanks and accepts a missing final newline", async () => {
    expect(await collect(parseNdjson(streamOf('{"a":1}\n\n{"a"', ':2}\r\n{"a":3}')))).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
  });

  it("iterates, validates items and reports failures as ApiError", async () => {
    const s = await h.serve((req, res) => {
      if (req.url === "/404") return json(res, 404, { message: "gone" });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (req.url === "/cut") {
        res.write('{"v":1}\n');
        return void setTimeout(() => res.destroy(), 200);
      }
      res.end(req.url === "/bad" ? '{"v":1}\nnope\n' : '{"v":1}\n{"v":"x"}\n');
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    expect(await collect(api.ndjson("/ok"))).toEqual([{ v: 1 }, { v: "x" }]);
    expect((await rejection(collect(api.ndjson("/ok", { itemSchema: numberV })))).code).toBe("RESPONSE_VALIDATION");
    expect((await rejection(collect(api.ndjson("/bad")))).code).toBe("PARSE_ERROR");
    expect((await rejection(collect(api.ndjson("/cut")))).code).toBe("NETWORK_ERROR");
    expect((await rejection(collect(api.ndjson("/404")))).status).toBe(404);
  });
});

describe("download", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gae-dl-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const DATA = Buffer.from(Array.from({ length: 50_000 }, (_x, i) => i % 251));

  /** Serves DATA with ranges; `cuts` = connections dropped half-way. */
  function rangeServer(
    cuts: number,
    opts: { etag?: (hit: number) => string | undefined; ranges?: boolean; onCut?: (drop: () => void) => void } = {},
  ) {
    return h.serve((req, res, { hit }) => {
      const etag = opts.etag ? opts.etag(hit) : '"v1"';
      const m = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ""));
      const start = m && opts.ranges !== false && req.headers["if-range"] === etag ? Number(m[1]) : 0;
      const slice = DATA.subarray(start);
      res.writeHead(start ? 206 : 200, {
        "content-length": slice.length,
        ...(etag ? { etag } : {}),
        ...(start ? { "content-range": `bytes ${start}-${DATA.length - 1}/${DATA.length}` } : {}),
      });
      if (hit > cuts) return void res.end(slice);
      res.write(slice.subarray(0, 10_000));
      if (opts.onCut) opts.onCut(() => res.destroy());
      else setTimeout(() => res.destroy(), 200);
    });
  }

  it("resumes an interrupted transfer and leaves only the final file", async () => {
    // Cut only once the client has the data: a timer would race with it on a busy machine.
    let drop: (() => void) | undefined;
    const s = await rangeServer(2, {
      onCut: (d) => {
        drop = d;
      },
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const seen: number[] = [];
    const file = join(dir, "a.bin");
    const r = await api.download("/a", file, {
      onDownloadProgress: (p) => {
        seen.push(p.percent);
        if (p.transferred === 10_000 || p.transferred === 20_000) drop?.();
      },
    });
    expect(r).toMatchObject({ ok: true, status: 200, data: { file, bytes: DATA.length, resumed: true } });
    expect(readFileSync(file).equals(DATA)).toBe(true);
    expect(s.requests.map((q) => q.headers.range)).toEqual([undefined, "bytes=10000-", "bytes=20000-"]);
    expect(seen.at(-1)).toBe(1);
    expect(readdirSync(dir)).toEqual(["a.bin"]);
  });

  it("continues a partial file left by an earlier call", async () => {
    const s = await rangeServer(1);
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const file = join(dir, "a.bin");
    expect(await api.download("/a", file, { maxInterruptions: 0 })).toMatchObject({ ok: false, code: "NETWORK_ERROR" });
    expect(readdirSync(dir).sort()).toEqual(["a.bin.part", "a.bin.part.json"]);
    expect(await api.download("/a", file)).toMatchObject({ ok: true, data: { resumed: true } });
    expect(readFileSync(file).equals(DATA)).toBe(true);
  });

  it("starts over when the resource changed", async () => {
    const s = await rangeServer(1, { etag: (hit) => `"v${hit}"` });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const file = join(dir, "a.bin");
    expect(await api.download("/a", file)).toMatchObject({ ok: true, data: { bytes: DATA.length, resumed: false } });
    expect(readFileSync(file).equals(DATA)).toBe(true);
  });

  it("restarts without a validator, and gives up on a server that always drops", async () => {
    const s = await rangeServer(Number.POSITIVE_INFINITY, { etag: () => undefined });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    expect(await api.download("/a", join(dir, "a.bin"), { maxInterruptions: 1 })).toMatchObject({ ok: false });
    expect(s.hits).toBe(2);
    expect(s.requests[1]?.headers.range).toBeUndefined();
  });

  it("recovers from 416 and from an unusable 206", async () => {
    for (const status of [416, 206]) {
      const s = await h.serve((req, res, { hit }) => {
        if (req.headers.range) return void res.writeHead(status, { "content-range": "bytes 5-6/7" }).end("xx");
        res.writeHead(200, { "content-length": 4, "last-modified": "Wed, 21 Oct 2026 07:28:00 GMT" });
        if (hit > 1) return void res.end("full");
        res.write("fu");
        setTimeout(() => res.destroy(), 200);
      });
      const api = h.engine({ baseUrl: s.url, defaultAuth: false });
      const file = join(dir, `${status}.bin`);
      expect(await api.download("/a", file)).toMatchObject({ ok: true, data: { bytes: 4, resumed: false } });
      expect(readFileSync(file, "utf8")).toBe("full");
      expect(s.hits).toBe(3);
    }
  });

  it("enforces maxBytes (announced or not), and reports HTTP, write and abort errors", async () => {
    const s = await h.serve((req, res) => {
      if (req.url === "/404") return json(res, 404, { message: "gone" });
      if (req.url === "/hang") return void res.writeHead(200, { "content-length": 10 }).write("a");
      if (req.url === "/known") return void res.writeHead(200, { "content-length": 100 }).end("x".repeat(100));
      res.write("x".repeat(60));
      setTimeout(() => res.end("x".repeat(60)), 20);
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const file = join(dir, "f");
    for (const url of ["/known", "/chunked"]) {
      expect(await api.download(url, file, { maxBytes: 50 })).toMatchObject({ ok: false, code: "RESPONSE_TOO_LARGE" });
    }
    expect(await api.download("/404", file)).toMatchObject({ ok: false, status: 404 });
    expect(await api.download("/known", join(dir, "missing", "f"))).toMatchObject({ ok: false, code: "INTERNAL_ERROR" });
    expect(readdirSync(dir)).toEqual([]);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 60);
    expect(await api.download("/hang", file, { signal: ctl.signal })).toMatchObject({ ok: false, code: "ABORTED" });
    setTimeout(() => void api.dispose(), 60);
    expect(await api.download("/hang", file)).toMatchObject({ ok: false, code: "ENGINE_DISPOSED" });
  });
});
