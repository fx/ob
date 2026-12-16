import { describe, expect, test } from "bun:test";
import type { SyncWatchdogConfig } from "../../src/config/index.ts";
import { createLogger, type Logger } from "../../src/log.ts";
import {
  DEFAULT_MAX_TAIL_BYTES,
  DISABLED_SYNC_WATCHDOG,
  EMPTY_WATCHDOG_MEMORY,
  startWatchdog,
  type WatchdogDeps,
  type WatchdogHandle,
  watchdogIsDisabled,
  watchdogSnapshot,
} from "../../src/obsidian/watchdog.ts";
import {
  createFakeWatchdogFs,
  createPollDriver,
  errno,
  type FakeWatchdogFs,
  type PollDriver,
} from "../helpers/fakeWatchdogFs.ts";

const SYNC_DIR = "/cfg/obsidian-headless/sync";
const VAULT = { slug: "v", path: "/data/vaults/v", secrets: [] };

const TAIL_ON: SyncWatchdogConfig = {
  stallTimeoutMs: 300_000,
  pollIntervalMs: 30_000,
  logTail: true,
};
const TAIL_OFF: SyncWatchdogConfig = { ...TAIL_ON, logTail: false };

interface Captured {
  readonly level: string;
  readonly msg: string;
  readonly fields: Record<string, unknown>;
}

interface Capture {
  readonly logger: Logger;
  readonly lines: Captured[];
  tailed(): string[];
  of(msg: string): Captured[];
}

function capture(): Capture {
  const lines: Captured[] = [];
  const logger = createLogger({
    level: "trace",
    write: (raw) => {
      const {
        ts: _ts,
        level,
        msg,
        ...fields
      } = JSON.parse(raw) as {
        ts: string;
        level: string;
        msg: string;
      } & Record<string, unknown>;
      lines.push({ level, msg, fields });
    },
  });
  return {
    logger,
    lines,
    tailed: () =>
      lines
        .filter((l) => l.msg === "ob output" && l.fields.stream === "sync.log")
        .map((l) => String(l.fields.line)),
    of: (msg) => lines.filter((l) => l.msg === msg),
  };
}

function configPath(dir: string): string {
  return `${SYNC_DIR}/${dir}/config.json`;
}
function logPathOf(dir: string): string {
  return `${SYNC_DIR}/${dir}/sync.log`;
}

function seedVaultDir(
  fs: FakeWatchdogFs,
  dir: string,
  opts: { vaultPath?: string; log?: string; configMtime?: number; logMtime?: number } = {},
): void {
  fs.write(
    configPath(dir),
    JSON.stringify({ vaultPath: opts.vaultPath ?? VAULT.path }),
    opts.configMtime ?? 500,
  );
  if (opts.log !== undefined) fs.write(logPathOf(dir), opts.log, opts.logMtime ?? 1_000);
}

const ignoreStall = (_reason: string): void => undefined;

function start(
  fs: FakeWatchdogFs,
  driver: PollDriver,
  log: Capture,
  over: Partial<WatchdogDeps> = {},
  onStall: (reason: string) => void = ignoreStall,
): WatchdogHandle {
  const deps: WatchdogDeps = {
    now: driver.now,
    sleep: driver.sleep,
    fs,
    logger: log.logger,
    syncDir: SYNC_DIR,
    config: TAIL_ON,
    ...over,
  };
  return startWatchdog(VAULT, deps, onStall);
}

