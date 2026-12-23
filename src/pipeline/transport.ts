// ── Transport: one upstream attempt over got ─────────────────────
//
// Adds what got does not do for us: a response-size ceiling, credential
// stripping on redirects to foreign origins, phase timings, progress
// callbacks and Web-stream responses.

import http from "node:http";
import type { ClientHttp2Session } from "node:http2";
import https from "node:https";
import type { Readable } from "node:stream";
import got, { type Got, type OptionsInit, type Response } from "got";
import { Cancellation } from "../core/cancellation";
import { ResponseTooLargeError, timeoutError } from "../errors/classify";
import { toBuffer } from "../http/decode";
import { deleteHeader, flattenHeaders } from "../http/headers";
import { toTimings } from "../http/misc";
import { assertRedirectAllowed, buildGuardedLookup, type DnsLookupFn } from "../security/ssrf";
import type { AgentOptions, EngineConfig, TimeoutConfig } from "../types/config";
import type { CookieJarLike, HeaderMap, HttpMethod, Progress, RedirectHop, Timings } from "../types/http";
import type { EncodedBody } from "../types/middleware";
import type { SsrfConfig } from "../types/security";
import { Http2Pool, type Http2PoolOptions } from "./http2-pool";
import { createProxyAgents } from "./proxy-agent";
import { toWebStream } from "./web-stream";

export interface AttemptRequest {
  url: string;
  method: HttpMethod;
  headers: HeaderMap;
  body: EncodedBody;
  timeoutMs: number;
  signal: AbortSignal;
  maxResponseBytes: number;
  stream: boolean;
  streamIdleTimeoutMs: number;
  maxRedirects: number;
  cookieJar: CookieJarLike | undefined;
  /** Header names that must not follow a redirect to `!allowCredentials(url)`. */
  credentialHeaders: readonly string[];
  allowCredentials: (url: URL) => boolean;
  onUploadProgress?: ((p: Progress) => void) | undefined;
  onDownloadProgress?: ((p: Progress) => void) | undefined;
}

export interface AttemptResponse {
  status: number;
  headers: HeaderMap;
  /** Buffer, or a Web stream when `stream: true`. */
  body: Buffer | ReadableStream<Uint8Array>;
  timings: Timings | undefined;
  redirects: RedirectHop[];
  setCookies: string[] | undefined;
  /** Settles once a streamed body is finished, failed or cancelled. */
  closed?: Promise<void>;
}

interface RedirectContext {
  credentialHeaders: readonly string[];
  allowCredentials: (url: URL) => boolean;
  hops: RedirectHop[];
}

interface StreamHead {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  timings?: { phases?: Record<string, number> };
}

export interface TransportOptions {
  config: EngineConfig;
  ssrf: SsrfConfig | null;
  rejectUnauthorized: boolean;
  timeouts: TimeoutConfig | undefined;
  agentOptions: Required<AgentOptions>;
}

export class Transport {
  private readonly client: Got;
  private proxied = false;
  private readonly agents: { http: http.Agent; https: https.Agent | null; owned: boolean };
  /** Engine-owned HTTP/2 sessions (see http2-pool.ts); null when http2 is off. */
  private readonly h2: Http2Pool | null;

  constructor(private readonly opts: TransportOptions) {
    const { config, ssrf, rejectUnauthorized } = opts;
    const guardedLookup = ssrf?.checkResolvedAddresses ? buildGuardedLookup(ssrf) : undefined;
    this.agents = this.createAgents(guardedLookup);
    this.h2 =
      config.http2 && !config.agent?.https && !this.proxied
        ? new Http2Pool({
            tls: config.tls,
            rejectUnauthorized,
            ...(guardedLookup ? { lookup: guardedLookup as unknown as NonNullable<Http2PoolOptions["lookup"]> } : {}),
            connectTimeoutMs: opts.timeouts?.connect ?? config.timeoutMs ?? 10_000,
            idleTimeoutMs: opts.agentOptions.idleTimeoutMs,
          })
        : null;

    const tls = config.tls;
    const gotOptions: OptionsInit = {
      agent: this.agents.https ? { http: this.agents.http, https: this.agents.https } : { http: this.agents.http },
      https: {
        rejectUnauthorized,
        ...(tls?.ca ? { certificateAuthority: tls.ca } : {}),
        ...(tls?.cert ? { certificate: tls.cert } : {}),
        ...(tls?.key ? { key: tls.key } : {}),
        ...(tls?.passphrase ? { passphrase: tls.passphrase } : {}),
        minVersion: tls?.minVersion ?? "TLSv1.2",
      },
      responseType: "buffer",
      retry: { limit: 0 }, // the engine owns retries
      throwHttpErrors: false,
      hooks: { beforeRedirect: [(options, response) => this.guardRedirect(options, response)] },
      // HTTP/2 goes through our own pool via `h2session`; got's global pool is never used.
      ...(config.dnsCache ? { dnsCache: true } : {}),
    };
    if (guardedLookup) {
      gotOptions.dnsLookup = guardedLookup as unknown as NonNullable<OptionsInit["dnsLookup"]>;
    }
    this.client = got.extend(gotOptions);
  }

