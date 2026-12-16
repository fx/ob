import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, SyncWatchdogConfig } from "../../src/config/index.ts";
import { createLogger } from "../../src/log.ts";
import {
  AuthMissingError,
  SyncConfigPermanentError,
  isAllRunning,
  startSupervisor,
  unhealthyVaults,
} from "../../src/obsidian/index.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";
import { createFakeWatchdogFs, createPollDriver } from "../helpers/fakeWatchdogFs.ts";
import { tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF, makeVaultStatus } from "../helpers/vaultStatus.ts";
import { nextMacrotask } from "../helpers/wait.ts";

const silentLog = createLogger({ level: "error", write: () => undefined });

function makeTmp(prefix = "sup"): string {
  return tempDir(prefix);
}

function buildConfig(over: Partial<Config> = {}): Config {
  const dataDir = makeTmp("data");
  return {
    obsidianAuthToken: "abc",
    vaults: [{ name: "v", slug: "v" }],
    dataDir,
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "Xenova/all-MiniLM-L6-v2",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
    ...over,
  };
}

const noSleep = async (_ms: number): Promise<void> => undefined;

function tick(): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, 0));
}

async function waitForCalls(sp: ReturnType<typeof createFakeSpawner>, n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (sp.calls.length >= n) return;
    await tick();
  }
  throw new Error(`waitForCalls(${n}) timed out at ${sp.calls.length}`);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`waitFor(${label}) timed out`);
}

describe("startSupervisor — first start, fresh dir", () => {
  test("creates vault dir, runs sync-status then sync-setup then sync", async () => {
    const xdg = makeTmp("xdg");
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit, pid: 7777 });

    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      xdgConfigHome: xdg,
      homeDir: makeTmp("home"),
    });

    const initialList = sup.list();
    expect(initialList).toHaveLength(1);
    expect(initialList[0]?.slug).toBe("v");

    await waitForCalls(sp, 3);

    const vaultPath = join(cfg.dataDir, "vaults", "v");
    expect(existsSync(vaultPath)).toBe(true);
    expect(statSync(vaultPath).mode & 0o777).toBe(0o700);
    expect(sp.calls.map((c) => c.args[0])).toEqual(["sync-status", "sync-setup", "sync"]);
    expect(sp.calls[1]?.args).toEqual(["sync-setup", "--vault", "v", "--path", vaultPath]);
    expect(sp.calls[2]?.args).toEqual(["sync", "--continuous", "--path", vaultPath]);

    resolveSync(0);
    await sup.stop();
  });

  test("skips setup when sync-status returns 0", async () => {
    const xdg = makeTmp("xdg");
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });

    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      xdgConfigHome: xdg,
      homeDir: makeTmp("home"),
    });

    await waitForCalls(sp, 2);
    expect(sp.calls.map((c) => c.args[0])).toEqual(["sync-status", "sync"]);
    resolveSync(0);
    await sup.stop();
  });
});

describe("startSupervisor — bootstrap", () => {
  test("AuthMissingError propagates when no token", async () => {
    const xdg = makeTmp("xdg");
    const cfg = buildConfig({ obsidianAuthToken: "abc" });
    const sp = createFakeSpawner();
    let err: unknown;
    try {
      await startSupervisor({ ...cfg, obsidianAuthToken: "" } as Config, {
        logger: silentLog,
        spawner: sp,
        sleep: noSleep,
        xdgConfigHome: xdg,
        homeDir: makeTmp("home"),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AuthMissingError);
  });

  test("skipAuthBootstrap allows bypassing the bootstrap step", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const xdg = makeTmp("xdg");
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      xdgConfigHome: xdg,
      homeDir: makeTmp("home"),
    });
    await waitForCalls(sp, 2);
    expect(sp.calls.map((c) => c.args[0])).toEqual(["sync-status", "sync"]);
    expect(readdirSync(xdg)).toEqual([]);
    resolveSync(0);
    await sup.stop();
  });

  test("authFs override is plumbed through", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    let writeCalled = false;
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      xdgConfigHome: makeTmp("xdg"),
      homeDir: makeTmp("home"),
      authFs: {
        mkdir: async () => undefined,
        readFile: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        writeFile: async () => {
          writeCalled = true;
        },
        chmod: async () => undefined,
        stat: async () => ({ mode: 0o100600 }),
      },
    });
    expect(writeCalled).toBe(true);
    resolveSync(0);
    await sup.stop();
  });
});