describe("watchdogSnapshot / watchdogIsDisabled", () => {
  test("both switches off means disabled", () => {
    expect(watchdogIsDisabled(DISABLED_SYNC_WATCHDOG)).toBe(true);
    expect(watchdogIsDisabled({ ...DISABLED_SYNC_WATCHDOG, logTail: true })).toBe(false);
    expect(watchdogIsDisabled(TAIL_ON)).toBe(false);
  });

  test("disabled reports null logPath and null lastSyncActivityAt even with memory", () => {
    const snap = watchdogSnapshot(
      DISABLED_SYNC_WATCHDOG,
      { logPath: "/x/sync.log", lastSyncActivityAt: 42, stallKills: 3 },
      true,
    );
    expect(snap.lastSyncActivityAt).toBeNull();
    expect(snap.watchdog).toEqual({
      state: "disabled",
      logPath: null,
      thresholdMs: 0,
      pollIntervalMs: 30_000,
      stallKills: 3,
    });
  });

  test("configured but unresolved reports resolving and echoes the effective config", () => {
    const snap = watchdogSnapshot(TAIL_ON, EMPTY_WATCHDOG_MEMORY, false);
    expect(snap.watchdog.state).toBe("resolving");
    expect(snap.watchdog.logPath).toBeNull();
    expect(snap.watchdog.thresholdMs).toBe(300_000);
    expect(snap.watchdog.pollIntervalMs).toBe(30_000);
    expect(snap.lastSyncActivityAt).toBeNull();
  });

  test("a retained logPath survives an unresolved state for a later child", () => {
    const snap = watchdogSnapshot(
      TAIL_ON,
      { logPath: "/x/sync.log", lastSyncActivityAt: 7, stallKills: 1 },
      false,
    );
    expect(snap.watchdog.state).toBe("resolving");
    expect(snap.watchdog.logPath).toBe("/x/sync.log");
    expect(snap.lastSyncActivityAt).toBe(7);
  });
});

