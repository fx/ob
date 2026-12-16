import { stat as fsStat, readFile, readdir } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import type { SyncWatchdogConfig } from "../config/index.ts";
import type { Logger } from "../log.ts";
import { redact } from "./output.ts";

export type WatchdogState = "disabled" | "resolving" | "tailing" | "armed";

export interface WatchdogStatus {
  readonly state: WatchdogState;
  readonly logPath: string | null;
  readonly thresholdMs: number;
  readonly pollIntervalMs: number;
  readonly stallKills: number;
}

export interface WatchdogSnapshot {
  readonly lastSyncActivityAt: number | null;
  readonly watchdog: WatchdogStatus;
}

export interface WatchdogMemory {
  readonly logPath: string | null;
  readonly lastSyncActivityAt: number | null;
  readonly stallKills: number;
}

export const EMPTY_WATCHDOG_MEMORY: WatchdogMemory = {
  logPath: null,
  lastSyncActivityAt: null,
  stallKills: 0,
};

export const DISABLED_SYNC_WATCHDOG: SyncWatchdogConfig = {
  stallTimeoutMs: 0,
  pollIntervalMs: 30_000,
  logTail: false,
};

export const DEFAULT_MAX_TAIL_BYTES = 262_144;

const UNRESOLVED_WARN_FALLBACK_MS = 300_000;

export interface WatchdogStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: string;
}

export interface WatchdogFs {
  readDir(path: string): Promise<readonly string[]>;
  readJson(path: string): Promise<unknown>;
  stat(path: string): Promise<WatchdogStat>;
  readRange(path: string, start: number, end: number): Promise<Uint8Array>;
}

export const defaultWatchdogFs: WatchdogFs = {
  readDir: (path) => readdir(path),
  readJson: async (path) => JSON.parse(await readFile(path, "utf8")) as unknown,
  stat: async (path) => {
    const s = await fsStat(path);
    return { size: s.size, mtimeMs: s.mtimeMs, inode: String(s.ino) };
  },
  readRange: async (path, start, end) =>
    new Uint8Array(await Bun.file(path).slice(start, end).arrayBuffer()),
};

export interface WatchdogVault {
  readonly slug: string;
  readonly path: string;
  readonly secrets?: readonly string[];
}

export interface WatchdogDeps {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly fs: WatchdogFs;
  readonly logger: Logger;
  readonly syncDir: string;
  readonly config: SyncWatchdogConfig;
  readonly memory?: WatchdogMemory;
  readonly maxTailBytes?: number;
}

export interface WatchdogHandle {
  snapshot(): WatchdogSnapshot;
  memory(): WatchdogMemory;
  lastActivityObservedAt(): number | null;
  stop(): void;
}

export function watchdogIsDisabled(config: SyncWatchdogConfig): boolean {
  return config.stallTimeoutMs === 0 && !config.logTail;
}

