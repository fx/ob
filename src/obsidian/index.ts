import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config/index.ts";
import type { Logger } from "../log.ts";
import type { Backoff } from "./backoff.ts";
import { ensureAuthToken, resolveXdgConfigBase } from "./bootstrap.ts";
import {
  type ChildBackoff,
  type CrashLoop,
  DEFAULT_CRASH_LOOP,
  DEFAULT_STALL_LOOP,
  VaultChild,
  type VaultState,
  type VaultStatus,
} from "./child.ts";
import { SetupPermanentError, ensureVaultSetup } from "./setup.ts";
import { type Spawner, realSpawner } from "./spawn.ts";
import { SyncConfigPermanentError, applyVaultSyncConfig } from "./syncconfig.ts";
import { type WatchdogFs, defaultWatchdogFs } from "./watchdog.ts";

export type { VaultState, VaultStatus } from "./child.ts";
export type {
  WatchdogFs,
  WatchdogState,
  WatchdogStatus,
} from "./watchdog.ts";
export type { SpawnHandle, SpawnOpts, Spawner } from "./spawn.ts";
export { AuthMissingError } from "./bootstrap.ts";
export { SetupPermanentError, SetupTransientError } from "./setup.ts";
export { SyncConfigPermanentError } from "./syncconfig.ts";

export interface Supervisor {
  list(): VaultStatus[];
  get(slug: string): VaultStatus | null;
  stop(): Promise<void>;
}

export interface SupervisorDeps {
  readonly logger: Logger;
  readonly spawner?: Spawner;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly mkdir?: (path: string, opts: { recursive: true; mode: number }) => Promise<void>;
  readonly homeDir?: string;
  readonly xdgConfigHome?: string;
  readonly setupBackoff?: Backoff;
  readonly childBackoff?: ChildBackoff;
  readonly crashLoop?: CrashLoop;
  readonly obBin?: string;
  readonly stopGraceMs?: number;
  readonly skipAuthBootstrap?: boolean;
  readonly authFs?: Parameters<typeof ensureAuthToken>[1];
  readonly watchdogFs?: WatchdogFs;
  readonly watchdogMaxTailBytes?: number;
  readonly oneShotTimeoutMs?: number;
  readonly killLockDelayMs?: number;
  readonly outputDrainMs?: number;
  readonly signal?: AbortSignal;
}

const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_CONFIG_BASE = "/home/ob/.config";

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const STOPPED: unique symbol = Symbol("stopped");

function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T | typeof STOPPED> {
  if (signal.aborted) return Promise.resolve(STOPPED);
  let onAbort!: () => void;
  const stopped = new Promise<typeof STOPPED>((resolve) => {
    onAbort = (): void => resolve(STOPPED);
  });
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([work, stopped]).finally(() => signal.removeEventListener("abort", onAbort));
}

function defaultMkdir(path: string, opts: { recursive: true; mode: number }): Promise<void> {
  return mkdir(path, opts).then(() => undefined);
}