describe("watchdog — resolution", () => {
  test("selects the directory whose config.json vaultPath matches", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa", "bbb"]);
    seedVaultDir(fs, "aaa", { vaultPath: "/data/vaults/other", log: "" });
    seedVaultDir(fs, "bbb", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    const snap = wd.snapshot();
    expect(snap.watchdog.state).toBe("armed");
    expect(snap.watchdog.logPath).toBe(logPathOf("bbb"));
    expect(log.of("sync log resolved")).toHaveLength(1);
    wd.stop();
  });

  test("a prefix of the vault path is not a match", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { vaultPath: "/data/vaults/vault2", log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.state).toBe("resolving");
    expect(wd.snapshot().watchdog.logPath).toBeNull();
    wd.stop();
  });

  test("a non-normalized vaultPath still matches after normalization", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { vaultPath: "/data/vaults/other/../v", log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("aaa"));
    wd.stop();
  });

  test("an absent sync directory leaves the vault dormant and observable", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();

    const wd = start(fs, driver, log);
    await driver.settle();
    await driver.nextPoll();
    await driver.nextPoll();
    const snap = wd.snapshot();
    expect(snap.watchdog.state).toBe("resolving");
    expect(snap.watchdog.logPath).toBeNull();
    expect(snap.lastSyncActivityAt).toBeNull();
    expect(log.lines.some((l) => l.level === "error")).toBe(false);
    wd.stop();
  });

  test("resolution is retried on later polls until it succeeds", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.state).toBe("resolving");

    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });
    await driver.nextPoll();
    expect(wd.snapshot().watchdog.state).toBe("armed");
    wd.stop();
  });

  test("an unreadable config.json is skipped without aborting the scan", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["junk", "bbb"]);
    seedVaultDir(fs, "bbb", { log: "" });
    fs.write(configPath("junk"), "{}", 400);
    fs.fail(configPath("junk"), errno("EACCES", configPath("junk")));

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("bbb"));
    wd.stop();
  });

  test("a missing config.json is skipped without aborting the scan", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["empty", "bbb"]);
    seedVaultDir(fs, "bbb", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("bbb"));
    wd.stop();
  });

  test("a malformed config.json is skipped without aborting the scan", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["broken", "bbb"]);
    seedVaultDir(fs, "bbb", { log: "" });
    fs.write(configPath("broken"), "{ not json", 400);

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("bbb"));
    wd.stop();
  });

  test("a config.json that is not an object, or lacks a string vaultPath, is skipped", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["nullish", "numeric", "bbb"]);
    seedVaultDir(fs, "bbb", { log: "" });
    fs.write(configPath("nullish"), "null", 400);
    fs.write(configPath("numeric"), JSON.stringify({ vaultPath: 7 }), 400);

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("bbb"));
    wd.stop();
  });

  test("ambiguity resolves to the newest config.json and warns naming every candidate", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["stale", "fresh"]);
    seedVaultDir(fs, "stale", { log: "", configMtime: 100 });
    seedVaultDir(fs, "fresh", { log: "", configMtime: 900 });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("fresh"));
    const warns = log.of("multiple sync directories match this vault");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields.candidates).toEqual(["stale", "fresh"]);
    wd.stop();
  });

  test("several matching directories with no sync.log yet warn once, not on every poll", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["stale", "fresh"]);
    seedVaultDir(fs, "stale", { configMtime: 100 });
    seedVaultDir(fs, "fresh", { configMtime: 900 });

    const wd = start(fs, driver, log);
    for (let i = 0; i < 4; i++) await driver.nextPoll();
    await driver.settle();
    expect(wd.snapshot().watchdog.state).toBe("resolving");
    expect(log.of("multiple sync directories match this vault")).toHaveLength(1);
    wd.stop();
  });

  test("an exact mtime tie breaks to the lexicographically greatest directory", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["zzz", "aaa"]);
    seedVaultDir(fs, "zzz", { log: "", configMtime: 500 });
    seedVaultDir(fs, "aaa", { log: "", configMtime: 500 });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.logPath).toBe(logPathOf("zzz"));
    wd.stop();
  });

  test("a matching directory whose sync.log does not exist yet stays resolving", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa");

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.state).toBe("resolving");

    fs.write(logPathOf("aaa"), "", 1_000);
    await driver.nextPoll();
    expect(wd.snapshot().watchdog.state).toBe("armed");
    wd.stop();
  });

  test("warns exactly once per child lifetime when still unresolved past the threshold", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(log.of("sync log still unresolved; this vault is unprotected")).toHaveLength(0);

    driver.advance(299_000);
    await driver.nextPoll();
    expect(log.of("sync log still unresolved; this vault is unprotected")).toHaveLength(0);

    driver.advance(2_000);
    await driver.nextPoll();
    await driver.nextPoll();
    await driver.nextPoll();
    const warns = log.of("sync log still unresolved; this vault is unprotected");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields.syncDir).toBe(SYNC_DIR);
    expect(warns[0]?.fields.vault).toBe("v");
    wd.stop();
  });

  test("with stall detection off the unresolved warning falls back to the default timer", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();

    const wd = start(fs, driver, log, { config: { ...TAIL_ON, stallTimeoutMs: 0 } });
    await driver.settle();
    driver.advance(299_999);
    await driver.nextPoll();
    expect(log.of("sync log still unresolved; this vault is unprotected")).toHaveLength(0);
    driver.advance(1);
    await driver.nextPoll();
    expect(log.of("sync log still unresolved; this vault is unprotected")).toHaveLength(1);
    wd.stop();
  });
});