export function watchdogSnapshot(
  config: SyncWatchdogConfig,
  memory: WatchdogMemory,
  resolved: boolean,
): WatchdogSnapshot {
  const disabled = watchdogIsDisabled(config);
  const state: WatchdogState = disabled
    ? "disabled"
    : !resolved
      ? "resolving"
      : config.stallTimeoutMs > 0
        ? "armed"
        : "tailing";
  return {
    lastSyncActivityAt: disabled ? null : memory.lastSyncActivityAt,
    watchdog: {
      state,
      logPath: disabled ? null : memory.logPath,
      thresholdMs: config.stallTimeoutMs,
      pollIntervalMs: config.pollIntervalMs,
      stallKills: memory.stallKills,
    },
  };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

interface Candidate {
  readonly dir: string;
  readonly mtimeMs: number;
}

export function startWatchdog(
  vault: WatchdogVault,
  deps: WatchdogDeps,
  onStall: (reason: string) => void,
): WatchdogHandle {
  const config = deps.config;
  const maxTailBytes = deps.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES;
  const initial = deps.memory ?? EMPTY_WATCHDOG_MEMORY;

  let logPath = initial.logPath;
  let lastSyncActivityAt = initial.lastSyncActivityAt;
  let stallKills = initial.stallKills;

  let activePath: string | null = null;
  let offset = 0;
  let inode: string | null = null;
  let pending = "";
  let discardStraddlingLine = false;
  let decoder = new TextDecoder();
  let warnedUnresolved = false;
  let warnedCandidates = false;
  let lastActivityObservedAt = 0;
  let anchored = false;
  let observedMtimeMs = 0;
  let stallVerdictIssued = false;

  const startedAt = deps.now();
  let stopped = false;
  let wake!: () => void;
  const stopSignal = new Promise<void>((resolve) => {
    wake = resolve;
  });

  function currentMemory(): WatchdogMemory {
    return { logPath, lastSyncActivityAt, stallKills };
  }

  function resetCursor(): void {
    offset = 0;
    pending = "";
    discardStraddlingLine = false;
    decoder = new TextDecoder();
  }

  async function landedMidLine(path: string, size: number): Promise<boolean> {
    if (size === 0) return false;
    try {
      const bytes = await deps.fs.readRange(path, size - 1, size);
      return bytes[0] !== 0x0a;
    } catch (e) {
      if (stopped) return true;
      deps.logger.warn("sync log boundary probe failed; discarding first line", {
        vault: vault.slug,
        logPath: path,
        error: errText(e),
      });
      return true;
    }
  }

  async function resolveLog(): Promise<string | null> {
    const target = resolvePath(vault.path);
    let entries: readonly string[];
    try {
      entries = await deps.fs.readDir(deps.syncDir);
    } catch {
      return null;
    }
    if (stopped) return null;

    const candidates: Candidate[] = [];
    for (const dir of entries) {
      if (stopped) return null;
      const configPath = join(deps.syncDir, dir, "config.json");
      let st: WatchdogStat;
      try {
        st = await deps.fs.stat(configPath);
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = await deps.fs.readJson(configPath);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      const vaultPath = parsed.vaultPath;
      if (typeof vaultPath !== "string") continue;
      if (resolvePath(vaultPath) !== target) continue;
      candidates.push({ dir, mtimeMs: st.mtimeMs });
    }

    if (stopped) return null;
    if (candidates.length === 0) return null;
    if (candidates.length > 1 && !warnedCandidates) {
      warnedCandidates = true;
      deps.logger.warn("multiple sync directories match this vault", {
        vault: vault.slug,
        syncDir: deps.syncDir,
        candidates: candidates.map((c) => c.dir),
      });
    }
    const best = candidates.reduce((a, b) =>
      b.mtimeMs > a.mtimeMs || (b.mtimeMs === a.mtimeMs && b.dir > a.dir) ? b : a,
    );

    const candidatePath = join(deps.syncDir, best.dir, "sync.log");
    let logStat: WatchdogStat;
    try {
      logStat = await deps.fs.stat(candidatePath);
    } catch {
      return null;
    }
    const midLine = await landedMidLine(candidatePath, logStat.size);
    if (stopped) return null;

    resetCursor();
    offset = logStat.size;
    inode = logStat.inode;
    lastSyncActivityAt = logStat.mtimeMs;
    logPath = candidatePath;
    lastActivityObservedAt = deps.now();
    anchored = true;
    observedMtimeMs = logStat.mtimeMs;
    discardStraddlingLine = midLine;
    deps.logger.info("sync log resolved", {
      vault: vault.slug,
      logPath: candidatePath,
      offset,
    });
    return candidatePath;
  }

  function warnIfUnresolvedTooLong(): void {
    if (warnedUnresolved) return;
    const threshold =
      config.stallTimeoutMs === 0 ? UNRESOLVED_WARN_FALLBACK_MS : config.stallTimeoutMs;
    const elapsedMs = deps.now() - startedAt;
    if (elapsedMs < threshold) return;
    warnedUnresolved = true;
    deps.logger.warn("sync log still unresolved; this vault is unprotected", {
      vault: vault.slug,
      syncDir: deps.syncDir,
      elapsedMs,
    });
  }

  function evaluateStall(mtimeMs: number): void {
    if (stopped || stallVerdictIssued || config.stallTimeoutMs === 0) return;
    const stalledForMs = deps.now() - lastActivityObservedAt;
    if (stalledForMs < config.stallTimeoutMs) return;
    stallVerdictIssued = true;
    stallKills += 1;
    deps.logger.error("sync log stalled; killing child", {
      vault: vault.slug,
      logPath,
      lastSyncActivityAt: mtimeMs,
      stalledForMs,
      thresholdMs: config.stallTimeoutMs,
    });
    onStall(
      `sync stalled: no sync.log activity for ${config.stallTimeoutMs}ms ` +
        `(last activity ${new Date(mtimeMs).toISOString()})`,
    );
  }

  function emit(line: string): void {
    if (line === "") return;
    deps.logger.info("ob output", {
      vault: vault.slug,
      source: "ob",
      stream: "sync.log",
      line: redact(line, vault.secrets ?? []),
    });
  }

  async function tail(path: string, st: WatchdogStat): Promise<void> {
    if (st.size <= offset) return;
    let start = offset;
    const available = st.size - start;
    if (available > maxTailBytes) {
      const skippedBytes = available - maxTailBytes;
      start += skippedBytes;
      const midLine = await landedMidLine(path, start);
      if (stopped) return;
      pending = "";
      decoder = new TextDecoder();
      discardStraddlingLine = midLine;
      deps.logger.warn("sync log append exceeded the per-poll cap; skipped ahead", {
        vault: vault.slug,
        logPath: path,
        skippedBytes,
        capBytes: maxTailBytes,
      });
    }

    let bytes: Uint8Array;
    try {
      bytes = await deps.fs.readRange(path, start, st.size);
    } catch (e) {
      if (stopped) return;
      deps.logger.warn("sync log read failed", {
        vault: vault.slug,
        logPath: path,
        error: errText(e),
      });
      return;
    }
    if (stopped) return;
    offset = start + bytes.length;

    const parts = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    let trailing = parts.pop() ?? "";
    if (discardStraddlingLine) {
      if (parts.length > 0) {
        parts.shift();
        discardStraddlingLine = false;
      } else {
        trailing = "";
      }
    }
    pending = trailing;
    for (const line of parts) emit(line);
  }

  async function pollOnce(): Promise<void> {
    let path = activePath;
    if (path === null) {
      path = await resolveLog();
      if (path === null) {
        if (stopped) return;
        warnIfUnresolvedTooLong();
        return;
      }
      activePath = path;
    }

    let st: WatchdogStat;
    try {
      st = await deps.fs.stat(path);
    } catch (e) {
      if (stopped) return;
      deps.logger.warn("resolved sync log became unreadable; returning to resolving", {
        vault: vault.slug,
        logPath: path,
        error: errText(e),
      });
      activePath = null;
      inode = null;
      resetCursor();
      return;
    }
    if (stopped) return;

    if (st.mtimeMs !== observedMtimeMs || st.inode !== inode) {
      lastActivityObservedAt = deps.now();
      observedMtimeMs = st.mtimeMs;
    }

    if (st.inode !== inode || st.size < offset) {
      resetCursor();
      inode = st.inode;
    }
    lastSyncActivityAt = st.mtimeMs;

    if (config.logTail) {
      await tail(path, st);
    } else {
      offset = st.size;
    }
    evaluateStall(st.mtimeMs);
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      try {
        await pollOnce();
      } catch (e) {
        deps.logger.warn("sync log poll failed", { vault: vault.slug, error: errText(e) });
      }
      if (stopped) break;
      try {
        await Promise.race([deps.sleep(config.pollIntervalMs), stopSignal]);
      } catch (e) {
        deps.logger.error("sync log poll loop stopped: sleep failed", {
          vault: vault.slug,
          error: errText(e),
        });
        stopped = true;
        activePath = null;
        return;
      }
    }
  }

  void loop();

  return {
    snapshot: () => watchdogSnapshot(config, currentMemory(), activePath !== null),
    memory: currentMemory,
    lastActivityObservedAt: (): number | null => (anchored ? lastActivityObservedAt : null),
    stop: (): void => {
      if (stopped) return;
      stopped = true;
      wake();
    },
  };
}
