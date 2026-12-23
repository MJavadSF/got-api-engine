// ── Node stream → Web stream with an idle timeout ────────────────
//
// Like `Readable.toWeb`, plus: a read that waits longer than `idleMs` for
// data fails (a consumer that is slow to read never trips it), and `closed`
// tells the engine when it may detach the request from its signals.

import { finished, type Readable } from "node:stream";
import { timeoutError } from "../errors/classify";

export interface WebBody {
  body: ReadableStream<Uint8Array>;
  /** Settles (never rejects) when the source ended, failed or was cancelled. */
  closed: Promise<void>;
}

export function toWebStream(source: Readable, idleMs: number): WebBody {
  const closed = new Promise<void>((resolve) => {
    finished(source, { writable: false }, () => resolve());
  });
  let iterator: AsyncIterator<Uint8Array | string> | undefined;

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        iterator ??= source[Symbol.asyncIterator]() as AsyncIterator<Uint8Array | string>;
        let timer: NodeJS.Timeout | undefined;
        if (idleMs > 0) {
          timer = setTimeout(() => source.destroy(timeoutError(`No data received for ${idleMs}ms`)), idleMs);
        }
        try {
          const { done, value } = await iterator.next();
          if (done) controller.close();
          else {
            const chunk = typeof value === "string" ? Buffer.from(value) : value;
            controller.enqueue(new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength));
          }
        } catch (err) {
          controller.error(err);
        } finally {
          clearTimeout(timer);
        }
      },
      cancel() {
        source.destroy();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, closed };
}
