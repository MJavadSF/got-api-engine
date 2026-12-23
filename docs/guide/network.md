# Proxies, redirects and cookies

## Proxy

```ts
createEngine({ baseUrl, proxy: "http://user:pass@proxy.corp:3128" });
createEngine({ baseUrl, proxy: { url: "http://proxy.corp:3128", noProxy: ["internal.corp", "10.0.0.0/8"] } });
createEngine({ baseUrl, proxy: "env" }); // HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY
```

HTTPS targets are tunnelled with `CONNECT`, so TLS stays end-to-end. Environment
variables are only read with `"env"`. Requests use HTTP/1.1 while a proxy is
configured, and a custom `agent` takes precedence. SOCKS is not supported.

With `ssrfProtection`, target names are resolved and checked by the engine, and
the proxy is asked to connect to the checked **address**. If your proxy only
allows host names, or only it can resolve them, set
`ssrfProtection: { checkResolvedAddresses: false }` and filter in the proxy.

## Redirects

```ts
createEngine({ baseUrl, redirect: 3 });                    // max hops (default 5)
const r = await api.get("/login", { redirect: false });    // the 3xx itself
r.headers?.location;

(await api.get("/old")).meta?.redirects; // [{ status: 301, from, to }]
```

Too many hops → `TOO_MANY_REDIRECTS`. Hop URLs are not redacted: mind signed
URLs before you log `meta`.

## Cookies

```ts
import { CookieJar } from "tough-cookie";

const api = createEngine({ baseUrl, cookieJar: new CookieJar() });
await api.post("/login", credentials);
await api.get("/me"); // sends the session cookie
```

A jar is one identity: **never share an engine with a jar between users.** Use
`cookieJar` per request instead (`false` ignores the engine's jar). Cookies are
part of the cache and dedupe keys.

`result.setCookies` holds the raw `Set-Cookie` values, one per cookie;
`headers["set-cookie"]` joins them and cannot be split reliably.