describe("startSupervisor — read-only token mount", () => {
  async function startWithReadOnlyToken(fileMode: number): Promise<string[]> {
    const lines: string[] = [];
    const logger = createLogger({ level: "trace", write: (l) => lines.push(l) });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const sup = await startSupervisor(buildConfig(), {
      logger,
      spawner: sp,
      sleep: noSleep,
      xdgConfigHome: "/ro",
      homeDir: makeTmp("ob-home-"),
      authFs: {
        mkdir: async () => undefined,
        readFile: async () => "abc",
        writeFile: async () => undefined,
        chmod: async () => {
          throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
        },
        stat: async (p) => ({ mode: p.endsWith("auth_token") ? 0o100000 | fileMode : 0o40700 }),
      },
    });
    await waitForCalls(sp, 2);
    resolveSync(0);
    await sup.stop();
    return lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.level === "warn")
      .map((l) => JSON.stringify({ msg: l.msg, path: l.path, mode: l.mode }));
  }

  test("mode 0600 starts silently", async () => {
    expect(await startWithReadOnlyToken(0o600)).toEqual([]);
  });

  test("mode 0644 starts with one warning naming the path and its mode", async () => {
    expect(await startWithReadOnlyToken(0o644)).toEqual([
      JSON.stringify({
        msg: "auth-token mode cannot be changed",
        path: "/ro/obsidian-headless/auth_token",
        mode: "0644",
      }),
    ]);
  });
});

describe("startSupervisor — failure paths", () => {
  test("mkdir failure marks vault failed without spawning", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async () => {
        throw new Error("EACCES: read-only");
      },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    const status = sup.get("v");
    expect(status?.state).toBe("failed");
    expect(status?.lastError).toContain("EACCES");
    expect(sp.calls).toHaveLength(0);
    await sup.stop();
  });

  test("a failure that carries the vault password is redacted in the log and the status", async () => {
    const cfg = buildConfig({ vaults: [{ name: "v", slug: "v", e2eePassword: "alpha\nbeta" }] });
    const lines: string[] = [];
    const sup = await startSupervisor(cfg, {
      logger: createLogger({ level: "trace", write: (l) => lines.push(l) }),
      spawner: createFakeSpawner(),
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async () => {
        throw new Error("EACCES near alpha\nbeta");
      },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    expect(sup.get("v")?.lastError).toBe("mkdir failed: EACCES near [redacted]");
    expect(lines.join("\n")).toContain("vault directory mkdir failed");
    expect(lines.join("\n")).not.toMatch(/alpha|beta/);
    await sup.stop();
  });

  test("mkdir failure with non-Error stringifies", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async () => {
        throw "raw mkdir failure";
      },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    expect(sup.get("v")?.lastError).toContain("raw mkdir failure");
    await sup.stop();
  });

  test("setup permanent failure marks vault failed", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    for (let i = 0; i < 5; i++) sp.enqueue({ exitCode: 1 });

    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      setupBackoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 5 },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    expect(sp.calls).toHaveLength(6);
    await sup.stop();
  });

  test("setup raising synchronous spawn failures eventually marks vault failed (after maxAttempts)", async () => {
    const cfg = buildConfig();
    const sp = {
      calls: [] as { cmd: string; args: readonly string[] }[],
      run: (): never => {
        throw new Error("synchronous spawn failure");
      },
    };
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      setupBackoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 2 },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    expect(sup.get("v")?.lastError).toContain("permanently");
    await sup.stop();
  });

  test("setup retries through transient sync-setup launch failures and eventually succeeds", async () => {
    const cfg = buildConfig();
    let setupThrows = 2;
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const empty = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(c): void {
          c.close();
        },
      });
    const customSpawner = {
      calls,
      run: (cmd: string, args: readonly string[]) => {
        calls.push({ cmd, args });
        const op = args[0];
        if (op === "sync-status") {
          return {
            pid: 1,
            stdout: empty(),
            stderr: empty(),
            exited: Promise.resolve(1),
            kill: (): void => undefined,
          };
        }
        if (op === "sync-setup") {
          if (setupThrows > 0) {
            setupThrows--;
            throw new Error(`transient ENOENT #${setupThrows + 1}`);
          }
          return {
            pid: 1,
            stdout: empty(),
            stderr: empty(),
            exited: Promise.resolve(0),
            kill: (): void => undefined,
          };
        }
        return {
          pid: 99,
          stdout: empty(),
          stderr: empty(),
          exited: syncExit,
          kill: (): void => {
            resolveSync(0);
          },
        };
      },
    };
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: customSpawner,
      sleep: noSleep,
      skipAuthBootstrap: true,
      setupBackoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 5 },
    });
    await waitFor(
      () => sup.get("v")?.state === "running",
      "vault running after transient setup throws",
    );
    expect(calls.length).toBeGreaterThanOrEqual(4);
    await sup.stop();
  });

  test("supervisor.stop() cancels in-flight init pipeline and prevents further setup invocations", async () => {
    const cfg = buildConfig();
    let releaseStatus!: (n: number) => void;
    const statusGate = new Promise<number>((r) => {
      releaseStatus = r;
    });
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const customSpawner = {
      calls,
      run: (cmd: string, args: readonly string[]) => {
        calls.push({ cmd, args });
        return {
          pid: 1,
          stdout: new ReadableStream<Uint8Array>({
            start(c): void {
              c.close();
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            start(c): void {
              c.close();
            },
          }),
          exited: statusGate,
          kill: (): void => releaseStatus(0),
        };
      },
    };
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: customSpawner,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    await waitForCalls({ calls } as unknown as ReturnType<typeof createFakeSpawner>, 1);
    expect(calls.length).toBe(1);
    const stopP = sup.stop();
    releaseStatus(0);
    await stopP;
    expect(calls.length).toBe(1);
  });
});