  private createAgents(guardedLookup: DnsLookupFn | undefined): { http: http.Agent; https: https.Agent | null; owned: boolean } {
    const { config, agentOptions, rejectUnauthorized } = this.opts;
    if (config.agent?.http || config.agent?.https) {
      return { http: config.agent.http ?? new http.Agent(), https: config.agent.https ?? null, owned: false };
    }
    const base = {
      keepAlive: true,
      keepAliveMsecs: agentOptions.keepAliveMsecs,
      maxSockets: agentOptions.maxSockets,
      maxFreeSockets: agentOptions.maxFreeSockets,
      timeout: agentOptions.idleTimeoutMs,
    };
    const tls = config.tls;
    const secure: https.AgentOptions = {
      ...base,
      rejectUnauthorized,
      minVersion: tls?.minVersion ?? "TLSv1.2",
      ...(tls?.ca ? { ca: tls.ca } : {}),
      ...(tls?.cert ? { cert: tls.cert } : {}),
      ...(tls?.key ? { key: tls.key } : {}),
      ...(tls?.passphrase ? { passphrase: tls.passphrase } : {}),
    };
    const proxy = config.proxy
      ? createProxyAgents(config.proxy, {
          http: base,
          https: secure,
          guardedLookup,
          connectTimeoutMs: this.opts.timeouts?.connect ?? config.timeoutMs ?? 10_000,
        })
      : null;
    if (proxy) {
      this.proxied = true;
      return { ...proxy, owned: true };
    }
    // The https agent is also used with `http2: true` for origins that negotiate HTTP/1.1.
    return { http: new http.Agent(base), https: new https.Agent(secure), owned: true };
  }

  private guardRedirect(
    options: { url?: URL | string | undefined; headers: Record<string, unknown>; context: Record<string, unknown> },
    response: { requestUrl?: URL | undefined; url?: string; statusCode?: number },
  ): void {
    const target = options.url ? new URL(options.url) : undefined;
    if (!target) return;
    if (this.opts.ssrf) assertRedirectAllowed(target, response.requestUrl, this.opts.ssrf);
    const ctx = options.context["gae"] as RedirectContext | undefined;
    // `response.url` is the URL of this hop; `requestUrl` stays the first one.
    ctx?.hops.push({
      status: response.statusCode ?? 0,
      from: response.url ?? String(response.requestUrl ?? ""),
      to: target.href,
    });
    if (ctx && !ctx.allowCredentials(target)) {
      for (const name of ctx.credentialHeaders) deleteHeader(options.headers as HeaderMap, name);
    }
  }

  /** Synchronous unless an HTTP/2 session has to be resolved (saves an await per request). */
  private gotOptions(req: AttemptRequest, signal: AbortSignal, hops: RedirectHop[]): OptionsInit | Promise<OptionsInit> {
    if (this.h2)
      return this.h2.get(new URL(req.url), signal).then((h2session) => this.buildOptions(req, signal, hops, h2session));
    return this.buildOptions(req, signal, hops, null);
  }

  private buildOptions(
    req: AttemptRequest,
    signal: AbortSignal,
    hops: RedirectHop[],
    h2session: ClientHttp2Session | null,
  ): OptionsInit {
    const t = this.opts.timeouts;
    const body = req.body;
    return {
      ...(h2session ? { h2session } : {}),
      method: req.method,
      headers: req.headers,
      signal,
      // Streams: `sendStream` limits the time to headers, the idle timeout covers the body.
      timeout: req.stream ? { ...t } : { request: req.timeoutMs, ...t },
      followRedirect: req.maxRedirects > 0,
      maxRedirects: req.maxRedirects,
      ...(req.cookieJar ? { cookieJar: req.cookieJar as NonNullable<OptionsInit["cookieJar"]> } : {}),
      context: { gae: { credentialHeaders: req.credentialHeaders, allowCredentials: req.allowCredentials, hops } },
      ...(body.kind === "bytes" || body.kind === "form" ? { body: body.data } : {}),
      ...(body.kind === "stream" ? { body: body.data as Readable } : {}),
    };
  }

