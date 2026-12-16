import type { Logger } from "../log.ts";
import { OUTPUT_DRAIN_MS, forwardOutput } from "./output.ts";
import { redactingLogger } from "./redact.ts";
import type { Spawner } from "./spawn.ts";

export const ONE_SHOT_TIMEOUT_MS = 120_000;
export const ONE_SHOT_KILL_GRACE_MS = 5_000;
export const TIMED_OUT_EXIT = 124;
export const STOPPED_EXIT = 143;

export const NEVER_ABORTED: AbortSignal = new AbortController().signal;

export interface OneShotDeps {
  readonly spawner: Spawner;
  readonly logger: Logger;
  readonly obBin?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly drainMs?: number;
}

export interface OneShotRun {
  readonly vault: string;
  readonly args: readonly string[];
  readonly secrets: readonly string[];
}

export async function runOneShot(run: OneShotRun, deps: OneShotDeps): Promise<number> {
  const signal = deps.signal ?? NEVER_ABORTED;
  if (signal.aborted) return STOPPED_EXIT;
  const command = run.args[0] ?? "";
  const timeoutMs = deps.timeoutMs ?? ONE_SHOT_TIMEOUT_MS;
  const killGraceMs = deps.killGraceMs ?? ONE_SHOT_KILL_GRACE_MS;
  const logger = redactingLogger(deps.logger, run.secrets);
  const handle = deps.spawner.run(deps.obBin ?? "ob", run.args);
  const output = forwardOutput(handle, {
    vault: run.vault,
    logger,
    command,
    secrets: run.secrets,
  });

  let timedOut = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = (): void => {
    if (graceTimer !== undefined) return;
    handle.kill("SIGTERM");
    graceTimer = setTimeout(() => {
      logger.warn(`${command} ignored SIGTERM; sending SIGKILL`, {
        vault: run.vault,
        graceMs: killGraceMs,
      });
      handle.kill("SIGKILL");
    }, killGraceMs);
  };
  const limitTimer = setTimeout(() => {
    timedOut = true;
    logger.warn(`${command} ran out of time`, { vault: run.vault, timeoutMs });
    terminate();
  }, timeoutMs);
  signal.addEventListener("abort", terminate, { once: true });

  let code: number;
  try {
    code = await handle.exited;
  } finally {
    clearTimeout(limitTimer);
    clearTimeout(graceTimer);
    signal.removeEventListener("abort", terminate);
    await output.settle(deps.drainMs ?? OUTPUT_DRAIN_MS);
  }
  if (signal.aborted) return STOPPED_EXIT;
  return timedOut ? TIMED_OUT_EXIT : code;
}
