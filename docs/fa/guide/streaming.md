# استریم و دانلود

## Server-sent events

```ts
for await (const e of api.sse("/events")) {
  console.log(e.event, e.id, JSON.parse(e.data));
}
```

با خروج از حلقه اتصال بسته می‌شود. اگر اتصال تمام یا قطع شود، با `Last-Event-ID` دوباره وصل می‌شود.
با پاسخ `204` متوقف می‌شود و در خطای دائمی (4xx یا content type اشتباه) یا بعد از
`reconnect.maxAttempts` تلاش بدون دریافت event، ‏`ApiError` پرتاب می‌کند.

```ts
// استریم محدود، مثل پاسخ LLM: ‏POST به‌صورت پیش‌فرض دوباره وصل نمی‌شود
for await (const e of api.sse("/chat", { method: "POST", body: { prompt }, signal })) …

api.sse("/events", { reconnect: { maxAttempts: 20, delayMs: 500 }, lastEventId: saved });
api.sse("/one-shot", { reconnect: false });
```

## NDJSON

```ts
for await (const row of api.ndjson<Row>("/export", { itemSchema: Row })) …
```

## دانلود

```ts
const r = await api.download("/files/big.zip", "./big.zip", {
  onDownloadProgress: (p) => console.log(p.percent),
});
if (r.ok) console.log(r.data.file, r.data.bytes, r.data.resumed);
```

داده در `big.zip.part` نوشته می‌شود و بعد از کامل شدن تغییر نام می‌دهد. دانلود قطع‌شده با `Range` ادامه
پیدا می‌کند، حتی در فراخوانی بعدی یا بعد از اجرای دوباره‌ی برنامه؛ به شرطی که سرور `ETag` قوی یا
`Last-Modified` فرستاده باشد. اگر فایل روی سرور عوض شده باشد، دانلود از اول شروع می‌شود. `maxBytes`
سقف حجم است و `resume: false` ادامه دادن را خاموش می‌کند. هم‌زمان دو دانلود روی یک مسیر انجام ندهید.

## استریم خام

```ts
const r = await api.get<ReadableStream<Uint8Array>>("/events", { responseType: "stream" });
if (r.ok) for await (const chunk of r.data) …
```

`parseSse(stream)` و `parseNdjson(stream)` روی هر استریمی از این نوع کار می‌کنند.

## timeout و لغو

| گزینه | محدوده |
| --- | --- |
| `timeoutMs`، `totalTimeoutMs` | تا رسیدن هدرهای پاسخ |
| `streamIdleTimeoutMs` (۶۰ ثانیه؛ `0` یعنی خاموش) | انتظار برای رسیدن داده؛ کند بودن خواننده اثری ندارد |
| `signal`، `dispose()` | تا پایان استریم |

استریم را همیشه تا آخر بخوانید یا `cancel()` کنید، وگرنه اتصال باز می‌ماند.