describe("watchdog — tail", () => {
  test("does not replay the backlog, and emits only what is appended after", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    const backlog = `${Array.from({ length: 20_000 }, (_, i) => `old line ${i}`).join("\n")}\n`;
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: backlog });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(log.tailed()).toEqual([]);

    fs.append(logPathOf("aaa"), "Fully synced\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["Fully synced"]);
    wd.stop();
  });

  test("sync.log lines are redacted, each line of a password that spans lines too", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = startWatchdog(
      { ...VAULT, secrets: ["alpha\nbeta"] },
      {
        now: driver.now,
        sleep: driver.sleep,
        fs,
        logger: log.logger,
        syncDir: SYNC_DIR,
        config: TAIL_ON,
      },
      ignoreStall,
    );
    await driver.settle();
    fs.append(logPathOf("aaa"), "key alpha\nbeta ok\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["key [redacted]", "[redacted] ok"]);
    wd.stop();
  });

  test("resolution on a line boundary discards nothing", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "Connecting...\n" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "Fully synced\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["Fully synced"]);
    wd.stop();
  });

  test("resolution on an empty file treats byte 0 as a boundary", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "first line\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["first line"]);
    wd.stop();
  });

  test("resolution mid-line drops the straddling line and emits the next one", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "Connect" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "ing...\n", 2_000);
    await driver.nextPoll();
    fs.append(logPathOf("aaa"), "Fully synced\n", 3_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["Fully synced"]);
    wd.stop();
  });

  test("a mid-line anchor stays in discard until a newline actually arrives", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "Conn" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "ect", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual([]);
    fs.append(logPathOf("aaa"), "ing...\nFully synced\n", 3_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["Fully synced"]);
    wd.stop();
  });

  test("an incomplete trailing line is buffered until its newline arrives", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "Fully ", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual([]);
    fs.append(logPathOf("aaa"), "synced\n", 3_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["Fully synced"]);
    wd.stop();
  });

  test("empty lines are never forwarded", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "one\n\n\ntwo\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["one", "two"]);
    wd.stop();
  });

  test("forwarded lines carry the same field shape as stdio forwarding", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "Fully synced\n", 2_000);
    await driver.nextPoll();
    const line = log.of("ob output")[0];
    expect(line?.level).toBe("info");
    expect(line?.fields).toEqual({
      vault: "v",
      source: "ob",
      stream: "sync.log",
      line: "Fully synced",
    });
    wd.stop();
  });

  test("truncation under the tail re-reads from byte zero, emitting each line once", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "x".repeat(4_096) });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.write(logPathOf("aaa"), "line one\nline two\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["line one", "line two"]);
    expect(log.lines.some((l) => l.level === "error")).toBe(false);
    wd.stop();
  });

  test("a replacement inode is read from the start even when the file grew", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "short\n" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.replaceFile(logPathOf("aaa"), "rotated one\nrotated two\n", {
      mtimeMs: 2_000,
      inode: "rotated",
    });
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["rotated one", "rotated two"]);
    wd.stop();
  });

  test("an append past the per-poll cap skips ahead, warns, and drops the partial line", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log, { maxTailBytes: 32 });
    await driver.settle();
    fs.append(logPathOf("aaa"), `${"a".repeat(100)}\nkept one\nkept two\n`, 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["kept one", "kept two"]);
    const warns = log.of("sync log append exceeded the per-poll cap; skipped ahead");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields.capBytes).toBe(32);
    expect(warns[0]?.fields.skippedBytes).toBe(119 - 32);
    wd.stop();
  });

  test("an over-cap span that lands on a line boundary discards nothing", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log, { maxTailBytes: 10 });
    await driver.settle();
    fs.append(logPathOf("aaa"), "junkjunk\nkept\nmore\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["kept", "more"]);
    const warns = log.of("sync log append exceeded the per-poll cap; skipped ahead");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields.skippedBytes).toBe(9);
    wd.stop();
  });

  test("the per-poll cap defaults to 262144 bytes when not injected", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), `${"a".repeat(DEFAULT_MAX_TAIL_BYTES + 10)}\nkept\n`, 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["kept"]);
    expect(log.of("sync log append exceeded the per-poll cap; skipped ahead")).toHaveLength(1);
    wd.stop();
  });

  test("a read error is warned and does not stop later polls", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "lost\n", 2_000);
    const boom = new Error("EIO: read failed");
    const original = fs.readRange.bind(fs);
    let failNext = true;
    Object.assign(fs, {
      readRange: async (p: string, s: number, e: number): Promise<Uint8Array> => {
        if (failNext) {
          failNext = false;
          throw boom;
        }
        return original(p, s, e);
      },
    });
    await driver.nextPoll();
    expect(log.of("sync log read failed")).toHaveLength(1);
    expect(log.tailed()).toEqual([]);

    fs.append(logPathOf("aaa"), "found\n", 3_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["lost", "found"]);
    wd.stop();
  });

  test("a failing boundary probe warns and discards the first line", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "Connecting..." });
    const original = fs.readRange.bind(fs);
    let probed = false;
    Object.assign(fs, {
      readRange: async (p: string, s: number, e: number): Promise<Uint8Array> => {
        if (!probed) {
          probed = true;
          throw new Error("EIO: probe failed");
        }
        return original(p, s, e);
      },
    });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(log.of("sync log boundary probe failed; discarding first line")).toHaveLength(1);
    fs.append(logPathOf("aaa"), "\nFully synced\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual(["Fully synced"]);
    wd.stop();
  });

  test("tailing off keeps resolution and lastSyncActivityAt but forwards nothing", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log, { config: TAIL_OFF });
    await driver.settle();
    fs.append(logPathOf("aaa"), "Fully synced\n", 2_000);
    await driver.nextPoll();
    expect(log.tailed()).toEqual([]);
    expect(wd.snapshot().lastSyncActivityAt).toBe(2_000);
    expect(wd.snapshot().watchdog.state).toBe("armed");
    expect(fs.rangeCalls.filter((c) => c.path === logPathOf("aaa"))).toHaveLength(0);
    wd.stop();
  });
});