describe("Supervisor stop during startup", () => {
  const twoVaults = (): Config =>
    buildConfig({
      vaults: [
        { name: "one", slug: "one" },
        { name: "two", slug: "two" },
      ],
      syncConfigEnv: { mode: "bidirectional" },
    });

  async function stopWhile(
    hangOn: (call: { args: readonly string[] }) => boolean,
    calls: number,
  ): Promise<string[]> {
    const cfg = twoVaults();
    let finish!: (code: number) => void;
    const hung = new Promise<number>((r) => {
      finish = r;
    });
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 0 } });
    for (let i = 0; i < 50; i++) {
      sp.enqueue((call) => {
        if (hangOn(call)) return { exitWhen: hung };
        if (call.args[0] !== "sync") return { exitCode: 0 };
        let exit!: (code: number) => void;
        const exited = new Promise<number>((r) => {
          exit = r;
        });
        return { exitWhen: exited, onKill: () => exit(0) };
      });
    }
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    await waitForCalls(sp, calls);
    const stopped = sup.stop();
    finish(0);
    await stopped;
    return sp.calls.map(
      (c) => `${c.args[0]} ${c.args[c.args.indexOf("--path") + 1]?.split("/").at(-1)}`,
    );
  }

  async function stopDuringMkdir(fails: boolean): Promise<string[]> {
    const sp = createFakeSpawner();
    const made: string[] = [];
    let entered!: () => void;
    const inMkdir = new Promise<void>((r) => {
      entered = r;
    });
    let finish!: () => void;
    const gate = new Promise<void>((r) => {
      finish = r;
    });
    const sup = await startSupervisor(twoVaults(), {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async (path) => {
        made.push(String(path).split("/").at(-1) as string);
        entered();
        await gate;
        if (fails) throw new Error("mkdir failed");
      },
    });
    await inMkdir;
    const stopped = sup.stop();
    finish();
    await stopped;
    return [...made.map((m) => `mkdir ${m}`), ...sp.calls.map((c) => c.args.join(" "))];
  }

  test("a stop while the first vault's folder is created starts nothing", async () => {
    expect(await stopDuringMkdir(false)).toEqual(["mkdir one"]);
  });

  test("a stop while the first vault's folder fails to be created starts nothing", async () => {
    expect(await stopDuringMkdir(true)).toEqual(["mkdir one"]);
  });

  test("a stop while the first vault checks its setup starts nothing more", async () => {
    expect(await stopWhile((c) => c.args[0] === "sync-status", 1)).toEqual(["sync-status one"]);
  });

  test("a stop while the first vault applies its sync config starts nothing more", async () => {
    expect(await stopWhile((c) => c.args[0] === "sync-config", 2)).toEqual([
      "sync-status one",
      "sync-config one",
    ]);
  });

  test("a stop while the second vault checks its setup leaves it unstarted", async () => {
    const out = await stopWhile(
      (c) => c.args[0] === "sync-status" && String(c.args[2]).endsWith("/two"),
      4,
    );
    expect(out.filter((c) => c.endsWith(" two"))).toEqual(["sync-status two"]);
  });
});

