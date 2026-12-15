import type { SyncWatchdogConfig } from "../config/index.ts";
import type { Logger } from "../log.ts";
import type { SpawnHandle, Spawner } from "./spawn.ts";
import {
  DISABLED_SYNC_WATCHDOG,
  EMPTY_WATCHDOG_MEMORY,
  type WatchdogFs,
  type WatchdogHandle,
  type WatchdogMemory,
  type WatchdogStatus,
  startWatchdog,
  watchdogIsDisabled,
  watchdogSnapshot,
} from "./watchdog.ts";

export type VaultState = "starting" | "running" | "failed";

export interface VaultStatus {
  readonly slug: string;
  readonly name: string;
  readonly state: VaultState;
  readonly pid: number | null;
  readonly restarts: number;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly lastSyncActivityAt: number | null;
  readonly watchdog: WatchdogStatus;
}

export interface ChildVault {
  readonly name: string;
  readonly slug: string;
  readonly path: string;
  readonly e2eePassword?: string;
}

export interface ChildBackoff {
  readonly initialMs: number;
  readonly factor: number;
  readonly capMs: number;
}

export const DEFAULT_CHILD_BACKOFF: ChildBackoff = {
  initialMs: 1_000,
  factor: 2,
  capMs: 60_000,
};

export interface CrashLoop {
  readonly windowMs: number;
  readonly maxCrashes: number;
  readonly healthyResetMs: number;
}

export const DEFAULT_CRASH_LOOP: CrashLoop = {
  windowMs: 5 * 60_000,
  maxCrashes: 0,
  healthyResetMs: 5 * 60_000,
};

export interface StallLoop {
  readonly windowMs: number;
  readonly maxStalls: number;
}

export const DEFAULT_STALL_LOOP: StallLoop = {
  windowMs: 60 * 60_000,
  maxStalls: 0,
};

export const DEFAULT_STALL_KILL_GRACE_MS = 10_000;

const raceChildExited = (): true => true;
const raceGraceElapsed = (): false => false;

export interface ChildWatchdogDeps {
  readonly config: SyncWatchdogConfig;
  readonly fs: WatchdogFs;
  readonly syncDir: string;
  readonly maxTailBytes?: number;
}

export interface ChildDeps {
  readonly spawner: Spawner;
  readonly logger: Logger;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly backoff?: ChildBackoff;
  readonly crashLoop?: CrashLoop;
  readonly stallLoop?: StallLoop;
  readonly stallKillGraceMs?: number;
  readonly obBin?: string;
  readonly watchdog?: ChildWatchdogDeps;
}

interface MutableStatus {
  state: VaultState;
  pid: number | null;
  restarts: number;
  consecutiveFailures: number;
  lastError: string | null;
}

export function childBackoffDelay(b: ChildBackoff, attemptIndex: number): number {
  const raw = b.initialMs * b.factor ** attemptIndex;
  return Math.min(raw, b.capMs);
}

export function attemptRecovered(
  startedAt: number,
  evidenceAt: number,
  healthyResetMs: number,
): boolean {
  return evidenceAt - startedAt >= healthyResetMs;
}

function trimWindow(times: number[], windowStart: number): void {
  while (times.length > 0) {
    const head = times[0];
    if (head !== undefined && head < windowStart) {
      times.shift();
    } else {
      break;
    }
  }
}

async function forwardLines(
  stream: ReadableStream<Uint8Array>,
  source: "stdout" | "stderr",
  vault: string,
  log: Logger,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const emit = (line: string): void => {
    if (line === "") return;
    if (source === "stderr") {
      log.warn("ob output", { vault, source: "ob", stream: source, line });
    } else {
      log.info("ob output", { vault, source: "ob", stream: source, line });
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const p of parts) emit(p);
    }
    buf += decoder.decode();
    if (buf.length > 0) emit(buf);
  } finally {
    reader.releaseLock();
  }
}

export class VaultChild {
  readonly vault: ChildVault;
  private readonly deps: ChildDeps;
  private readonly status: MutableStatus;
  private readonly crashTimes: number[] = [];
  private readonly stallTimes: number[] = [];
  private stallReason: string | null = null;
  private currentHandle: SpawnHandle | null = null;
  private childExitedAt = 0;
  private childStartedAt = 0;
  private stopRequested = false;
  private loopPromise: Promise<void> | null = null;
  private readonly stopSignal: Promise<void>;
  private resolveStopSignal!: () => void;
  private readonly watchdogDeps: ChildWatchdogDeps | null;
  private readonly watchdogConfig: SyncWatchdogConfig;
  private watchdogHandle: WatchdogHandle | null = null;
  private watchdogMemory: WatchdogMemory = EMPTY_WATCHDOG_MEMORY;
  private attemptActivityAt: number | null = null;