describe("watchdog — activity reporting and memory", () => {
  test("lastSyncActivityAt tracks the most recently observed mtime", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 1_111 });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().lastSyncActivityAt).toBe(1_111);

    fs.append(logPathOf("aaa"), "tick\n", 2_222);
    await driver.nextPoll();
    expect(wd.snapshot().lastSyncActivityAt).toBe(2_222);
    expect(wd.snapshot().watchdog.stallKills).toBe(0);
    wd.stop();
  });

  test("a vanished log returns to resolving while retaining the evidence", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 1_500 });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.snapshot().watchdog.state).toBe("armed");

    fs.remove(logPathOf("aaa"));
    await driver.nextPoll();
    const snap = wd.snapshot();
    expect(snap.watchdog.state).toBe("resolving");
    expect(snap.watchdog.logPath).toBe(logPathOf("aaa"));
    expect(snap.lastSyncActivityAt).toBe(1_500);
    expect(log.of("resolved sync log became unreadable; returning to resolving")).toHaveLength(1);

    fs.write(logPathOf("aaa"), "reborn\n", 3_000);
    await driver.nextPoll();
    expect(wd.snapshot().watchdog.state).toBe("armed");
    expect(log.tailed()).toEqual([]);
    wd.stop();
  });

  test("memory() carries logPath and lastSyncActivityAt into the next child", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 4_242 });

    const first = start(fs, driver, log);
    await driver.settle();
    const memory = first.memory();
    first.stop();
    expect(memory).toEqual({
      logPath: logPathOf("aaa"),
      lastSyncActivityAt: 4_242,
      stallKills: 0,
    });

    const driver2 = createPollDriver();
    const fs2 = createFakeWatchdogFs();
    const second = startWatchdog(
      VAULT,
      {
        now: driver2.now,
        sleep: driver2.sleep,
        fs: fs2,
        logger: log.logger,
        syncDir: SYNC_DIR,
        config: TAIL_ON,
        memory,
      },
      ignoreStall,
    );
    await driver2.settle();
    const snap = second.snapshot();
    expect(snap.watchdog.state).toBe("resolving");
    expect(snap.watchdog.logPath).toBe(logPathOf("aaa"));
    expect(snap.lastSyncActivityAt).toBe(4_242);
    expect(snap.watchdog.stallKills).toBe(0);
    second.stop();
  });
});

describe("watchdog — lastActivityObservedAt()", () => {
  test("is null until this child resolves a log, then the anchor instant", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    driver.advance(5_000);

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.lastActivityObservedAt()).toBeNull();

    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 1 });
    driver.advance(30_000);
    await driver.nextPoll();
    expect(wd.snapshot().watchdog.state).toBe("armed");
    expect(wd.lastActivityObservedAt()).toBe(35_000);
    wd.stop();
  });

  test("advances to the poll instant on an mtime change, and only then", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 1_000 });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(wd.lastActivityObservedAt()).toBe(0);

    fs.append(logPathOf("aaa"), "tick\n", 2_000);
    driver.advance(30_000);
    await driver.nextPoll();
    expect(wd.lastActivityObservedAt()).toBe(30_000);

    driver.advance(30_000);
    await driver.nextPoll();
    expect(wd.lastActivityObservedAt()).toBe(30_000);

    wd.stop();
    expect(wd.lastActivityObservedAt()).toBe(30_000);
  });

  test("keeps its value when the log vanishes and the watchdog returns to resolving", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 1_000 });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.remove(logPathOf("aaa"));
    driver.advance(30_000);
    await driver.nextPoll();
    expect(wd.snapshot().watchdog.state).toBe("resolving");
    expect(wd.lastActivityObservedAt()).toBe(0);
    wd.stop();
  });
});