describe("Supervisor public surface", () => {
  test("list and get reflect every configured vault", async () => {
    const cfg = buildConfig({
      vaults: [
        { name: "a", slug: "a" },
        { name: "b", slug: "b" },
      ],
    });
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 0 } });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    expect(
      sup
        .list()
        .map((v) => v.slug)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(sup.get("a")?.slug).toBe("a");
    expect(sup.get("missing")).toBeNull();
    await sup.stop();
  });

  test("stop is idempotent", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 0 } });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    const a = sup.stop();
    const b = sup.stop();
    expect(a).toBe(b);
    await a;
  });

  test("stop sends SIGTERM and waits within stopGraceMs; SIGKILLs survivors", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveExit!: (n: number) => void;
    const exitWhen = new Promise<number>((r) => {
      resolveExit = r;
    });
    const signals: { sig: NodeJS.Signals; at: number }[] = [];
    sp.enqueue({
      exitWhen,
      onKill: (sig) => {
        signals.push({ sig, at: performance.now() });
        if (sig === "SIGKILL") resolveExit(137);
      },
    });

    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      stopGraceMs: 50,
    });
    await waitForCalls(sp, 2);
    await sup.stop();
    expect(signals.map((s) => s.sig)).toEqual(["SIGTERM", "SIGKILL"]);
    expect((signals[1]?.at ?? 0) - (signals[0]?.at ?? 0)).toBeGreaterThanOrEqual(49);
  });

  test("a child that exits on SIGTERM within the grace period gets no SIGKILL", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveExit!: (n: number) => void;
    const exitWhen = new Promise<number>((r) => {
      resolveExit = r;
    });
    const signals: NodeJS.Signals[] = [];
    sp.enqueue({
      exitWhen,
      onKill: (sig) => {
        signals.push(sig);
        if (sig === "SIGTERM") resolveExit(0);
      },
    });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      stopGraceMs: 5_000,
    });
    await waitForCalls(sp, 2);
    const started = performance.now();
    await sup.stop();
    expect(signals).toEqual(["SIGTERM"]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("a child that ignores SIGTERM is force-killed without logging the password", async () => {
    const cfg = buildConfig({
      vaults: [{ name: "private", slug: "private", e2eePassword: "private" }],
    });
    const lines: string[] = [];
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveExit!: (n: number) => void;
    const exitWhen = new Promise<number>((r) => {
      resolveExit = r;
    });
    sp.enqueue({
      exitWhen,
      onKill: (sig) => {
        if (sig === "SIGKILL") resolveExit(137);
      },
    });
    const sup = await startSupervisor(cfg, {
      logger: createLogger({ level: "trace", write: (l) => lines.push(l) }),
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      stopGraceMs: 5,
    });
    await waitForCalls(sp, 2);
    await sup.stop();
    const forced = lines.find((l) => l.includes("forcing SIGKILL on stuck child"));
    expect(forced).toBeDefined();
    expect(forced).toContain('"vault":"[redacted]"');
    expect(lines.join("\n")).not.toContain("private");
  });

  test("a stop signal already raised when it starts runs no ob command", async () => {
    const sp = createFakeSpawner();
    const raised = new AbortController();
    raised.abort();
    const made: string[] = [];
    const sup = await startSupervisor(buildConfig(), {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async (path) => {
        made.push(path);
      },
      signal: raised.signal,
    });
    await nextMacrotask();
    expect(made).toEqual([]);
    expect(sp.calls).toHaveLength(0);
    await sup.stop();
  });

  test("stop returns immediately on a never-started vault (markFailed path)", async () => {
    const cfg = buildConfig();
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: createFakeSpawner(),
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async () => {
        throw new Error("nope");
      },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    await sup.stop();
    expect(sup.get("v")?.state).toBe("failed");
  });
});

describe("startSupervisor — defaults", () => {
  test("uses default sleep (real setTimeout) when none injected; backoff in setup loop is observable", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      skipAuthBootstrap: true,
      setupBackoff: { initialMs: 1, factor: 1, capMs: 1, maxAttempts: 3 },
    });
    await waitForCalls(sp, 4);
    expect(sp.calls.map((c) => c.args[0])).toEqual([
      "sync-status",
      "sync-setup",
      "sync-setup",
      "sync",
    ]);
    resolveSync(0);
    await sup.stop();
  });

  test("uses default mkdir when none injected (real fs)", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    await waitForCalls(sp, 2);
    const vaultPath = join(cfg.dataDir, "vaults", "v");
    expect(statSync(vaultPath).isDirectory()).toBe(true);
    expect(statSync(vaultPath).mode & 0o777).toBe(0o700);
    resolveSync(0);
    await sup.stop();
  });

  test("plumbs e2eePassword through to setup args", async () => {
    const cfg = buildConfig({ vaults: [{ name: "v", slug: "v", e2eePassword: "pw" }] });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    await waitForCalls(sp, 3);
    expect(sp.calls[1]?.args).toContain("--password");
    expect(sp.calls[1]?.args).toContain("pw");
    resolveSync(0);
    await sup.stop();
  });

  test("uses real spawner default and Date.now / process.env HOME defaults", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 0 } });
    let writes = 0;
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      authFs: {
        mkdir: async () => undefined,
        readFile: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        writeFile: async () => {
          writes++;
        },
        chmod: async () => undefined,
        stat: async () => ({ mode: 0o100600 }),
      },
    });
    expect(writes).toBe(1);
    await sup.stop();
  });
});

