import type { Logger } from "../log.ts";
import { redact, redactingLogger } from "./redact.ts";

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

export async function sleepUnlessAborted(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  let onAbort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([sleep(ms), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export interface RunWithBackoffArgs {
  readonly opName: string;
  readonly vaultSlug: string;
  readonly attempt: () => Promise<number>;
  readonly backoff: Backoff;
  readonly sleep: (ms: number) => Promise<void>;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly secrets: readonly string[];
}

export type RunWithBackoffResult =
  | { ok: true }
  | { ok: false; lastExit: number; lastError?: string }
  | { ok: "cancelled" };

export async function runWithBackoff(args: RunWithBackoffArgs): Promise<RunWithBackoffResult> {
  const { opName, vaultSlug, attempt, backoff, sleep, signal, secrets } = args;
  const logger = redactingLogger(args.logger, secrets);
  let lastExit = -1;
  let lastError: string | undefined;
  for (let i = 1; i <= backoff.maxAttempts; i++) {
    if (signal.aborted) {
      logger.info(`${opName} cancelled by stop signal`, { vault: vaultSlug, attempt: i });
      return { ok: "cancelled" };
    }
    logger.info(`running ${opName}`, { vault: vaultSlug, attempt: i });
    let code: number;
    try {
      code = await attempt();
    } catch (e) {
      const msg = redact(e instanceof Error ? e.message : String(e), secrets);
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
    if (signal.aborted) {
      logger.info(`${opName} cancelled by stop signal`, { vault: vaultSlug, attempt: i });
      return { ok: "cancelled" };
    }
    lastExit = code;
    logger.warn(`${opName} failed`, { vault: vaultSlug, attempt: i, exitCode: code });

    if (i < backoff.maxAttempts) {
      const delay = backoffDelay(backoff, i - 1);
      logger.info(`${opName} backing off`, { vault: vaultSlug, delayMs: delay });
      await sleepUnlessAborted(sleep, delay, signal);
    }
  }
  return { ok: false, lastExit, ...(lastError !== undefined ? { lastError } : {}) };
}
