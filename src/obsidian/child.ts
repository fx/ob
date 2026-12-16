import type { SyncWatchdogConfig } from "../config/index.ts";
import type { Logger } from "../log.ts";
import { forwardOutput, OUTPUT_DRAIN_MS } from "./output.ts";
import { redact, redactingLogger, secretsOf } from "./redact.ts";
import type { Spawner, SpawnHandle } from "./spawn.ts";
import {
  DISABLED_SYNC_WATCHDOG,
  EMPTY_WATCHDOG_MEMORY,
  startWatchdog,
  type WatchdogFs,
  type WatchdogHandle,
  type WatchdogMemory,
  type WatchdogStatus,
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

export const SIGKILL_EXIT = 137;
export const SIGKILL_LOCK_DELAY_MS = 6_000;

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
  readonly signal?: AbortSignal;
  readonly killLockDelayMs?: number;
  readonly outputDrainMs?: number;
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
  private readonly secrets: readonly string[];
  readonly log: Logger;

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
    this.secrets = secretsOf(vault);
    this.log = redactingLogger(deps.logger, this.secrets);
    this.watchdogConfig = deps.watchdog?.config ?? DISABLED_SYNC_WATCHDOG;
    this.watchdogDeps = watchdogIsDisabled(this.watchdogConfig) ? null : (deps.watchdog ?? null);
    this.stopSignal = new Promise<void>((resolve) => {
      this.resolveStopSignal = resolve;
    });
    if (deps.signal?.aborted === true) this.requestStop("SIGTERM");
    deps.signal?.addEventListener("abort", () => this.requestStop("SIGTERM"), { once: true });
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
      lastError:
        this.status.lastError === null ? null : redact(this.status.lastError, this.secrets),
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
      { slug: this.vault.slug, path: this.vault.path, secrets: this.secrets },
      {
        now: this.deps.now,
        sleep: this.deps.sleep,
        fs: wd.fs,
        logger: this.log,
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
      this.log.warn("stalled child ignored SIGTERM; sending SIGKILL", {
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
    if (this.stopRequested) return Promise.resolve();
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
      let exitRecorded = false;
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

        this.log.info("ob sync started", {
          vault: this.vault.slug,
          pid: handle.pid,
        });

        const output = forwardOutput(handle, {
          vault: this.vault.slug,
          logger: this.log,
          secrets: this.secrets,
        });

        this.beginWatchdog(handle);
        try {
          attemptCode = await handle.exited;
        } finally {
          this.endWatchdog();
          this.recordExit();
          exitRecorded = true;
          await output.settle(this.deps.outputDrainMs ?? OUTPUT_DRAIN_MS);
        }
      } catch (e) {
        const msg = redact(e instanceof Error ? e.message : String(e), this.secrets);
        this.log.error("ob sync attempt threw", { vault: this.vault.slug, error: msg });
        attemptCode = 127;
        this.status.lastError = `spawn/exited threw: ${msg}`;
      }
      if (!exitRecorded) this.recordExit();
      const stallReason = this.stallReason;
      this.stallReason = null;

      if (this.stopRequested) {
        this.log.info("ob sync exited during shutdown", {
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
      this.log.warn("ob sync exited", {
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
        this.log.error("ob sync crash-loop ceiling reached", {
          vault: this.vault.slug,
          crashes: this.crashTimes.length,
          windowMs: crashCfg.windowMs,
        });
        return;
      }

      if (stallCfg.maxStalls > 0 && this.stallTimes.length >= stallCfg.maxStalls) {
        this.status.state = "failed";
        this.status.lastError = `sync stall-loop: ${this.stallTimes.length} stall kills within ${stallCfg.windowMs}ms`;
        this.log.error("ob sync stall-loop ceiling reached", {
          vault: this.vault.slug,
          stallKills: this.stallTimes.length,
          windowMs: stallCfg.windowMs,
        });
        return;
      }

      const backoffMs = childBackoffDelay(backoff, this.status.consecutiveFailures - 1);
      const lockMs =
        attemptCode === SIGKILL_EXIT ? (this.deps.killLockDelayMs ?? SIGKILL_LOCK_DELAY_MS) : 0;
      const delay = Math.max(backoffMs, lockMs);
      this.log.info("ob sync restarting", {
        vault: this.vault.slug,
        delayMs: delay,
      });
      await Promise.race([this.deps.sleep(delay), this.stopSignal]);
    }
  }

  private recordExit(): void {
    this.currentHandle = null;
    this.childExitedAt = this.deps.now();
    this.status.pid = null;
    if (this.status.state !== "failed") this.status.state = "starting";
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