describe("startSupervisor — sync-config wiring", () => {
  test("all OB_SYNC_* unset → sync-config is not invoked (default no-op)", async () => {
    const cfg = buildConfig();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    await waitForCalls(sp, 3);
    expect(sp.calls.map((c) => c.args[0])).toEqual(["sync-status", "sync-setup", "sync"]);
    resolveSync(0);
    await sup.stop();
  });

  test("with OB_SYNC_FILE_TYPES set, spawn order is setup → sync-config → sync", async () => {
    const cfg = buildConfig({
      syncConfigEnv: { fileTypes: "image,audio,pdf,video,unsupported" },
    });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    const syncExit = new Promise<number>((r) => {
      resolveSync = r;
    });
    sp.enqueue({ exitWhen: syncExit });
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
    });
    await waitForCalls(sp, 4);
    expect(sp.calls.map((c) => c.args[0])).toEqual([
      "sync-status",
      "sync-setup",
      "sync-config",
      "sync",
    ]);
    const vaultPath = join(cfg.dataDir, "vaults", "v");
    expect(sp.calls[2]?.args).toEqual([
      "sync-config",
      "--path",
      vaultPath,
      "--file-types",
      "image,audio,pdf,video,unsupported",
    ]);
    resolveSync(0);
    await sup.stop();
  });

  test("sync-config permanent failure marks vault failed and prevents `sync` spawn", async () => {
    const cfg = buildConfig({
      syncConfigEnv: { mode: "bidirectional" },
    });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    for (let i = 0; i < 5; i++) sp.enqueue({ exitCode: 1 });

    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      setupBackoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 5 },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed on sync-config");
    expect(sp.calls).toHaveLength(6);
    expect(sp.calls.map((c) => c.args[0])).toEqual([
      "sync-status",
      "sync-config",
      "sync-config",
      "sync-config",
      "sync-config",
      "sync-config",
    ]);
    expect(sup.get("v")?.lastError).toContain("sync-config");
    expect(SyncConfigPermanentError.name).toBe("SyncConfigPermanentError");
    await sup.stop();
  });

  test("non-Error throw from a sync-config sub-step stringifies into lastError", async () => {
    const cfg = buildConfig({ syncConfigEnv: { mode: "bidirectional" } });
    const empty = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(c): void {
          c.close();
        },
      });
    let calls = 0;
    const sp = {
      run: (_cmd: string, args: readonly string[]) => {
        calls++;
        if (args[0] === "sync-status") {
          return {
            pid: 1,
            stdout: empty(),
            stderr: empty(),
            exited: Promise.resolve(0),
            kill: (): void => undefined,
          };
        }
        throw "raw sync-config failure";
      },
    };
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      setupBackoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 2 },
    });
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed on sync-config throw");
    const lastError = sup.get("v")?.lastError;
    expect(lastError).toContain("permanently");
    expect(lastError).toContain("raw sync-config failure");
    expect(calls).toBeGreaterThanOrEqual(2);
    await sup.stop();
  });
});