export async function startSupervisor(cfg: Config, deps: SupervisorDeps): Promise<Supervisor> {
  const spawner = deps.spawner ?? realSpawner;
  const now = deps.now ?? ((): number => performance.now());
  const sleep = deps.sleep ?? defaultSleep;
  const mkdirImpl = deps.mkdir ?? defaultMkdir;
  const stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const log = deps.logger;

  const homeDir = deps.homeDir ?? process.env.HOME ?? "/home/ob";
  const configBase =
    resolveXdgConfigBase({
      ...(deps.xdgConfigHome !== undefined ? { xdgConfigHome: deps.xdgConfigHome } : {}),
      homeDir,
    }) ?? DEFAULT_CONFIG_BASE;
  const syncDir = join(configBase, "obsidian-headless", "sync");

  const abort = new AbortController();
  const signal = abort.signal;
  if (deps.signal?.aborted === true) abort.abort();
  deps.signal?.addEventListener("abort", () => abort.abort(), { once: true });

  if (deps.skipAuthBootstrap !== true && !signal.aborted) {
    const authInput = { authToken: cfg.obsidianAuthToken, xdgConfigHome: configBase };
    const fsArg = deps.authFs;
    const bootstrap =
      fsArg !== undefined ? ensureAuthToken(authInput, fsArg) : ensureAuthToken(authInput);
    bootstrap.catch(() => undefined);
    const result = await untilStopped(bootstrap, signal);
    if (result !== STOPPED) {
      log.info("auth-token bootstrap", { path: result.path, action: result.action });
      for (const u of result.unhardened) {
        log.warn("auth-token mode cannot be changed", { path: u.path, mode: u.mode });
      }
    }
  }

  const children = new Map<string, VaultChild>();
  const oneShot = {
    spawner,
    logger: log,
    sleep,
    signal,
    killGraceMs: stopGraceMs,
    ...(deps.setupBackoff !== undefined ? { backoff: deps.setupBackoff } : {}),
    ...(deps.obBin !== undefined ? { obBin: deps.obBin } : {}),
    ...(deps.oneShotTimeoutMs !== undefined ? { timeoutMs: deps.oneShotTimeoutMs } : {}),
    ...(deps.outputDrainMs !== undefined ? { drainMs: deps.outputDrainMs } : {}),
  };

  for (const v of cfg.vaults) {
    const vaultPath = join(cfg.dataDir, "vaults", v.slug);
    const childVault = {
      name: v.name,
      slug: v.slug,
      path: vaultPath,
      ...(v.e2eePassword !== undefined ? { e2eePassword: v.e2eePassword } : {}),
    };
    const child = new VaultChild(childVault, {
      spawner,
      logger: log,
      now,
      sleep,
      signal,
      ...(deps.childBackoff !== undefined ? { backoff: deps.childBackoff } : {}),
      ...(deps.killLockDelayMs !== undefined ? { killLockDelayMs: deps.killLockDelayMs } : {}),
      ...(deps.outputDrainMs !== undefined ? { outputDrainMs: deps.outputDrainMs } : {}),
      crashLoop: deps.crashLoop ?? {
        ...DEFAULT_CRASH_LOOP,
        maxCrashes: cfg.syncHealth.maxCrashes,
      },
      stallLoop: { ...DEFAULT_STALL_LOOP, maxStalls: cfg.syncHealth.maxStallKills },
      ...(deps.obBin !== undefined ? { obBin: deps.obBin } : {}),
      watchdog: {
        config: cfg.syncWatchdog,
        fs: deps.watchdogFs ?? defaultWatchdogFs,
        syncDir,
        ...(deps.watchdogMaxTailBytes !== undefined
          ? { maxTailBytes: deps.watchdogMaxTailBytes }
          : {}),
      },
    });
    children.set(v.slug, child);
  }

  const initPromise = (async (): Promise<void> => {
    for (const child of children.values()) {
      if (signal.aborted) return;
      const vaultPath = child.vault.path;
      const v = child.vault;
      try {
        const made = mkdirImpl(vaultPath, { recursive: true, mode: 0o700 });
        made.catch(() => undefined);
        if ((await untilStopped(made, signal)) === STOPPED) return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        child.log.error("vault directory mkdir failed", { vault: v.slug, error: msg });
        child.markFailed(`mkdir failed: ${msg}`);
        continue;
      }
      if (signal.aborted) return;
      try {
        await ensureVaultSetup(
          {
            name: v.name,
            slug: v.slug,
            path: vaultPath,
            ...(v.e2eePassword !== undefined ? { e2eePassword: v.e2eePassword } : {}),
          },
          oneShot,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        child.log.error("vault setup permanently failed", {
          vault: v.slug,
          error: msg,
          permanent: e instanceof SetupPermanentError,
        });
        child.markFailed(msg);
        continue;
      }
      if (signal.aborted) return;
      try {
        await applyVaultSyncConfig(
          {
            name: v.name,
            slug: v.slug,
            path: vaultPath,
            ...(v.e2eePassword !== undefined ? { e2eePassword: v.e2eePassword } : {}),
          },
          oneShot,
          cfg.syncConfigEnv,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        child.log.error("vault sync-config permanently failed", {
          vault: v.slug,
          error: msg,
          permanent: e instanceof SyncConfigPermanentError,
        });
        child.markFailed(msg);
        continue;
      }
      if (signal.aborted) return;
      void child.start();
    }
  })();

  let stopPromise: Promise<void> | undefined;

  const supervisor: Supervisor = {
    list(): VaultStatus[] {
      return Array.from(children.values(), (c) => c.snapshot());
    },
    get(slug: string): VaultStatus | null {
      const c = children.get(slug);
      return c === undefined ? null : c.snapshot();
    },
    stop(): Promise<void> {
      if (stopPromise !== undefined) return stopPromise;
      stopPromise = (async () => {
        log.info("supervisor stopping", { vaults: children.size });
        abort.abort();
        const tasks = Array.from(children.values(), async (child) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), stopGraceMs);
          });
          const result = await Promise.race([
            child.awaitExit().then(() => "exited" as const),
            timeout,
          ]);
          clearTimeout(timer);
          if (result === "timeout") {
            child.log.warn("forcing SIGKILL on stuck child", { vault: child.vault.slug });
            child.forceKill();
            await child.awaitExit();
          }
        });
        await Promise.all([initPromise, ...tasks]);
        log.info("supervisor stopped");
      })();
      return stopPromise;
    },
  };

  return supervisor;
}

export function isAllRunning(statuses: readonly VaultStatus[]): boolean {
  if (statuses.length === 0) return false;
  return statuses.every((s) => s.state === "running");
}

export type SyncUnhealthyReason = "failed" | "failed_attempts";

export interface UnhealthyVault {
  readonly slug: string;
  readonly reason: SyncUnhealthyReason;
  readonly state: VaultState;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
}

export function unhealthyVaults(
  statuses: readonly VaultStatus[],
  threshold: number,
): UnhealthyVault[] {
  if (threshold === 0) return [];
  const out: UnhealthyVault[] = [];
  for (const s of statuses) {
    const reason: SyncUnhealthyReason | null =
      s.state === "failed"
        ? "failed"
        : s.consecutiveFailures >= threshold
          ? "failed_attempts"
          : null;
    if (reason === null) continue;
    out.push({
      slug: s.slug,
      reason,
      state: s.state,
      consecutiveFailures: s.consecutiveFailures,
      lastError: s.lastError,
    });
  }
  return out;
}
