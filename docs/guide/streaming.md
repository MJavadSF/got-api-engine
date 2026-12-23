# Streaming and downloads

## Server-sent events

```ts
for await (const e of api.sse("/events")) {
  console.log(e.event, e.id, JSON.parse(e.data));
}
```

Leaving the loop closes the connection. When the connection ends or drops, the
iterator reconnects with `Last-Event-ID`; it stops on a `204` response and
throws `ApiError` on permanent failures (4xx, wrong content type) or after
`reconnect.maxAttempts` attempts without an event.

```ts
// A finite stream, e.g. an LLM completion: POST never reconnects by default.
for await (const e of api.sse("/chat", { method: "POST", body: { prompt }, signal })) …

api.sse("/events", { reconnect: { maxAttempts: 20, delayMs: 500 }, lastEventId: saved });
api.sse("/one-shot", { reconnect: false });
```

## NDJSON

```ts
for await (const row of api.ndjson<Row>("/export", { itemSchema: Row })) …
```

## Downloads

```ts
const r = await api.download("/files/big.zip", "./big.zip", {
  onDownloadProgress: (p) => console.log(p.percent),
});
if (r.ok) console.log(r.data.file, r.data.bytes, r.data.resumed);
```

Data goes to `big.zip.part` and is renamed when complete. Interrupted transfers
continue with a `Range` request — also in a later call, or after a restart —
as long as the server sent a strong `ETag` or `Last-Modified`; a changed file
starts over. `maxBytes` limits the size, `resume: false` turns resuming off.
Do not download to the same path twice at the same time.

## Raw streams

```ts
const r = await api.get<ReadableStream<Uint8Array>>("/events", { responseType: "stream" });
if (r.ok) for await (const chunk of r.data) …
```

`parseSse(stream)` and `parseNdjson(stream)` work on any such stream.

## Timeouts and cancellation

| | Covers |
| --- | --- |
| `timeoutMs`, `totalTimeoutMs` | the time until the response headers |
| `streamIdleTimeoutMs` (60 s, `0` disables) | a read waiting for data; a slow reader never trips it |
| `signal`, `dispose()` | the stream until its end |

Always read a stream to its end or `cancel()` it, otherwise its connection stays open.