describe("startSupervisor — sync-log watchdog wiring", () => {
  const WATCHDOG_ON: SyncWatchdogConfig = {
    stallTimeoutMs: 300_000,
    pollIntervalMs: 30_000,
    logTail: true,
  };

  async function startWithWatchdog(
    over: Parameters<typeof startSupervisor>[1],
    cfgOver: Partial<Config> = {},
  ): Promise<{ sup: Awaited<ReturnType<typeof startSupervisor>>; release: () => void }> {
    const cfg = buildConfig({ syncWatchdog: WATCHDOG_ON, ...cfgOver });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        resolveSync = r;
      }),
    });
    const sup = await startSupervisor(cfg, { spawner: sp, ...over });
    return { sup, release: () => resolveSync(0) };
  }

  test("derives the sync directory from XDG_CONFIG_HOME even when auth bootstrap is skipped", async () => {
    const xdg = makeTmp("xdg");
    const driver = createPollDriver();
    const seen: string[] = [];
    const fs = createFakeWatchdogFs();
    Object.assign(fs, {
      readDir: async (p: string): Promise<readonly string[]> => {
        seen.push(p);
        return [];
      },
    });

    const { sup, release } = await startWithWatchdog({
      logger: silentLog,
      sleep: driver.sleep,
      xdgConfigHome: xdg,
      homeDir: makeTmp("home"),
      skipAuthBootstrap: true,
      watchdogFs: fs,
    });
    await waitFor(() => seen.length > 0, "watchdog readDir");
    expect(seen[0]).toBe(join(xdg, "obsidian-headless", "sync"));
    release();
    await sup.stop();
  });

  test("falls back to <HOME>/.config when XDG_CONFIG_HOME is unset", async () => {
    const home = makeTmp("home");
    const driver = createPollDriver();
    const seen: string[] = [];
    const fs = createFakeWatchdogFs();
    Object.assign(fs, {
      readDir: async (p: string): Promise<readonly string[]> => {
        seen.push(p);
        return [];
      },
    });

    const { sup, release } = await startWithWatchdog({
      logger: silentLog,
      sleep: driver.sleep,
      homeDir: home,
      skipAuthBootstrap: true,
      watchdogFs: fs,
    });
    await waitFor(() => seen.length > 0, "watchdog readDir");
    expect(seen[0]).toBe(join(home, ".config", "obsidian-headless", "sync"));
    release();
    await sup.stop();
  });

  test("the credential bootstrap is handed the same resolved base as the watchdog", async () => {
    const driver = createPollDriver();
    const seen: string[] = [];
    const fs = createFakeWatchdogFs();
    Object.assign(fs, {
      readDir: async (p: string): Promise<readonly string[]> => {
        seen.push(p);
        return [];
      },
    });
    const written: string[] = [];

    const { sup, release } = await startWithWatchdog({
      logger: silentLog,
      sleep: driver.sleep,
      homeDir: "",
      watchdogFs: fs,
      authFs: {
        mkdir: async () => undefined,
        readFile: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        writeFile: async (path: string) => {
          written.push(path);
        },
        chmod: async () => undefined,
        stat: async () => ({ mode: 0o100600 }),
      },
    });
    expect(written).toEqual(["/home/ob/.config/obsidian-headless/auth_token"]);
    await waitFor(() => seen.length > 0, "watchdog readDir");
    expect(seen[0]).toBe("/home/ob/.config/obsidian-headless/sync");
    release();
    await sup.stop();
  });

  test("falls back to the container default when neither XDG_CONFIG_HOME nor HOME resolves", async () => {
    const driver = createPollDriver();
    const seen: string[] = [];
    const fs = createFakeWatchdogFs();
    Object.assign(fs, {
      readDir: async (p: string): Promise<readonly string[]> => {
        seen.push(p);
        return [];
      },
    });

    const { sup, release } = await startWithWatchdog({
      logger: silentLog,
      sleep: driver.sleep,
      homeDir: "",
      skipAuthBootstrap: true,
      watchdogFs: fs,
    });
    await waitFor(() => seen.length > 0, "watchdog readDir");
    expect(seen[0]).toBe("/home/ob/.config/obsidian-headless/sync");
    release();
    await sup.stop();
  });

  test("resolves and tails a real sync log through the default filesystem surface", async () => {
    const xdg = makeTmp("xdg");
    const driver = createPollDriver();
    const cfgDataDir = makeTmp("data");
    const vaultPath = join(cfgDataDir, "vaults", "v");
    const syncEntry = join(xdg, "obsidian-headless", "sync", "abc");
    mkdirSync(syncEntry, { recursive: true });
    writeFileSync(join(syncEntry, "config.json"), JSON.stringify({ vaultPath }));
    writeFileSync(join(syncEntry, "sync.log"), "backlog\n");

    const tailed: string[] = [];
    const logger = createLogger({
      level: "trace",
      write: (raw) => {
        const obj = JSON.parse(raw) as { msg: string; stream?: string; line?: string };
        if (obj.msg === "ob output" && obj.stream === "sync.log") tailed.push(String(obj.line));
      },
    });

    const { sup, release } = await startWithWatchdog(
      {
        logger,
        sleep: driver.sleep,
        xdgConfigHome: xdg,
        homeDir: makeTmp("home"),
        skipAuthBootstrap: true,
      },
      { dataDir: cfgDataDir },
    );

    await waitFor(() => sup.get("v")?.watchdog.state === "armed", "watchdog resolved");
    const resolved = sup.get("v");
    expect(resolved?.watchdog.logPath).toBe(join(syncEntry, "sync.log"));
    expect(resolved?.watchdog.thresholdMs).toBe(300_000);
    expect(resolved?.lastSyncActivityAt).not.toBeNull();

    writeFileSync(join(syncEntry, "sync.log"), "backlog\nFully synced\n");
    await driver.nextPoll();
    expect(tailed).toEqual(["Fully synced"]);

    release();
    await sup.stop();
  });

  test("a fully-disabled watchdog reports disabled on every vault and never polls", async () => {
    const xdg = makeTmp("xdg");
    const fs = createFakeWatchdogFs();
    const seen: string[] = [];
    Object.assign(fs, {
      readDir: async (p: string): Promise<readonly string[]> => {
        seen.push(p);
        return [];
      },
    });

    const { sup, release } = await startWithWatchdog(
      {
        logger: silentLog,
        sleep: noSleep,
        xdgConfigHome: xdg,
        homeDir: makeTmp("home"),
        skipAuthBootstrap: true,
        watchdogFs: fs,
      },
      { syncWatchdog: TEST_WATCHDOG_OFF },
    );
    await waitFor(() => sup.get("v")?.state === "running", "child running");
    const snap = sup.get("v");
    expect(snap?.watchdog.state).toBe("disabled");
    expect(snap?.watchdog.logPath).toBeNull();
    expect(snap?.lastSyncActivityAt).toBeNull();
    expect(seen).toEqual([]);
    release();
    await sup.stop();
  });

  test("the per-poll tail cap can be overridden through supervisor deps", async () => {
    const xdg = makeTmp("xdg");
    const driver = createPollDriver();
    const cfgDataDir = makeTmp("data");
    const vaultPath = join(cfgDataDir, "vaults", "v");
    const syncEntry = join(xdg, "obsidian-headless", "sync", "abc");
    mkdirSync(syncEntry, { recursive: true });
    writeFileSync(join(syncEntry, "config.json"), JSON.stringify({ vaultPath }));
    writeFileSync(join(syncEntry, "sync.log"), "");

    const warns: string[] = [];
    const tailed: string[] = [];
    const logger = createLogger({
      level: "trace",
      write: (raw) => {
        const obj = JSON.parse(raw) as {
          level: string;
          msg: string;
          stream?: string;
          line?: string;
        };
        if (obj.msg === "ob output" && obj.stream === "sync.log") tailed.push(String(obj.line));
        if (obj.level === "warn") warns.push(obj.msg);
      },
    });

    const { sup, release } = await startWithWatchdog(
      {
        logger,
        sleep: driver.sleep,
        xdgConfigHome: xdg,
        homeDir: makeTmp("home"),
        skipAuthBootstrap: true,
        watchdogMaxTailBytes: 16,
      },
      { dataDir: cfgDataDir },
    );
    await waitFor(() => sup.get("v")?.watchdog.state === "armed", "watchdog resolved");
    writeFileSync(join(syncEntry, "sync.log"), `${"a".repeat(64)}\nkept\n`);
    await driver.nextPoll();
    expect(tailed).toEqual(["kept"]);
    expect(warns).toContain("sync log append exceeded the per-poll cap; skipped ahead");
    release();
    await sup.stop();
  });
});

