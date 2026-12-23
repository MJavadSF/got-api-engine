// Redirect policy, cookies, proxies, and regressions fixed in 4.1.0.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CookieJar } from "tough-cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateFromOpenApi } from "../src/cli/openapi";
import { createNoProxyMatcher, resolveProxyRoutes } from "../src/pipeline/proxy-agent";
import { recorder } from "../src/testing/index";
import { useHarness } from "./harness";
import { json, sleep } from "./server";

const h = useHarness();
const CERT = process.env.TEST_CERT_DIR;

describe("redirects", () => {
  const chain = () =>
    h.serve((req, res) => {
      const n = Number(req.url?.slice(1));
      if (n > 0) return void res.writeHead(n % 2 ? 302 : 307, { location: `/${n - 1}` }).end();
      json(res, 200, { done: true });
    });

  it("records the hops in meta.redirects (buffered and streamed)", async () => {
    const s = await chain();
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const redirects = [
      { status: 307, from: `${s.url}/2`, to: `${s.url}/1` },
      { status: 302, from: `${s.url}/1`, to: `${s.url}/0` },
    ];
    expect((await api.get("/2")).meta?.redirects).toEqual(redirects);
    const r = await api.get<ReadableStream>("/2", { responseType: "stream" });
    expect(r.meta?.redirects).toEqual(redirects);
    if (r.ok) await r.data.cancel();
    expect((await api.get("/0")).meta?.redirects).toBeUndefined();
  });

  it("redirect: false returns the 3xx, and is not confused with a followed request", async () => {
    const s = await chain();
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    const [raw, followed] = await Promise.all([api.get("/1", { redirect: false }), api.get("/1")]);
    expect(raw).toMatchObject({ ok: true, status: 302, headers: { location: "/0" } });
    expect(followed).toMatchObject({ ok: true, status: 200, data: { done: true } });
  });

  it("too many hops is a distinct error that is never retried", async () => {
    const s = await chain();
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, redirect: 2 });
    expect(await api.get("/3")).toMatchObject({ ok: false, code: "TOO_MANY_REDIRECTS", status: 502, meta: { attempts: 1 } });
    expect((await api.get("/3", { redirect: true })).ok).toBe(true);
  });
});

describe("cookies", () => {
  it("setCookies keeps cookies apart, on success and on errors", async () => {
    const cookies = ["a=1; Expires=Thu, 21 Oct 2027 07:28:00 GMT", "b=2"];
    const s = await h.serve((req, res) => {
      res.setHeader("set-cookie", cookies);
      json(res, req.url === "/bad" ? 401 : 200, {});
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false });
    expect(await api.get("/x")).toMatchObject({ ok: true, setCookies: cookies });
    expect(await api.get("/bad")).toMatchObject({ ok: false, setCookies: cookies });
    const next = h.next({ baseUrl: s.url, defaultAuth: false });
    const res = await next.handleRoute(new Request("http://app.test/x"), {
      endpoint: "/x",
      forwardResponseHeaders: ["set-cookie"],
    });
    expect(res.headers.getSetCookie()).toEqual(cookies);
    const without = await next.handleRoute(new Request("http://app.test/x"), { endpoint: "/x" });
    expect(without.headers.getSetCookie()).toEqual([]);
  });

  it("stores and sends cookies with a tough-cookie jar, and keys the cache by them", async () => {
    const s = await h.serve((req, res) => {
      if (req.url === "/login") return json(res, 200, {}, { "set-cookie": "sid=42; Path=/" });
      json(res, 200, { cookie: req.headers.cookie ?? null });
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, cookieJar: new CookieJar(), cache: { enabled: true } });
    expect(await api.get("/me")).toMatchObject({ data: { cookie: null } });
    await api.post("/login");
    expect(await api.get("/me")).toMatchObject({ data: { cookie: "sid=42" } }); // not the anonymous copy
    expect((await api.get("/me")).meta?.cached).toBe(true);
    expect(await api.get("/me", { cookieJar: false })).toMatchObject({ data: { cookie: null } });
  });

  it("a failing jar is reported, not sent without cookies", async () => {
    const s = await h.serve((_q, res) => json(res, 200, {}));
    const cookieJar = { getCookieString: () => Promise.reject(new Error("disk")), setCookie: async () => undefined };
    expect(await h.engine({ baseUrl: s.url, defaultAuth: false, cookieJar }).get("/")).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(s.hits).toBe(0);
  });
});