describe("watchdog — lifecycle", () => {
  test("stop() is idempotent and prevents any further poll", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    wd.stop();
    wd.stop();

    fs.append(logPathOf("aaa"), "after stop\n", 9_000);
    driver.release();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(log.tailed()).toEqual([]);
  });

  test("the poll sleep uses the configured interval", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();

    const wd = start(fs, driver, log, { config: { ...TAIL_ON, pollIntervalMs: 5_000 } });
    await driver.settle();
    expect(driver.sleeps[0]).toBe(5_000);
    wd.stop();
  });

  test("stop() during an in-flight resolution commits nothing and emits nothing", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realReadDir = fs.readDir.bind(fs);
    Object.assign(fs, {
      readDir: async (p: string): Promise<readonly string[]> => {
        await gate;
        return realReadDir(p);
      },
    });

    const wd = start(fs, driver, log);
    wd.stop();
    release();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    const snap = wd.snapshot();
    expect(snap.watchdog.state).toBe("resolving");
    expect(snap.watchdog.logPath).toBeNull();
    expect(log.of("sync log resolved")).toHaveLength(0);
    expect(log.of("sync log still unresolved; this vault is unprotected")).toHaveLength(0);
  });

  test("stop() during an in-flight tail read forwards nothing", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    fs.append(logPathOf("aaa"), "late line\n", 2_000);

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realReadRange = fs.readRange.bind(fs);
    Object.assign(fs, {
      readRange: async (p: string, s: number, e: number): Promise<Uint8Array> => {
        await gate;
        return realReadRange(p, s, e);
      },
    });
    driver.release();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    wd.stop();
    release();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(log.tailed()).toEqual([]);
  });

  test("stop() during a failing stat neither warns nor unresolves", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, driver, log);
    await driver.settle();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    Object.assign(fs, {
      stat: async (): Promise<never> => {
        await gate;
        throw errno("ENOENT", logPathOf("aaa"));
      },
    });
    driver.release();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    wd.stop();
    release();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(log.of("resolved sync log became unreadable; returning to resolving")).toHaveLength(0);
    expect(wd.snapshot().watchdog.state).toBe("armed");
  });

  test("a rejecting sleep stands the watchdog down instead of escaping as an unhandled rejection", async () => {
    const fs = createFakeWatchdogFs();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "" });

    const wd = start(fs, createPollDriver(), log, {
      sleep: async (): Promise<void> => {
        throw new Error("timer subsystem is gone");
      },
    });
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(log.of("sync log poll loop stopped: sleep failed")).toHaveLength(1);
    expect(wd.snapshot().watchdog.state).toBe("resolving");
    wd.stop();
  });

  test("a poll that throws is logged and the loop keeps going", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    Object.assign(fs, {
      readDir: async (): Promise<readonly string[]> => null as unknown as readonly string[],
    });

    const wd = start(fs, driver, log);
    await driver.settle();
    expect(log.of("sync log poll failed")).toHaveLength(1);
    await driver.nextPoll();
    expect(log.of("sync log poll failed")).toHaveLength(2);
    wd.stop();
  });
});