  constructor(vault: ChildVault, deps: ChildDeps) {
    this.vault = vault;
    this.deps = deps;
    this.status = {
      state: "starting",
      pid: null,
      restarts: 0,
      consecutiveFailures: 0,
      lastError: null,
    };
    this.watchdogConfig = deps.watchdog?.config ?? DISABLED_SYNC_WATCHDOG;
    this.watchdogDeps = watchdogIsDisabled(this.watchdogConfig) ? null : (deps.watchdog ?? null);
    this.stopSignal = new Promise<void>((resolve) => {
      this.resolveStopSignal = resolve;
    });
  }

  snapshot(): VaultStatus {
    const handle = this.watchdogHandle;
    const wd =
      handle === null
        ? watchdogSnapshot(this.watchdogConfig, this.watchdogMemory, false)
        : handle.snapshot();
    return {
      slug: this.vault.slug,
      name: this.vault.name,
      state: this.status.state,
      pid: this.status.pid,
      restarts: this.status.restarts,
      consecutiveFailures: this.liveConsecutiveFailures(),
      lastError: this.status.lastError,
      lastSyncActivityAt: wd.lastSyncActivityAt,
      watchdog: wd.watchdog,
    };
  }

  private liveConsecutiveFailures(): number {
    const stored = this.status.consecutiveFailures;
    if (this.currentHandle === null || stored === 0) return stored;
    const healthyResetMs = (this.deps.crashLoop ?? DEFAULT_CRASH_LOOP).healthyResetMs;
    const evidenceAt =
      this.watchdogHandle?.lastActivityObservedAt() ?? this.attemptActivityAt ?? this.deps.now();
    return attemptRecovered(this.childStartedAt, evidenceAt, healthyResetMs) ? 0 : stored;
  }

  private beginWatchdog(handle: SpawnHandle): void {
    const wd = this.watchdogDeps;
    if (wd === null) return;
    this.watchdogHandle = startWatchdog(
      { slug: this.vault.slug, path: this.vault.path },
      {
        now: this.deps.now,
        sleep: this.deps.sleep,
        fs: wd.fs,
        logger: this.deps.logger,
        syncDir: wd.syncDir,
        config: wd.config,
        memory: this.watchdogMemory,
        ...(wd.maxTailBytes !== undefined ? { maxTailBytes: wd.maxTailBytes } : {}),
      },
      (reason) => this.onStallVerdict(handle, reason),
    );
  }

  private onStallVerdict(handle: SpawnHandle, reason: string): void {
    this.stallReason = reason;
    this.status.state = "starting";
    this.status.lastError = reason;
    handle.kill("SIGTERM");
    this.escalateStallKill(handle);
  }

  private escalateStallKill(handle: SpawnHandle): void {
    const graceMs = this.deps.stallKillGraceMs ?? DEFAULT_STALL_KILL_GRACE_MS;
    void (async () => {
      const exitedInTime = await Promise.race([
        handle.exited.then(raceChildExited, raceChildExited),
        this.deps.sleep(graceMs).then(raceGraceElapsed, raceGraceElapsed),
      ]);
      if (exitedInTime) return;
      this.deps.logger.warn("stalled child ignored SIGTERM; sending SIGKILL", {
        vault: this.vault.slug,
        graceMs,
      });
      handle.kill("SIGKILL");
    })();
  }

  private endWatchdog(): void {
    const handle = this.watchdogHandle;
    if (handle === null) return;
    handle.stop();
    this.watchdogMemory = handle.memory();
    this.attemptActivityAt = handle.lastActivityObservedAt();
    this.watchdogHandle = null;
  }

  markFailed(reason: string): void {
    this.status.state = "failed";
    this.status.lastError = reason;
    this.status.pid = null;
  }

  start(): Promise<void> {
    if (this.loopPromise !== null) return this.loopPromise;
    this.loopPromise = this.runLoop();
    return this.loopPromise;
  }

