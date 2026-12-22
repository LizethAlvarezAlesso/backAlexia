import { setTimeout as sleep } from 'node:timers/promises';

/** Waits `ms` milliseconds, or less if `signal` aborts first. Never rejects. */
export async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    // Aborted: the caller checks the signal.
  }
}