describe("watchdog — stall detection", () => {
  function armed(
    over: Partial<WatchdogDeps> = {},
    opts: { log?: string; logMtime?: number } = {},
  ): {
    fs: FakeWatchdogFs;
    driver: PollDriver;
    log: Capture;
    wd: WatchdogHandle;
    stalls: string[];
  } {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", {
      log: opts.log ?? "",
      ...(opts.logMtime !== undefined ? { logMtime: opts.logMtime } : {}),
    });
    const stalls: string[] = [];
    const wd = start(fs, driver, log, over, (reason) => stalls.push(reason));
    return { fs, driver, log, wd, stalls };
  }

  test("a wedged child is killed exactly one threshold after the anchor", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    expect(fx.wd.snapshot().watchdog.state).toBe("armed");

    fx.driver.advance(299_999);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);

    fx.driver.advance(1);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([
      "sync stalled: no sync.log activity for 300000ms (last activity 1970-01-01T00:00:01.000Z)",
    ]);
    expect(fx.wd.snapshot().watchdog.stallKills).toBe(1);
    fx.wd.stop();
  });

  test("the stall error carries the fields an operator needs", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    fx.driver.advance(300_000);
    await fx.driver.nextPoll();
    const errors = fx.log.of("sync log stalled; killing child");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.level).toBe("error");
    expect(errors[0]?.fields).toEqual({
      vault: "v",
      logPath: logPathOf("aaa"),
      lastSyncActivityAt: 1_000,
      stalledForMs: 300_000,
      thresholdMs: 300_000,
    });
    fx.wd.stop();
  });

  test("staleness anchors at resolution, so an already-ancient mtime is not a kill", async () => {
    const fx = armed({}, { logMtime: 0 });
    fx.driver.advance(4 * 24 * 3_600_000);
    await fx.driver.settle();
    expect(fx.stalls).toEqual([]);
    expect(fx.wd.snapshot().lastSyncActivityAt).toBe(0);

    fx.driver.advance(299_999);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);
    fx.wd.stop();
  });

  test("time spent unresolved contributes nothing to staleness", async () => {
    const fs = createFakeWatchdogFs();
    const driver = createPollDriver();
    const log = capture();
    const stalls: string[] = [];
    fs.addDir(SYNC_DIR, []);
    const wd = start(fs, driver, log, {}, (reason) => stalls.push(reason));

    await driver.settle();
    for (let i = 0; i < 20; i++) {
      driver.advance(30_000);
      await driver.nextPoll();
    }
    expect(stalls).toEqual([]);
    expect(wd.snapshot().watchdog.state).toBe("resolving");

    fs.addDir(SYNC_DIR, ["aaa"]);
    seedVaultDir(fs, "aaa", { log: "", logMtime: 1_000 });
    await driver.nextPoll();
    expect(wd.snapshot().watchdog.state).toBe("armed");
    driver.advance(299_999);
    await driver.nextPoll();
    expect(stalls).toEqual([]);
    driver.advance(1);
    await driver.nextPoll();
    expect(stalls).toHaveLength(1);
    wd.stop();
  });

  test("a progressing sync is never killed however long it runs", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    for (let i = 1; i <= 120; i++) {
      fx.fs.append(logPathOf("aaa"), `Fully synced ${i}\n`, 1_000 + i * 30_000);
      fx.driver.advance(30_000);
      await fx.driver.nextPoll();
    }
    expect(fx.stalls).toEqual([]);
    expect(fx.wd.snapshot().watchdog.stallKills).toBe(0);
    expect(fx.wd.snapshot().lastSyncActivityAt).toBe(1_000 + 120 * 30_000);
    fx.wd.stop();
  });

  test("a slow-but-writing first sync survives past many thresholds", async () => {
    const fx = armed({ config: { ...TAIL_ON, logTail: false } }, { logMtime: 1_000 });
    await fx.driver.settle();
    for (let i = 1; i <= 40; i++) {
      fx.fs.append(logPathOf("aaa"), "progress\n", 1_000 + i * 120_000);
      fx.driver.advance(120_000);
      await fx.driver.nextPoll();
    }
    expect(fx.stalls).toEqual([]);
    fx.wd.stop();
  });

  test("a rotation carrying the same mtime counts as activity, not silence", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    fx.driver.advance(299_000);
    fx.fs.replaceFile(logPathOf("aaa"), "", { mtimeMs: 1_000, inode: "rotated" });
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);

    fx.driver.advance(299_999);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);
    fx.driver.advance(1);
    await fx.driver.nextPoll();
    expect(fx.stalls).toHaveLength(1);
    fx.wd.stop();
  });

  test("an mtime that moves backwards is still activity", async () => {
    const fx = armed({}, { logMtime: 5_000 });
    await fx.driver.settle();
    fx.driver.advance(299_000);
    fx.fs.append(logPathOf("aaa"), "restored\n", 1_000);
    await fx.driver.nextPoll();
    fx.driver.advance(299_999);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);
    fx.wd.stop();
  });

  test("at most one verdict per child lifetime", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    fx.driver.advance(300_000);
    await fx.driver.nextPoll();
    expect(fx.stalls).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      fx.driver.advance(300_000);
      await fx.driver.nextPoll();
    }
    expect(fx.stalls).toHaveLength(1);
    expect(fx.wd.snapshot().watchdog.stallKills).toBe(1);
    fx.wd.stop();
  });

  test("stop() before the deciding poll suppresses the verdict entirely", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    fx.driver.advance(600_000);
    fx.wd.stop();
    fx.driver.release();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(fx.stalls).toEqual([]);
    expect(fx.wd.snapshot().watchdog.stallKills).toBe(0);
  });

  test("stop() landing mid-poll suppresses the verdict", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    fx.driver.advance(600_000);

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realStat = fx.fs.stat.bind(fx.fs);
    Object.assign(fx.fs, {
      stat: async (p: string) => {
        await gate;
        return realStat(p);
      },
    });
    fx.driver.release();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    fx.wd.stop();
    release();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(fx.stalls).toEqual([]);
  });

  test("threshold 0 keeps the tail running and never kills — the `tailing` state", async () => {
    const fx = armed({ config: { stallTimeoutMs: 0, pollIntervalMs: 30_000, logTail: true } });
    await fx.driver.settle();
    expect(fx.wd.snapshot().watchdog.state).toBe("tailing");
    expect(fx.wd.snapshot().watchdog.thresholdMs).toBe(0);

    fx.fs.append(logPathOf("aaa"), "still tailing\n", 2_000);
    fx.driver.advance(24 * 3_600_000);
    await fx.driver.nextPoll();
    expect(fx.log.tailed()).toEqual(["still tailing"]);
    expect(fx.stalls).toEqual([]);
    expect(fx.wd.snapshot().watchdog.stallKills).toBe(0);
    fx.wd.stop();
  });

  test("a log that vanishes re-anchors on re-resolution rather than stalling", async () => {
    const fx = armed({}, { logMtime: 1_000 });
    await fx.driver.settle();
    fx.driver.advance(200_000);
    fx.fs.remove(logPathOf("aaa"));
    await fx.driver.nextPoll();
    expect(fx.wd.snapshot().watchdog.state).toBe("resolving");

    fx.driver.advance(600_000);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);

    fx.fs.write(logPathOf("aaa"), "", 1_000);
    await fx.driver.nextPoll();
    expect(fx.wd.snapshot().watchdog.state).toBe("armed");
    fx.driver.advance(299_999);
    await fx.driver.nextPoll();
    expect(fx.stalls).toEqual([]);
    fx.driver.advance(1);
    await fx.driver.nextPoll();
    expect(fx.stalls).toHaveLength(1);
    fx.wd.stop();
  });

  test("stallKills carried in from a previous child keeps counting up", async () => {
    const fx = armed(
      { memory: { logPath: logPathOf("aaa"), lastSyncActivityAt: 1, stallKills: 2 } },
      { logMtime: 1_000 },
    );
    await fx.driver.settle();
    fx.driver.advance(300_000);
    await fx.driver.nextPoll();
    expect(fx.wd.snapshot().watchdog.stallKills).toBe(3);
    expect(fx.wd.memory().stallKills).toBe(3);
    fx.wd.stop();
  });
});
