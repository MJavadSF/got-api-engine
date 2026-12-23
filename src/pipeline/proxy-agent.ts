// ── Outgoing HTTP(S) proxy agents ────────────────────────────────
//
//   https target → CONNECT tunnel, TLS end-to-end with the target
//   http target  → absolute-form request to the proxy (RFC 9112 §3.2.2)
//
// With an SSRF guard, the proxy would resolve names out of our sight. So the
// name is resolved and checked here and the tunnel is opened to that exact
// address, for http targets too: what was checked is what gets connected.

import http, { type ClientRequest } from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { normalizeHost } from "../security/hosts";
import type { DnsLookupFn } from "../security/ssrf";
import type { ProxyConfig } from "../types/config";

export interface ProxyRoutes {
  http: URL | null;
  https: URL | null;
  /** Must this target be reached directly? */
  bypass: (host: string, port: number) => boolean;
}

type Env = Record<string, string | undefined>;

function parseProxyUrl(raw: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    // Reported below without the value: it may hold credentials.
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new TypeError("got-api-engine: `proxy` must be an http:// or https:// URL.");
  }
  return url;
}

/** curl-like `NO_PROXY` matcher: hosts with their subdomains, `host:port`, IPs, CIDR ranges, `*`. */
export function createNoProxyMatcher(input: string | string[] | undefined): (host: string, port: number) => boolean {
  const entries = (Array.isArray(input) ? input : (input ?? "").split(/[\s,]+/)).map((e) => e.trim()).filter(Boolean);
  const ranges = new net.BlockList();
  const names: Array<{ host: string; port: number | undefined }> = [];
  for (const entry of entries) {
    const [address = "", prefix] = entry.split("/", 2);
    const family = net.isIP(normalizeHost(address));
    if (prefix !== undefined && family) {
      ranges.addSubnet(normalizeHost(address), Number(prefix), family === 4 ? "ipv4" : "ipv6");
      continue;
    }
    const withPort = family === 6 ? null : /^(.+):(\d+)$/.exec(entry);
    const host = normalizeHost(withPort?.[1] ?? entry).replace(/^\*?\./, "");
    names.push({ host, port: withPort ? Number(withPort[2]) : undefined });
  }
  return (rawHost, port) => {
    const host = normalizeHost(rawHost);
    const family = net.isIP(host);
    if (family && ranges.check(host, family === 4 ? "ipv4" : "ipv6")) return true;
    return names.some((n) => {
      if (n.port !== undefined && n.port !== port) return false;
      return n.host === "*" || host === n.host || (!family && host.endsWith(`.${n.host}`));
    });
  };
}

export function resolveProxyRoutes(input: string | ProxyConfig, env: Env = process.env): ProxyRoutes | null {
  if (input !== "env") {
    const cfg = typeof input === "string" ? { url: input } : input;
    const url = parseProxyUrl(cfg.url);
    return { http: url, https: url, bypass: createNoProxyMatcher(cfg.noProxy) };
  }
  const read = (name: string): string | undefined => env[name.toLowerCase()] || env[name] || undefined;
  const all = read("ALL_PROXY");
  // Under CGI, HTTP_PROXY may come from a client's `Proxy:` header (httpoxy).
  const httpUrl = (env["REQUEST_METHOD"] ? env["http_proxy"] : read("HTTP_PROXY")) ?? all;
  const httpsUrl = read("HTTPS_PROXY") ?? all;
  if (!httpUrl && !httpsUrl) return null;
  return {
    http: httpUrl ? parseProxyUrl(httpUrl) : null,
    https: httpsUrl ? parseProxyUrl(httpsUrl) : null,
    bypass: createNoProxyMatcher(read("NO_PROXY")),
  };
}

export class ProxyConnectError extends Error {
  readonly code = "ERR_PROXY_CONNECT";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProxyConnectError";
  }
}

const portOf = (url: URL): number => Number(url.port || (url.protocol === "https:" ? 443 : 80));
const bracket = (host: string): string => (net.isIPv6(host) ? `[${host}]` : host);

function proxyAuthorization(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const pair = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
}

type SocketCallback = (err: Error | null, socket?: Duplex) => void;

/** Fields of the agent's connection options used here. */
interface Target extends Omit<tls.ConnectionOptions, "host" | "port"> {
  host?: string;
  port?: number | string;
}

interface Tunnel {
  proxy: URL;
  guardedLookup: DnsLookupFn | undefined;
  connectTimeoutMs: number;
}

