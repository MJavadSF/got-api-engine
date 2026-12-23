// ── Hedged requests: cut tail latency for safe requests ──────────
//
// While no attempt has answered, another one is started after every hedge
// delay (p95 by default), up to `max` — on another upstream when one exists.
// The first response wins and the other attempts are aborted.

import { Cancellation } from "../core/cancellation";
import type { AttemptRequest, AttemptResponse } from "./transport";

export interface HedgeLauncher {
  /** Extra attempts allowed. */
  max: number;
  /** Delay before hedging, or undefined to skip hedging now. */
  delayMs(): number | undefined;
  /** Prepare a hedge attempt (acquires capacity) or null when not allowed. */
  prepare(): { request: AttemptRequest; release: () => void } | null;
}

export interface HedgedResponse {
  response: AttemptResponse;
  hedged: boolean;
}

interface Racer {
  cancel: Cancellation;
  outcome: Promise<HedgedResponse>;
}

export async function sendHedged(
  send: (req: AttemptRequest, isHedge: boolean) => Promise<AttemptResponse>,
  primary: AttemptRequest,
  launcher: HedgeLauncher,
): Promise<HedgedResponse> {
  const delay = launcher.delayMs();
  if (delay === undefined) return { response: await send(primary, false), hedged: false };

  const racers: Racer[] = [];
  const start = (request: AttemptRequest, hedged: boolean, release?: () => void): void => {
    const cancel = new Cancellation().follow(request.signal, "caller");
    const outcome = send({ ...request, signal: cancel.signal }, hedged).then((response) => ({ response, hedged }));
    // Runs for winners and losers alike, and marks a loser's rejection as handled.
    const settle = (): void => {
      cancel.release();
      release?.();
    };
    outcome.then(settle, settle);
    racers.push({ cancel, outcome });
  };
  start(primary, false);

  const first = (): Promise<HedgedResponse> => Promise.any(racers.map((r) => r.outcome));
  try {
    for (let launched = 0; launched < launcher.max; launched++) {
      let timer: NodeJS.Timeout | undefined;
      const wait = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), delay);
        timer.unref?.();
      });
      const winner = await Promise.race([first(), wait]).finally(() => clearTimeout(timer));
      if (winner) return winner;
      const hedge = launcher.prepare();
      if (!hedge) break;
      start(hedge.request, true, hedge.release);
    }
    return await first();
  } catch (err) {
    // Promise.any rejects with an AggregateError: surface the primary's error.
    throw (err as AggregateError).errors[0];
  } finally {
    // Settled attempts are already released; this aborts the ones still running.
    for (const r of racers) r.cancel.abort("local");
  }
}
