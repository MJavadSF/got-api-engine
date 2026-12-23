// ── Incremental parsers: server-sent events and NDJSON ───────────

import { ResponseTooLargeError } from "../errors/classify";

export interface SseEvent {
  /** Event type. @default "message" */
  event: string;
  data: string;
  /** Last event id seen on the stream ("" when none). */
  id: string;
  /** Reconnection delay requested by the server so far (ms). */
  retry?: number;
}

/** Decoded lines of a byte stream. `cr`: a lone CR also ends a line (SSE). */
async function* lines(stream: ReadableStream<Uint8Array>, maxBytes: number, cr: boolean): AsyncGenerator<string> {
  const decoder = new TextDecoder(); // strips a leading BOM
  const reader = stream.getReader();
  const eol = cr ? /\r\n|\n|\r/g : /\r?\n/g;
  let buffer = "";
  let skipLf = false; // the previous chunk ended in CR: a leading LF belongs to it
  try {
    for (;;) {
      const { done, value } = await reader.read();
      let text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (skipLf && text) {
        if (text.startsWith("\n")) text = text.slice(1);
        skipLf = false;
      }
      if (cr && text.endsWith("\r")) skipLf = true;
      // Search only the new text (plus one character for a split CRLF).
      eol.lastIndex = Math.max(0, buffer.length - 1);
      buffer += text;
      let start = 0;
      for (let m = eol.exec(buffer); m; m = eol.exec(buffer)) {
        yield buffer.slice(start, m.index);
        start = m.index + m[0].length;
      }
      buffer = buffer.slice(start);
      if (buffer.length > maxBytes) throw new ResponseTooLargeError(maxBytes);
      if (done) {
        if (buffer) yield buffer;
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const DEFAULT_MAX = 10 * 1024 * 1024;

/** Parse a `text/event-stream` body (WHATWG HTML §9.2.6). `maxEventBytes` bounds one event. */
export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
  maxEventBytes = DEFAULT_MAX,
): AsyncGenerator<SseEvent, void, undefined> {
  let event = "";
  let data: string[] = [];
  let size = 0;
  let id = "";
  let retry: number | undefined;
  for await (const line of lines(stream, maxEventBytes, true)) {
    if (line === "") {
      if (data.length) yield { event: event || "message", data: data.join("\n"), id, ...(retry !== undefined ? { retry } : {}) };
      event = "";
      data = [];
      size = 0;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === 0) continue; // comment / heartbeat
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
    if (field === "data") {
      size += value.length + 1;
      if (size > maxEventBytes) throw new ResponseTooLargeError(maxEventBytes);
      data.push(value);
    } else if (field === "event") event = value;
    else if (field === "id" && !value.includes("\0")) id = value;
    else if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
  }
  // An event without its terminating blank line is incomplete and dropped, per spec.
}

/** Parse newline-delimited JSON. Blank lines are skipped; throws `SyntaxError` on an invalid line. */
export async function* parseNdjson<T = unknown>(
  stream: ReadableStream<Uint8Array>,
  maxLineBytes = DEFAULT_MAX,
): AsyncGenerator<T, void, undefined> {
  for await (const line of lines(stream, maxLineBytes, false)) {
    if (line.trim()) yield JSON.parse(line) as T;
  }
}