function openTunnel(tunnel: Tunnel, host: string, port: number, cb: SocketCallback): void {
  const { proxy, connectTimeoutMs } = tunnel;
  const connect = (address: string): void => {
    const authority = `${bracket(address)}:${port}`;
    const auth = proxyAuthorization(proxy);
    let settled = false;
    const done: SocketCallback = (err, socket) => {
      if (settled) {
        socket?.destroy();
        return;
      }
      settled = true;
      cb(err, socket);
    };
    const req = (proxy.protocol === "https:" ? https : http).request({
      host: normalizeHost(proxy.hostname),
      port: portOf(proxy),
      method: "CONNECT",
      path: authority,
      headers: { Host: authority, ...(auth ? { "Proxy-Authorization": auth } : {}) },
      agent: false,
    });
    const timer = setTimeout(() => {
      req.destroy(new ProxyConnectError(`Proxy tunnel not established within ${connectTimeoutMs}ms.`));
    }, connectTimeoutMs);
    req.once("connect", (res, socket) => {
      clearTimeout(timer);
      if (res.statusCode === 200) return done(null, socket);
      socket.destroy();
      done(new ProxyConnectError(`Proxy refused the tunnel with status ${res.statusCode}.`));
    });
    // A proxy that answers CONNECT without switching protocols.
    req.once("response", (res) => {
      clearTimeout(timer);
      res.resume();
      req.destroy();
      done(new ProxyConnectError(`Proxy refused the tunnel with status ${res.statusCode}.`));
    });
    req.once("error", (err) => {
      clearTimeout(timer);
      done(err instanceof ProxyConnectError ? err : new ProxyConnectError("Could not connect to the proxy.", { cause: err }));
    });
    req.end();
  };

  if (!tunnel.guardedLookup || net.isIP(host)) connect(host);
  else {
    tunnel.guardedLookup(host, {}, (err, address) => {
      if (err) cb(err);
      else connect(Array.isArray(address) ? (address[0]?.address ?? host) : address);
    });
  }
}

export interface ProxyAgentOptions {
  http: http.AgentOptions;
  https: https.AgentOptions;
  guardedLookup: DnsLookupFn | undefined;
  connectTimeoutMs: number;
}

// `addRequest` / `createConnection` are the documented extension points of
// Node's agents but missing (or too narrow) in its types.
interface AgentInternals {
  addRequest(req: ClientRequest, options: Target): void;
  createConnection(options: Target, cb: SocketCallback): Duplex | undefined;
}
const internals = (proto: object): AgentInternals => proto as unknown as AgentInternals;

function hostPort(options: Target, fallback: number): { host: string; port: number } {
  return { host: normalizeHost(options.host ?? "localhost"), port: Number(options.port || fallback) };
}

export function createProxyAgents(
  input: string | ProxyConfig,
  opts: ProxyAgentOptions,
): { http: http.Agent; https: https.Agent } | null {
  const routes = resolveProxyRoutes(input);
  if (!routes) return null;
  const tunnelVia = (proxy: URL): Tunnel => ({
    proxy,
    guardedLookup: opts.guardedLookup,
    connectTimeoutMs: opts.connectTimeoutMs,
  });

  const httpAgent = new http.Agent(opts.http);
  const plain = internals(http.Agent.prototype);
  if (routes.http) {
    const proxy = routes.http;
    const auth = proxyAuthorization(proxy);
    Object.assign(httpAgent, {
      addRequest(this: http.Agent, req: ClientRequest, options: Target): void {
        const { host, port } = hostPort(options, 80);
        if (!opts.guardedLookup && !routes.bypass(host, port)) {
          req.path = `http://${bracket(host)}${port === 80 ? "" : `:${port}`}${req.path}`;
          if (auth) req.setHeader("Proxy-Authorization", auth);
        }
        plain.addRequest.call(this, req, options);
      },
      createConnection(this: http.Agent, options: Target, cb: SocketCallback): Duplex | undefined {
        const { host, port } = hostPort(options, 80);
        if (routes.bypass(host, port)) return plain.createConnection.call(this, options, cb);
        if (opts.guardedLookup) {
          openTunnel(tunnelVia(proxy), host, port, cb);
          return undefined;
        }
        const target = { host: normalizeHost(proxy.hostname), port: portOf(proxy) };
        return proxy.protocol === "https:"
          ? tls.connect({ ...target, ...(net.isIP(target.host) ? {} : { servername: target.host }) })
          : net.connect(target);
      },
    });
  }

  const httpsAgent = new https.Agent(opts.https);
  const secure = internals(https.Agent.prototype);
  if (routes.https) {
    const proxy = routes.https;
    Object.assign(httpsAgent, {
      createConnection(this: https.Agent, options: Target, cb: SocketCallback): Duplex | undefined {
        const { host, port } = hostPort(options, 443);
        if (routes.bypass(host, port)) return secure.createConnection.call(this, options, cb);
        openTunnel(tunnelVia(proxy), host, port, (err, socket) => {
          if (err) return cb(err);
          const { host: _host, port: _port, path: _path, ...tlsOptions } = options;
          cb(null, tls.connect({ ...tlsOptions, host, socket: socket as Duplex }));
        });
        return undefined;
      },
    });
  }
  return { http: httpAgent, https: httpsAgent };
}