  /** Send one attempt. Throws transport errors (classified by the caller). */
  async send(req: AttemptRequest): Promise<AttemptResponse> {
    return req.stream ? this.sendStream(req) : this.sendBuffered(req);
  }

  private async sendBuffered(req: AttemptRequest): Promise<AttemptResponse> {
    // Per-attempt cancellation: the request signal, plus our own abort when the body is too large.
    const attempt = new Cancellation().follow(req.signal, "caller");
    const signal = attempt.signal;
    let tooLarge = false;
    const max = req.maxResponseBytes;

    const hops: RedirectHop[] = [];
    const base = this.gotOptions(req, signal, hops);
    const options = base instanceof Promise ? await base : base;
    const promise = this.client(req.url, { ...options, responseType: "buffer" });
    promise.on("response", (res: { headers: Record<string, unknown> }) => {
      const len = Number(res.headers["content-length"]);
      if (Number.isFinite(len) && len > max) {
        tooLarge = true;
        attempt.abort("local");
      }
    });
    promise.on("downloadProgress", (p: Progress) => {
      if (p.transferred > max && !tooLarge) {
        tooLarge = true;
        attempt.abort("local");
      }
      req.onDownloadProgress?.(p);
    });
    if (req.onUploadProgress) promise.on("uploadProgress", req.onUploadProgress);

    try {
      const res = (await promise) as Response<Uint8Array>;
      if (tooLarge) throw new ResponseTooLargeError(max);
      return {
        status: res.statusCode,
        headers: flattenHeaders(res.headers as Record<string, string | string[] | undefined>),
        body: toBuffer(res.body),
        timings: toTimings(res.timings?.phases),
        redirects: hops,
        setCookies: res.headers["set-cookie"],
      };
    } catch (err) {
      if (tooLarge) throw new ResponseTooLargeError(max);
      throw err;
    } finally {
      attempt.release();
    }
  }

  private async sendStream(req: AttemptRequest): Promise<AttemptResponse> {
    const attempt = new Cancellation().follow(req.signal, "caller");
    const hops: RedirectHop[] = [];
    let options: OptionsInit;
    try {
      options = await this.gotOptions(req, attempt.signal, hops);
    } catch (err) {
      attempt.release();
      throw err;
    }
    return new Promise((resolve, reject) => {
      const stream = this.client.stream(req.url, { ...options, isStream: true } as never) as unknown as Readable & {
        on(event: "response", fn: (res: StreamHead) => void): unknown;
      };
      let settled = false;
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        attempt.release();
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(timeoutError(`Timeout awaiting response headers for ${req.timeoutMs}ms`));
        stream.destroy();
      }, req.timeoutMs);

      // Stays attached: an error between the headers and the first read must not be unhandled.
      stream.on("error", fail);
      if (req.onDownloadProgress) stream.on("downloadProgress", req.onDownloadProgress);
      if (req.onUploadProgress) stream.on("uploadProgress", req.onUploadProgress);
      stream.on("response", (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const { body, closed } = toWebStream(stream, req.streamIdleTimeoutMs);
        void closed.then(() => attempt.release());
        const cookies = res.headers["set-cookie"];
        resolve({
          status: res.statusCode,
          headers: flattenHeaders(res.headers),
          body,
          closed,
          timings: toTimings(res.timings?.phases),
          redirects: hops,
          setCookies: typeof cookies === "string" ? [cookies] : cookies,
        });
      });
    });
  }

  destroy(): void {
    this.h2?.destroy();
    if (!this.agents.owned) return;
    this.agents.http.destroy();
    this.agents.https?.destroy();
  }
}

/** Read a Web stream into a Buffer, up to `max` bytes (for error bodies). */
export async function readStreamLimited(stream: ReadableStream<Uint8Array>, max = 64 * 1024): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      size += value.byteLength;
      if (size >= max) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, max);
}