describe("proxy", () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
    vi.unstubAllEnvs();
  });

  /** A forward proxy that logs what it was asked for. */
  async function startProxy(opts: { refuse?: number; hang?: boolean } = {}) {
    const log: Array<{ line: string; auth: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      log.push({ line: `${req.method} ${req.url}`, auth: req.headers["proxy-authorization"] });
      const u = new URL(req.url ?? "");
      const headers = { ...req.headers };
      delete headers["proxy-authorization"];
      req.pipe(
        http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers }, (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        }),
      );
    });
    const sockets = new Set<net.Socket>();
    server.on("connection", (c) => sockets.add(c));
    server.on("connect", (req, client: net.Socket) => {
      log.push({ line: `CONNECT ${req.url}`, auth: req.headers["proxy-authorization"] });
      client.on("error", () => undefined);
      if (opts.hang) return;
      if (opts.refuse) return void client.end(`HTTP/1.1 ${opts.refuse} No\r\nContent-Length: 0\r\n\r\n`);
      const [host, port] = (req.url ?? "").split(":");
      const up = net.connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 OK\r\n\r\n");
        up.pipe(client).pipe(up);
      });
      up.on("error", () => client.destroy());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => {
      for (const c of sockets) c.destroy();
      server.close();
    });
    return { port: (server.address() as AddressInfo).port, log };
  }

  it("sends absolute-form requests for http targets, with credentials", async () => {
    const p = await startProxy();
    const s = await h.serve((req, res, { body }) =>
      json(res, 200, { url: req.url, body, leaked: req.headers["proxy-authorization"] }),
    );
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, proxy: `http://us%40er:p%3Aw@127.0.0.1:${p.port}` });
    expect(await api.post("/a?b=1", { x: 1 })).toMatchObject({ ok: true, data: { url: "/a?b=1", body: '{"x":1}' } });
    expect(p.log).toEqual([{ line: `POST ${s.url}/a?b=1`, auth: `Basic ${Buffer.from("us@er:p:w").toString("base64")}` }]);
  });

  it("noProxy targets are reached directly", async () => {
    const p = await startProxy();
    const s = await h.serve((_q, res) => json(res, 200, {}));
    const api = h.engine({
      baseUrl: s.url,
      defaultAuth: false,
      proxy: { url: `http://127.0.0.1:${p.port}`, noProxy: "127.0.0.0/8" },
    });
    expect((await api.get("/x")).ok).toBe(true);
    expect(p.log).toEqual([]);
  });

  it.skipIf(!CERT)("tunnels https with CONNECT and still verifies the target's certificate", async () => {
    const p = await startProxy();
    const server = https.createServer({ key: readFileSync(`${CERT}/k.pem`), cert: readFileSync(`${CERT}/c.pem`) }, (_q, res) =>
      json(res, 200, { secure: true }),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const cfg = {
      baseUrl: `https://localhost:${port}`,
      defaultAuth: false,
      retryLimit: 0,
      http2: true,
      proxy: `http://127.0.0.1:${p.port}`,
    };
    const api = h.engine({ ...cfg, tls: { ca: readFileSync(`${CERT}/c.pem`) } });
    expect(await api.get("/x")).toMatchObject({ ok: true, data: { secure: true } });
    expect(await api.get("/y")).toMatchObject({ ok: true });
    expect(p.log.map((l) => l.line)).toEqual([`CONNECT localhost:${port}`]); // tunnel reused
    expect(await h.engine(cfg).get("/x")).toMatchObject({ ok: false, code: "NETWORK_ERROR" }); // untrusted CA
  });

  it("reports a refused, unreachable or stuck proxy; a request never sent may be retried", async () => {
    const refused = await startProxy({ refuse: 407 });
    const api = h.engine({
      baseUrl: "https://example.test",
      defaultAuth: false,
      proxy: `http://127.0.0.1:${refused.port}`,
      retry: { limit: 1, baseDelayMs: 1 },
    });
    expect(await api.post("/x", {})).toMatchObject({
      ok: false,
      code: "NETWORK_ERROR",
      details: { cause: expect.stringContaining("407") },
      meta: { attempts: 2 },
    });
    const base = { baseUrl: "https://example.test", defaultAuth: false, retryLimit: 0 };
    expect(await h.engine({ ...base, proxy: "http://127.0.0.1:1" }).get("/")).toMatchObject({ code: "NETWORK_ERROR" });
    const stuck = await startProxy({ hang: true });
    const r = await h.engine({ ...base, timeoutMs: 100, proxy: `http://127.0.0.1:${stuck.port}` }).get("/");
    expect(r.ok).toBe(false);
  });

  it("with SSRF protection, names are checked here and the tunnel goes to the checked address", async () => {
    const p = await startProxy();
    const s = await h.serve((_q, res) => json(res, 200, {}));
    const proxy = `http://127.0.0.1:${p.port}`;
    // Resolves to 127.0.0.1 → blocked before the proxy hears about it.
    const guarded = h.engine({
      baseUrl: "http://localtest.invalid",
      defaultAuth: false,
      retryLimit: 0,
      proxy,
      ssrfProtection: true,
    });
    expect((await guarded.get("/")).ok).toBe(false);
    expect(await guarded.get(`${s.url}/x`)).toMatchObject({ code: "SSRF_BLOCKED" });
    expect(p.log).toEqual([]);
    const allowed = h.engine({
      baseUrl: `http://localhost:${s.port}`,
      defaultAuth: false,
      proxy,
      ssrfProtection: { allowHosts: ["localhost"] },
    });
    await allowed.get("/x");
    expect(p.log[0]?.line).toMatch(/^CONNECT (127\.0\.0\.1|\[::1\]):/);
  });

  it('"env" reads the usual variables', async () => {
    const p = await startProxy();
    const s = await h.serve((_q, res) => json(res, 200, {}));
    for (const name of [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ])
      vi.stubEnv(name, "");
    expect((await h.engine({ baseUrl: s.url, defaultAuth: false, proxy: "env" }).get("/direct")).ok).toBe(true);
    vi.stubEnv("HTTP_PROXY", `127.0.0.1:${p.port}`);
    expect((await h.engine({ baseUrl: s.url, defaultAuth: false, proxy: "env" }).get("/via")).ok).toBe(true);
    expect(p.log.map((l) => l.line)).toEqual([`GET ${s.url}/via`]);
  });

  it("resolves routes per scheme, ignores HTTP_PROXY under CGI and never echoes a bad URL", () => {
    const env = { HTTP_PROXY: "http://evil", http_proxy: "http://a:1", HTTPS_PROXY: "http://b:2", NO_PROXY: "x.test" };
    const r = resolveProxyRoutes("env", env);
    expect([r?.http?.host, r?.https?.host, r?.bypass("a.x.test", 80)]).toEqual(["a:1", "b:2", true]);
    expect(resolveProxyRoutes("env", { REQUEST_METHOD: "GET", HTTP_PROXY: "http://evil" })).toBeNull();
    expect(resolveProxyRoutes("env", { ALL_PROXY: "http://c:3" })?.https?.host).toBe("c:3");
    expect(() => resolveProxyRoutes("socks5://user:secret@h")).toThrow(/^(?!.*secret).*http:\/\/ or https:\/\//);
    expect(() => resolveProxyRoutes("http://us er:secret@[bad")).toThrow(/^(?!.*secret)/);
  });

  it("matches NO_PROXY entries", () => {
    const m = createNoProxyMatcher("example.com, .internal.test *.corp.test api.test:8443,10.0.0.0/8,::1,fd00::/8");
    const yes: Array<[string, number]> = [
      ["example.com", 443],
      ["a.EXAMPLE.com", 80],
      ["db.internal.test", 80],
      ["x.corp.test", 80],
      ["api.test", 8443],
      ["10.1.2.3", 80],
      ["[::1]", 80],
      ["fd00::5", 80],
    ];
    for (const [host, port] of yes) expect(m(host, port), host).toBe(true);
    const no: Array<[string, number]> = [
      ["notexample.com", 80],
      ["api.test", 443],
      ["11.0.0.1", 80],
    ];
    for (const [host, port] of no) expect(m(host, port), host).toBe(false);
    expect(createNoProxyMatcher(["*"])("any", 1)).toBe(true);
    expect(createNoProxyMatcher(undefined)("any", 1)).toBe(false);
  });
});

