# پراکسی، redirect و کوکی

## پراکسی

```ts
createEngine({ baseUrl, proxy: "http://user:pass@proxy.corp:3128" });
createEngine({ baseUrl, proxy: { url: "http://proxy.corp:3128", noProxy: ["internal.corp", "10.0.0.0/8"] } });
createEngine({ baseUrl, proxy: "env" }); // HTTP_PROXY، HTTPS_PROXY، ALL_PROXY، NO_PROXY
```

مقصدهای HTTPS با `CONNECT` تونل می‌شوند، پس TLS سرتاسری می‌ماند. متغیرهای محیطی فقط با `"env"`
خوانده می‌شوند. با پراکسی، درخواست‌ها روی HTTP/1.1 می‌روند و اگر `agent` سفارشی بدهید همان استفاده
می‌شود. SOCKS پشتیبانی نمی‌شود.

با `ssrfProtection`، خود engine نام مقصد را resolve و بررسی می‌کند و از پراکسی می‌خواهد به همان
**آدرس** وصل شود. اگر پراکسی شما فقط نام host را قبول می‌کند یا فقط خودش می‌تواند آن را resolve کند،
`ssrfProtection: { checkResolvedAddresses: false }` بگذارید و محدودیت را در پراکسی اعمال کنید.

## Redirect

```ts
createEngine({ baseUrl, redirect: 3 });                    // حداکثر تعداد (پیش‌فرض ۵)
const r = await api.get("/login", { redirect: false });    // خود پاسخ 3xx
r.headers?.location;

(await api.get("/old")).meta?.redirects; // [{ status: 301, from, to }]
```

عبور از سقف کد `TOO_MANY_REDIRECTS` می‌دهد. آدرس‌های `meta.redirects` مخفی‌سازی نمی‌شوند؛ قبل از لاگ
کردن `meta` حواستان به URLهای امضاشده باشد.

## کوکی

```ts
import { CookieJar } from "tough-cookie";

const api = createEngine({ baseUrl, cookieJar: new CookieJar() });
await api.post("/login", credentials);
await api.get("/me"); // کوکی نشست ارسال می‌شود
```

هر jar یک هویت است: **engineی را که jar دارد بین کاربران مشترک نکنید.** به‌جای آن `cookieJar` را در هر
درخواست بدهید (`false` یعنی jar خود engine نادیده گرفته شود). کوکی‌ها بخشی از کلید کش و dedupe هستند.

`result.setCookies` مقدار خام هر `Set-Cookie` را جدا نگه می‌دارد؛ `headers["set-cookie"]` آن‌ها را به هم
می‌چسباند و نمی‌شود مطمئن جدایشان کرد.