  private async runLoop(): Promise<void> {
    const backoff = this.deps.backoff ?? DEFAULT_CHILD_BACKOFF;
    const crashCfg = this.deps.crashLoop ?? DEFAULT_CRASH_LOOP;
    const stallCfg = this.deps.stallLoop ?? DEFAULT_STALL_LOOP;
    const obBin = this.deps.obBin ?? "ob";

    while (!this.stopRequested) {
      let attemptCode: number;
      this.childStartedAt = this.deps.now();
      this.stallReason = null;
      this.attemptActivityAt = null;
      try {
        const handle = this.deps.spawner.run(obBin, [
          "sync",
          "--continuous",
          "--path",
          this.vault.path,
        ]);
        this.currentHandle = handle;
        this.status.state = "running";
        this.status.pid = handle.pid;

        this.deps.logger.info("ob sync started", {
          vault: this.vault.slug,
          pid: handle.pid,
        });

        const stdoutP = forwardLines(handle.stdout, "stdout", this.vault.slug, this.deps.logger);
        const stderrP = forwardLines(handle.stderr, "stderr", this.vault.slug, this.deps.logger);

        this.beginWatchdog(handle);
        try {
          attemptCode = await handle.exited;
          await Promise.allSettled([stdoutP, stderrP]);
        } finally {
          this.endWatchdog();
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.deps.logger.error("ob sync attempt threw", { vault: this.vault.slug, error: msg });
        attemptCode = 127;
        this.status.lastError = `spawn/exited threw: ${msg}`;
      }
      this.currentHandle = null;
      this.childExitedAt = this.deps.now();
      this.status.pid = null;
      const stallReason = this.stallReason;
      this.stallReason = null;

      if (this.status.state !== "failed") this.status.state = "starting";

      if (this.stopRequested) {
        this.deps.logger.info("ob sync exited during shutdown", {
          vault: this.vault.slug,
          code: attemptCode,
        });
        return;
      }

      const evidenceAt = this.attemptActivityAt ?? this.childExitedAt;
      if (attemptRecovered(this.childStartedAt, evidenceAt, crashCfg.healthyResetMs)) {
        this.status.consecutiveFailures = 0;
        this.crashTimes.length = 0;
      }
      this.status.consecutiveFailures += 1;

      this.status.restarts += 1;
      if (stallReason !== null) {
        this.status.lastError = stallReason;
      } else if (
        this.status.lastError === null ||
        !this.status.lastError.startsWith("spawn/exited")
      ) {
        this.status.lastError = `ob sync exited with code ${attemptCode}`;
      }
      this.deps.logger.warn("ob sync exited", {
        vault: this.vault.slug,
        code: attemptCode,
        restarts: this.status.restarts,
        consecutiveFailures: this.status.consecutiveFailures,
        stalled: stallReason !== null,
      });

      this.crashTimes.push(this.childExitedAt);
      trimWindow(this.crashTimes, this.childExitedAt - crashCfg.windowMs);

      if (stallReason !== null) {
        this.stallTimes.push(this.childExitedAt);
        trimWindow(this.stallTimes, this.childExitedAt - stallCfg.windowMs);
      }

      if (crashCfg.maxCrashes > 0 && this.crashTimes.length >= crashCfg.maxCrashes) {
        this.status.state = "failed";
        this.status.lastError = `crash-loop: ${this.crashTimes.length} crashes within ${crashCfg.windowMs}ms`;
        this.deps.logger.error("ob sync crash-loop ceiling reached", {
          vault: this.vault.slug,
          crashes: this.crashTimes.length,
          windowMs: crashCfg.windowMs,
        });
        return;
      }

      if (stallCfg.maxStalls > 0 && this.stallTimes.length >= stallCfg.maxStalls) {
        this.status.state = "failed";
        this.status.lastError = `sync stall-loop: ${this.stallTimes.length} stall kills within ${stallCfg.windowMs}ms`;
        this.deps.logger.error("ob sync stall-loop ceiling reached", {
          vault: this.vault.slug,
          stallKills: this.stallTimes.length,
          windowMs: stallCfg.windowMs,
        });
        return;
      }

      const delay = childBackoffDelay(backoff, this.status.consecutiveFailures - 1);
      this.deps.logger.info("ob sync restarting", {
        vault: this.vault.slug,
        delayMs: delay,
      });
      await Promise.race([this.deps.sleep(delay), this.stopSignal]);
    }
  }

  requestStop(signal: NodeJS.Signals = "SIGTERM"): void {
    this.stopRequested = true;
    this.resolveStopSignal();
    this.endWatchdog();
    if (this.currentHandle !== null) {
      this.currentHandle.kill(signal);
    }
  }

  forceKill(): void {
    if (this.currentHandle !== null) {
      this.currentHandle.kill("SIGKILL");
    }
  }

  awaitExit(): Promise<void> {
    return this.loopPromise ?? Promise.resolve();
  }
}