describe("4.1.0 regressions", () => {
  it("hedge.max starts that many extra attempts, and a failing one does not end the race", async () => {
    const s = await h.serve(async (req, res, { hit }) => {
      if (hit === 2) return void req.socket.destroy();
      await sleep(hit === 1 ? 1000 : hit === 3 ? 400 : 20);
      json(res, 200, { hit });
    });
    const api = h.engine({ baseUrl: s.url, defaultAuth: false, hedge: { afterMs: 40, minDelayMs: 0, max: 3 } });
    expect(await api.get("/x")).toMatchObject({ ok: true, data: { hit: 4 }, meta: { hedged: true } });
    expect(s.hits).toBe(4);
    expect(api.getMetrics()?.hedgeCount).toBe(3);
  });

  it("recorder replays binary bodies as Buffers and leaves streams alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gae-rec-"));
    try {
      const s = await h.serve(
        (_q, res) => void res.setHeader("content-type", "application/octet-stream").end(Buffer.from([1, 2, 255])),
      );
      const mk = () => h.engine({ baseUrl: s.url, defaultAuth: false, middleware: [recorder({ dir })] });
      await mk().get("/bin");
      expect(await mk().get("/bin")).toMatchObject({ ok: true, data: Buffer.from([1, 2, 255]) });
      expect(s.hits).toBe(1);
      const r = await mk().get<ReadableStream>("/other", { responseType: "stream" });
      expect(r.ok && r.data).toBeInstanceOf(ReadableStream);
      if (r.ok) await r.data.cancel();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("toCurl shows the readable body even with compressRequest, and skips binary bodies", async () => {
    const api = h.engine({ baseUrl: "http://x.test", defaultAuth: false, compressRequest: { threshold: 1 } });
    const curl = await api.toCurl({ endpoint: "/a", method: "POST", body: { a: "سلام" } });
    expect(curl).toContain(`--data-raw '{"a":"سلام"}'`);
    expect(curl).not.toMatch(/content-encoding/i);
    expect(await api.toCurl({ endpoint: "/a", method: "POST", body: Buffer.from([0, 255]) })).toContain("# binary body omitted");
  });

  it("codegen follows $ref parameters, bodies and responses, 2XX, and renames invalid path names", () => {
    const content = (type: string) => ({ content: { "application/json": { schema: { type } } } });
    const code = generateFromOpenApi({
      openapi: "3.0.0",
      components: {
        parameters: { Page: { name: "page", in: "query", schema: { type: "integer" } } },
        requestBodies: { B: content("string") },
        responses: { R: content("number") },
      },
      paths: {
        "/u/{user-id}": {
          parameters: [{ name: "page", in: "query", schema: { type: "string" } }],
          post: {
            operationId: "mk",
            parameters: [{ $ref: "#/components/parameters/Page" }],
            requestBody: { $ref: "#/components/requestBodies/B" },
            responses: { "200": { $ref: "#/components/responses/R" } },
          },
          get: { operationId: "wild", responses: { "2XX": content("boolean") } },
        },
      },
    });
    expect(code).toContain("export type MkResponse = number;");
    expect(code).toContain("export type MkBody = string;");
    expect(code).toContain("export type MkQuery = { page?: number };");
    expect(code).toContain("export type WildResponse = boolean;");
    expect(code).toContain('path: "/u/:user_id"');
    const broken = { paths: { "/x": { get: { responses: { "200": { $ref: "#/nope" } } } } } };
    expect(() => generateFromOpenApi(broken)).toThrow("Unresolved $ref: #/nope");
    const external = { paths: { "/x": { get: { responses: { "200": { $ref: "other.json#/a" } } } } } };
    expect(() => generateFromOpenApi(external)).toThrow(/External/);
  });

  it("toCurl and invalidateCache leave no live request behind", async () => {
    const api = h.engine({ baseUrl: "http://x.test", defaultAuth: false, cache: { enabled: true } });
    await api.toCurl({ endpoint: "/a" });
    await api.invalidateCache("GET", "/a");
    const { rt } = api as unknown as { rt: { cancellations: { size: number } } };
    expect(rt.cancellations.size).toBe(0);
  });
});
