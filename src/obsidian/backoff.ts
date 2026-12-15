import type { Logger } from "../log.ts";

export interface Backoff {
  readonly initialMs: number;
  readonly factor: number;
  readonly capMs: number;
  readonly maxAttempts: number;
}

export const DEFAULT_BACKOFF: Backoff = {
  initialMs: 1_000,
  factor: 2,
  capMs: 60_000,
  maxAttempts: 5,
};

export function backoffDelay(b: Backoff, attemptIndex: number): number {
  const raw = b.initialMs * b.factor ** attemptIndex;
  return Math.min(raw, b.capMs);
}

export async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

export interface RunWithBackoffArgs {
  readonly opName: string;
  readonly vaultSlug: string;
  readonly attempt: () => Promise<number>;
  readonly backoff: Backoff;
  readonly sleep: (ms: number) => Promise<void>;
  readonly logger: Logger;
  readonly shouldStop: () => boolean;
}

export type RunWithBackoffResult =
  | { ok: true }
  | { ok: false; lastExit: number; lastError?: string }
  | { ok: "cancelled" };

const STOP_POLL_SLICE_MS = 250;

export async function runWithBackoff(args: RunWithBackoffArgs): Promise<RunWithBackoffResult> {
  const { opName, vaultSlug, attempt, backoff, sleep, logger, shouldStop } = args;
  let lastExit = -1;
  let lastError: string | undefined;
  for (let i = 1; i <= backoff.maxAttempts; i++) {
    if (shouldStop()) {
      logger.info(`${opName} cancelled by stop signal`, { vault: vaultSlug, attempt: i });
      return { ok: "cancelled" };
    }
    logger.info(`running ${opName}`, { vault: vaultSlug, attempt: i });
    let code: number;
    try {
      code = await attempt();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lastError = msg;
      logger.warn(`${opName} threw — treating as transient failure`, {
        vault: vaultSlug,
        attempt: i,
        error: msg,
      });
      code = -1;
    }
    if (code === 0) {
      logger.info(`${opName} succeeded`, { vault: vaultSlug, attempt: i });
      return { ok: true };
    }
    lastExit = code;
    logger.warn(`${opName} failed`, { vault: vaultSlug, attempt: i, exitCode: code });

    if (i < backoff.maxAttempts) {
      const delay = backoffDelay(backoff, i - 1);
      logger.info(`${opName} backing off`, { vault: vaultSlug, delayMs: delay });
      let remaining = delay;
      while (remaining > 0) {
        if (shouldStop()) {
          logger.info(`${opName} cancelled by stop signal`, {
            vault: vaultSlug,
            attempt: i + 1,
          });
          return { ok: "cancelled" };
        }
        const slice = Math.min(remaining, STOP_POLL_SLICE_MS);
        await sleep(slice);
        remaining -= slice;
      }
    }
  }
  return { ok: false, lastExit, ...(lastError !== undefined ? { lastError } : {}) };
}