describe("startSupervisor — opt-in restart ceilings from Config.syncHealth", () => {
  test("OB_SYNC_MAX_CRASHES reaches the child: 2 crashes fail the vault", async () => {
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 1 } });
    sp.enqueue({ exitCode: 0 });
    const sup = await startSupervisor(
      buildConfig({ syncHealth: { ...TEST_SYNC_HEALTH, maxCrashes: 2 } }),
      {
        logger: silentLog,
        spawner: sp,
        sleep: noSleep,
        xdgConfigHome: makeTmp("xdg"),
        homeDir: makeTmp("home"),
        skipAuthBootstrap: true,
      },
    );
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    const snap = sup.get("v");
    expect(snap?.lastError).toContain("crash-loop: 2 crashes");
    expect(snap?.consecutiveFailures).toBe(2);
    expect(sp.calls.filter((c) => c.args[0] === "sync")).toHaveLength(2);
    await sup.stop();
  });

  test("OB_SYNC_MAX_STALL_KILLS reaches the child: 1 stall kill fails the vault", async () => {
    const xdg = makeTmp("xdg");
    const driver = createPollDriver();
    const cfgDataDir = makeTmp("data");
    const syncEntry = join(xdg, "obsidian-headless", "sync", "abc");
    mkdirSync(syncEntry, { recursive: true });
    writeFileSync(
      join(syncEntry, "config.json"),
      JSON.stringify({ vaultPath: join(cfgDataDir, "vaults", "v") }),
    );
    writeFileSync(join(syncEntry, "sync.log"), "");

    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    let resolveSync!: (n: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        resolveSync = r;
      }),
      onKill: () => resolveSync(0),
    });
    const sup = await startSupervisor(
      buildConfig({
        dataDir: cfgDataDir,
        syncWatchdog: { stallTimeoutMs: 300_000, pollIntervalMs: 30_000, logTail: false },
        syncHealth: { ...TEST_SYNC_HEALTH, maxStallKills: 1 },
      }),
      {
        logger: silentLog,
        spawner: sp,
        sleep: driver.sleep,
        now: driver.now,
        xdgConfigHome: xdg,
        homeDir: makeTmp("home"),
        skipAuthBootstrap: true,
      },
    );
    await waitFor(() => sup.get("v")?.watchdog.state === "armed", "watchdog armed");
    await driver.settle();
    driver.advance(300_000);
    driver.release();
    await waitFor(() => sup.get("v")?.state === "failed", "vault failed");
    expect(sup.get("v")?.lastError).toBe("sync stall-loop: 1 stall kills within 3600000ms");
    await sup.stop();
  });
});

describe("unhealthyVaults", () => {
  const failed = makeVaultStatus({
    slug: "f",
    state: "failed",
    pid: null,
    consecutiveFailures: 7,
    lastError: "crash-loop: 10 crashes within 300000ms",
  });

  test("threshold 0 takes sync out of liveness, even for a failed vault", () => {
    expect(unhealthyVaults([failed], 0)).toEqual([]);
  });

  test("an empty list is healthy", () => {
    expect(unhealthyVaults([], 3)).toEqual([]);
  });

  test("a failed vault is reported as `failed`, which wins over a high counter", () => {
    expect(unhealthyVaults([failed], 3)).toEqual([
      {
        slug: "f",
        reason: "failed",
        state: "failed",
        consecutiveFailures: 7,
        lastError: "crash-loop: 10 crashes within 300000ms",
      },
    ]);
  });

  test("the counter trips at the threshold, not one below it", () => {
    const below = makeVaultStatus({ slug: "a", state: "starting", consecutiveFailures: 2 });
    const at = makeVaultStatus({
      slug: "b",
      state: "running",
      consecutiveFailures: 3,
      lastError: "sync stalled",
    });
    expect(unhealthyVaults([below], 3)).toEqual([]);
    expect(unhealthyVaults([at], 3)).toEqual([
      {
        slug: "b",
        reason: "failed_attempts",
        state: "running",
        consecutiveFailures: 3,
        lastError: "sync stalled",
      },
    ]);
  });

  test("lists only the offenders, in configuration order", () => {
    const out = unhealthyVaults(
      [
        makeVaultStatus({ slug: "z", consecutiveFailures: 5 }),
        makeVaultStatus({ slug: "ok" }),
        failed,
      ],
      3,
    );
    expect(out.map((u) => [u.slug, u.reason])).toEqual([
      ["z", "failed_attempts"],
      ["f", "failed"],
    ]);
  });
});

describe("startSupervisor — list() is the configured vault set", () => {
  test("reports every configured vault, in configuration order, before any spawn", async () => {
    const cfg = buildConfig({
      vaults: [
        { name: "Gamma", slug: "gamma" },
        { name: "Alpha", slug: "alpha" },
        { name: "Beta", slug: "beta" },
      ],
    });
    const sp = createFakeSpawner();
    const sup = await startSupervisor(cfg, {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: async () => {
        throw new Error("EACCES: keep every vault out of the spawn path");
      },
    });
    expect(sup.list().map((v) => v.slug)).toEqual(["gamma", "alpha", "beta"]);
    await waitFor(() => sup.get("beta")?.state === "failed", "all vaults settled");
    expect(sup.list().map((v) => v.slug)).toEqual(["gamma", "alpha", "beta"]);
    await sup.stop();
  });
});

describe("isAllRunning helper", () => {
  test("empty list is NOT considered ready", () => {
    expect(isAllRunning([])).toBe(false);
  });
  test("all running -> true", () => {
    expect(isAllRunning([makeVaultStatus({ slug: "a" })])).toBe(true);
  });
  test("any non-running -> false", () => {
    expect(
      isAllRunning([
        makeVaultStatus({ slug: "a" }),
        makeVaultStatus({ slug: "b", state: "starting", pid: null }),
      ]),
    ).toBe(false);
  });
});

describe("startSupervisor — a stop while the auth bootstrap waits", () => {
  function pendingAuthFs(): {
    fs: NonNullable<Parameters<typeof startSupervisor>[1]["authFs"]>;
    reached: Promise<void>;
    finish: () => void;
    fail: (e: Error) => void;
  } {
    let reach!: () => void;
    const reached = new Promise<void>((r) => {
      reach = r;
    });
    let finish!: () => void;
    let fail!: (e: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    return {
      fs: {
        mkdir: async () => undefined,
        readFile: async () => {
          reach();
          await gate;
          return "abc";
        },
        writeFile: async () => undefined,
        chmod: async () => undefined,
        stat: async () => ({ mode: 0o100600 }),
      },
      reached,
      finish,
      fail,
    };
  }

  test("returns at once on the stop signal and starts no vault, even when the bootstrap finishes later", async () => {
    const auth = pendingAuthFs();
    const sp = createFakeSpawner();
    const stop = new AbortController();
    const starting = startSupervisor(buildConfig(), {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      xdgConfigHome: makeTmp("ob-xdg-"),
      homeDir: makeTmp("ob-home-"),
      authFs: auth.fs,
      signal: stop.signal,
    });
    await auth.reached;
    const began = performance.now();
    stop.abort();
    const sup = await starting;
    expect(performance.now() - began).toBeLessThan(1_000);
    auth.finish();
    await nextMacrotask();
    expect(sp.calls).toHaveLength(0);
    await sup.stop();
  });

  test("a bootstrap that fails after the stop raises nothing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const auth = pendingAuthFs();
      const stop = new AbortController();
      const starting = startSupervisor(buildConfig(), {
        logger: silentLog,
        spawner: createFakeSpawner(),
        sleep: noSleep,
        xdgConfigHome: makeTmp("ob-xdg-"),
        homeDir: makeTmp("ob-home-"),
        authFs: auth.fs,
        signal: stop.signal,
      });
      await auth.reached;
      const began = performance.now();
      stop.abort();
      const sup = await starting;
      expect(performance.now() - began).toBeLessThan(1_000);
      auth.fail(new Error("EACCES: token dir"));
      await nextMacrotask();
      expect(unhandled).toEqual([]);
      await sup.stop();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("startSupervisor — a stop signal that fired before start", () => {
  test("touches no token, makes no vault directory and spawns nothing", async () => {
    const touched: string[] = [];
    const made: string[] = [];
    const sp = createFakeSpawner();
    const sup = await startSupervisor(buildConfig(), {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      xdgConfigHome: makeTmp("ob-xdg-"),
      homeDir: makeTmp("ob-home-"),
      authFs: {
        mkdir: async (path) => {
          touched.push(`mkdir ${path}`);
          return undefined;
        },
        readFile: async (path) => {
          touched.push(`readFile ${path}`);
          return "abc";
        },
        writeFile: async (path) => {
          touched.push(`writeFile ${path}`);
        },
        chmod: async (path) => {
          touched.push(`chmod ${path}`);
        },
        stat: async (path) => {
          touched.push(`stat ${path}`);
          return { mode: 0o100600 };
        },
      },
      mkdir: async (path) => {
        made.push(path);
      },
      signal: AbortSignal.abort(),
    });
    await sup.stop();
    expect(touched).toEqual([]);
    expect(made).toEqual([]);
    expect(sp.calls).toHaveLength(0);
  });
});

describe("startSupervisor — a stop while a vault directory is being created", () => {
  test("stop does not wait on a mkdir that never finishes", async () => {
    let reach!: () => void;
    const reached = new Promise<void>((r) => {
      reach = r;
    });
    const sp = createFakeSpawner();
    const sup = await startSupervisor(buildConfig(), {
      logger: silentLog,
      spawner: sp,
      sleep: noSleep,
      skipAuthBootstrap: true,
      mkdir: () => {
        reach();
        return new Promise<void>(() => undefined);
      },
    });
    await reached;
    const began = performance.now();
    await sup.stop();
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(sp.calls).toHaveLength(0);
  });
});
