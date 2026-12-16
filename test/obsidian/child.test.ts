import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import {
  DEFAULT_CHILD_BACKOFF,
  DEFAULT_CRASH_LOOP,
  SIGKILL_EXIT,
  SIGKILL_LOCK_DELAY_MS,
  VaultChild,
  attemptRecovered,
  childBackoffDelay,
} from "../../src/obsidian/child.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";
import { nextMacrotask, waitFor } from "../helpers/wait.ts";

const silentLog = createLogger({ level: "error", write: () => undefined });
const noSleep = async (_ms: number): Promise<void> => undefined;

const VAULT = { name: "v", slug: "v", path: "/tmp/v" };

describe("childBackoffDelay", () => {
  test("matches setup style: 1s,2s,4s,...,cap 60s", () => {
    expect(childBackoffDelay(DEFAULT_CHILD_BACKOFF, 0)).toBe(1_000);
    expect(childBackoffDelay(DEFAULT_CHILD_BACKOFF, 5)).toBe(32_000);
    expect(childBackoffDelay(DEFAULT_CHILD_BACKOFF, 100)).toBe(60_000);
  });
});

describe("VaultChild snapshot defaults", () => {
  test("starts in 'starting' with no pid and zero restarts", () => {
    const sp = createFakeSpawner();
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    const snap = child.snapshot();
    expect(snap.state).toBe("starting");
    expect(snap.pid).toBeNull();
    expect(snap.restarts).toBe(0);
    expect(snap.lastError).toBeNull();
    expect(snap.slug).toBe("v");
    expect(snap.name).toBe("v");
  });

  test("markFailed transitions to failed without spawning", () => {
    const sp = createFakeSpawner();
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    child.markFailed("nope");
    const snap = child.snapshot();
    expect(snap.state).toBe("failed");
    expect(snap.lastError).toBe("nope");
    expect(snap.pid).toBeNull();
    expect(sp.calls).toHaveLength(0);
  });
});

describe("VaultChild.start() — happy path", () => {
  test("spawns ob sync, transitions to 'running', pid set", async () => {
    const sp = createFakeSpawner();
    let resolveExit!: (n: number) => void;
    const exitWhen = new Promise<number>((r) => {
      resolveExit = r;
    });
    sp.enqueue({ exitWhen, stdout: ["hello"], stderr: ["warn"], pid: 4242 });
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    const loop = child.start();
    expect(child.start()).toBe(loop);
    await new Promise<void>((r) => queueMicrotask(r));
    await new Promise<void>((r) => queueMicrotask(r));
    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0]?.args).toEqual(["sync", "--continuous", "--path", "/tmp/v"]);
    expect(child.snapshot().state).toBe("running");
    child.requestStop("SIGTERM");
    resolveExit(0);
    await loop;
    expect(child.snapshot().state).not.toBe("running");
  });
});

describe("VaultChild.start() — crash-loop ceiling", () => {
  test("with OB_SYNC_MAX_CRASHES=10, 10 crashes within 5min fail the vault and stop spawning", async () => {
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 1 } });
    let nowMs = 0;
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => {
        const v = nowMs;
        nowMs += 100;
        return v;
      },
      sleep: noSleep,
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
    });
    await child.start();
    expect(sp.calls).toHaveLength(10);
    expect(child.snapshot().state).toBe("failed");
    expect(child.snapshot().lastError).toContain("crash-loop");
    expect(child.snapshot().consecutiveFailures).toBe(10);
  });

  test("crash counter resets when child stays up past healthyResetMs", async () => {
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 1 } });
    let nowMs = 0;
    let iterations = 0;
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => {
        const v = nowMs;
        nowMs += 10 * 60_000;
        return v;
      },
      sleep: async () => {
        iterations += 1;
        if (iterations >= 30) child.requestStop();
      },
      crashLoop: { windowMs: 60_000, maxCrashes: 10, healthyResetMs: 1_000 },
    });
    await child.start();
    expect(child.snapshot().state).not.toBe("failed");
    expect(iterations).toBeGreaterThanOrEqual(10);
    expect(child.snapshot().consecutiveFailures).toBe(1);
  });
});

describe("attemptRecovered", () => {
  test("true from exactly healthyResetMs after spawn, false one ms short", () => {
    expect(attemptRecovered(1_000, 1_000 + 300_000, 300_000)).toBe(true);
    expect(attemptRecovered(1_000, 1_000 + 299_999, 300_000)).toBe(false);
  });
});

describe("VaultChild.start() — no ceiling by default", () => {
  test("a crash loop retries indefinitely with the backoff capped at 60s", async () => {
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 1 } });
    const delays: number[] = [];
    let seenBeforeStop = -1;
    const child: VaultChild = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: async (ms) => {
        delays.push(ms);
        if (delays.length === 50) {
          seenBeforeStop = child.snapshot().consecutiveFailures;
          child.requestStop();
        }
      },
    });
    await child.start();
    expect(sp.calls).toHaveLength(50);
    expect(child.snapshot().state).not.toBe("failed");
    expect(seenBeforeStop).toBe(50);
    expect(delays.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
    expect(Math.max(...delays)).toBe(60_000);
    expect(delays.at(-1)).toBe(60_000);
  });
});

describe("VaultChild — consecutiveFailures (watchdog off)", () => {
  test("counts every ended attempt and resets after an attempt that stayed up", async () => {
    const healthyResetMs = 300_000;
    let releaseLong!: (code: number) => void;
    const longExit = new Promise<number>((r) => {
      releaseLong = r;
    });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitWhen: longExit });
    let clock = 0;
    const counts: number[] = [];
    const parked: { release: (() => void) | null } = { release: null };
    const child: VaultChild = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => clock,
      sleep: async () => {
        counts.push(child.snapshot().consecutiveFailures);
        if (counts.length === 3) {
          await new Promise<void>((r) => {
            parked.release = r;
          });
        }
      },
      crashLoop: { windowMs: 60_000, maxCrashes: 100, healthyResetMs },
    });
    const loop = child.start();

    for (let i = 0; i < 200 && sp.calls.length < 3; i++) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    expect(counts).toEqual([1, 2]);
    expect(child.snapshot().state).toBe("running");
    expect(child.snapshot().consecutiveFailures).toBe(2);
    clock += healthyResetMs - 1;
    expect(child.snapshot().consecutiveFailures).toBe(2);
    clock += 1;
    expect(child.snapshot().consecutiveFailures).toBe(0);

    releaseLong(1);
    for (let i = 0; i < 200 && parked.release === null; i++) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    expect(counts).toEqual([1, 2, 1]);

    child.requestStop();
    parked.release?.();
    await loop;
  });

  test("a spawn throw counts as a failed attempt", async () => {
    const counts: number[] = [];
    const throwing = {
      run: (): never => {
        throw new Error("spawn ENOENT");
      },
    };
    const child: VaultChild = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: throwing,
      logger: silentLog,
      now: () => 0,
      sleep: async () => {
        counts.push(child.snapshot().consecutiveFailures);
        if (counts.length === 2) child.requestStop();
      },
    });
    await child.start();
    expect(counts).toEqual([1, 2]);
    expect(child.snapshot().lastError).toBe("spawn/exited threw: spawn ENOENT");
  });
});

describe("VaultChild.start() — log forwarding", () => {
  test("stdout lines emit info-level, stderr lines emit warn-level", async () => {
    const lines: Array<{ level: string; line: unknown }> = [];
    const captureLog = createLogger({
      level: "trace",
      write: (s) => {
        const obj = JSON.parse(s) as { level: string; line?: unknown; msg: string };
        if (obj.msg === "ob output") lines.push({ level: obj.level, line: obj.line });
      },
    });
    const sp = createFakeSpawner();
    sp.enqueue({
      exitCode: 1,
      stdout: ["info-1", "info-2"],
      stderr: ["warn-1"],
    });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: captureLog,
      now: () => 0,
      sleep: noSleep,
      crashLoop: { windowMs: 60_000, maxCrashes: 3, healthyResetMs: 1_000_000 },
    });
    await child.start();
    expect(lines.some((l) => l.level === "info" && l.line === "info-1")).toBe(true);
    expect(lines.some((l) => l.level === "info" && l.line === "info-2")).toBe(true);
    expect(lines.some((l) => l.level === "warn" && l.line === "warn-1")).toBe(true);
  });

  test("partial trailing line is flushed on stream close", async () => {
    const captured: string[] = [];
    const captureLog = createLogger({
      level: "trace",
      write: (s) => {
        const obj = JSON.parse(s) as { msg: string; line?: string };
        if (obj.msg === "ob output" && typeof obj.line === "string") captured.push(obj.line);
      },
    });
    const partialStream = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode("partial-no-newline"));
        controller.close();
      },
    });
    const emptyStderr = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.close();
      },
    });
    const sp = createFakeSpawner();
    sp.enqueue({
      exitCode: 0,
    });
    const customSpawner = {
      calls: [] as { cmd: string; args: readonly string[] }[],
      run: () => ({
        pid: 1,
        stdout: partialStream,
        stderr: emptyStderr,
        exited: Promise.resolve(0),
        kill: (): void => undefined,
      }),
    };
    const child = new VaultChild(VAULT, {
      spawner: customSpawner,
      logger: captureLog,
      now: () => 0,
      sleep: noSleep,
      crashLoop: { windowMs: 60_000, maxCrashes: 1, healthyResetMs: 1_000_000 },
    });
    await child.start();
    expect(captured).toContain("partial-no-newline");
  });
});

describe("VaultChild.start() — spawn/exited exceptions", () => {
  test("synchronous spawner throw is treated as a crash, not bubbled", async () => {
    let throws = 3;
    const customSpawner = {
      calls: [] as { cmd: string; args: readonly string[] }[],
      run: (cmd: string, args: readonly string[]) => {
        customSpawner.calls.push({ cmd, args });
        if (throws > 0) {
          throws--;
          throw new Error("spawn ENOENT");
        }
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
          exited: Promise.resolve(1),
          kill: (): void => undefined,
        };
      },
    };
    const child = new VaultChild(VAULT, {
      spawner: customSpawner,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
      crashLoop: { windowMs: 60_000, maxCrashes: 5, healthyResetMs: 1_000_000 },
    });
    await child.start();
    expect(child.snapshot().state).toBe("failed");
    expect(customSpawner.calls.length).toBeGreaterThanOrEqual(3);
  });

  test("rejected exited promise is treated as a crash", async () => {
    let attempts = 0;
    const customSpawner = {
      calls: [] as { cmd: string; args: readonly string[] }[],
      run: () => {
        attempts++;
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
          exited: attempts <= 2 ? Promise.reject(new Error("kernel said no")) : Promise.resolve(1),
          kill: (): void => undefined,
        };
      },
    };
    const child = new VaultChild(VAULT, {
      spawner: customSpawner,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
      crashLoop: { windowMs: 60_000, maxCrashes: 4, healthyResetMs: 1_000_000 },
    });
    await child.start();
    expect(child.snapshot().state).toBe("failed");
  });
});

describe("VaultChild.start() — state during backoff", () => {
  test("state is 'starting' (NOT 'running') after a child exit, before next spawn", async () => {
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((r) => {
      releaseSleep = r;
    });
    let sleepEntered = false;
    const sleep = (): Promise<void> => {
      sleepEntered = true;
      return sleepGate;
    };
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep,
      crashLoop: { windowMs: 60_000, maxCrashes: 100, healthyResetMs: 1_000_000 },
    });
    const loopP = child.start();
    for (let i = 0; i < 200 && !sleepEntered; i++) {
      await new Promise<void>((r) => queueMicrotask(r));
    }
    expect(child.snapshot().state).toBe("starting");
    expect(child.snapshot().pid).toBeNull();
    child.requestStop();
    releaseSleep();
    await loopP;
  });
});

describe("VaultChild.requestStop / forceKill", () => {
  test("requestStop kills the running child via spawner kill hook", async () => {
    const sp = createFakeSpawner();
    const seen: { signal: NodeJS.Signals | null } = { signal: null };
    let resolveExit!: (n: number) => void;
    const exitWhen = new Promise<number>((r) => {
      resolveExit = r;
    });
    sp.enqueue({
      exitWhen,
      onKill: (sig) => {
        seen.signal = sig;
        resolveExit(0);
      },
    });
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    const loop = child.start();
    await new Promise<void>((r) => queueMicrotask(r));
    await new Promise<void>((r) => queueMicrotask(r));
    child.requestStop("SIGTERM");
    await loop;
    expect(seen.signal).toBe("SIGTERM");
  });

  test("forceKill before start is a no-op", () => {
    const sp = createFakeSpawner();
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    expect(() => child.forceKill()).not.toThrow();
  });

  test("forceKill while running sends SIGKILL through spawner", async () => {
    const sp = createFakeSpawner();
    const sigs: NodeJS.Signals[] = [];
    let resolveExit!: (n: number) => void;
    const exitWhen = new Promise<number>((r) => {
      resolveExit = r;
    });
    sp.enqueue({
      exitWhen,
      onKill: (sig) => {
        sigs.push(sig);
        if (sig === "SIGKILL") resolveExit(137);
      },
    });
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    const loop = child.start();
    await new Promise<void>((r) => queueMicrotask(r));
    await new Promise<void>((r) => queueMicrotask(r));
    child.requestStop();
    child.forceKill();
    await loop;
    expect(sigs).toContain("SIGTERM");
  });

  test("awaitExit before start resolves immediately", async () => {
    const sp = createFakeSpawner();
    const child = new VaultChild(VAULT, {
      crashLoop: { ...DEFAULT_CRASH_LOOP, maxCrashes: 10 },
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
    });
    await expect(child.awaitExit()).resolves.toBeUndefined();
    expect(sp.calls).toHaveLength(0);
  });
});

describe("VaultChild.requestStop — wakes the backoff sleep", () => {
  test("stop during restart-backoff returns within < 1s of the request", async () => {
    const neverSleep = (): Promise<void> => new Promise<void>(() => undefined);
    const sp = createFakeSpawner({ defaultHandle: { exitCode: 1 } });
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: neverSleep,
      crashLoop: { windowMs: 60_000, maxCrashes: 1000, healthyResetMs: 1_000_000 },
    });
    const loopP = child.start();
    for (let i = 0; i < 200 && sp.calls.length < 1; i++) {
      await new Promise<void>((r) => queueMicrotask(r));
    }
    for (let i = 0; i < 50; i++) await new Promise<void>((r) => queueMicrotask(r));
    const t0 = Date.now();
    child.requestStop();
    await loopP;
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1_000);
    expect(sp.calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe("DEFAULT_CRASH_LOOP exports", () => {
  test("matches spec defaults: no ceiling, 5-minute window and recovery bar", () => {
    expect(DEFAULT_CRASH_LOOP.maxCrashes).toBe(0);
    expect(DEFAULT_CRASH_LOOP.windowMs).toBe(5 * 60_000);
    expect(DEFAULT_CRASH_LOOP.healthyResetMs).toBe(5 * 60_000);
  });
});

describe("VaultChild — process lifecycle", () => {
  test("a child ended by SIGKILL waits for the upstream lock before the next attempt", async () => {
    expect(SIGKILL_EXIT).toBe(137);
    expect(SIGKILL_LOCK_DELAY_MS).toBe(6_000);
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 137 });
    sp.enqueue({ exitCode: 1 });
    const sleeps: number[] = [];
    const child: VaultChild = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 2) child.requestStop();
      },
    });
    await child.start();
    expect(sleeps).toEqual([6_000, 2_000]);
    expect(child.snapshot().consecutiveFailures).toBe(2);
  });

  test("the lock delay never shortens a longer backoff and can be overridden", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 137 });
    const sleeps: number[] = [];
    const child: VaultChild = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        child.requestStop();
      },
      backoff: { initialMs: 9_000, factor: 2, capMs: 60_000 },
      killLockDelayMs: 7_000,
    });
    await child.start();
    expect(sleeps).toEqual([9_000]);
  });

  test("a child counts as exited when its process exits, not when its output drains", async () => {
    let clock = 0;
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      exit = r;
    });
    const openOutput = new ReadableStream<Uint8Array>({ start(): void {} });
    const closedOutput = new ReadableStream<Uint8Array>({
      start(c): void {
        c.close();
      },
    });
    const child: VaultChild = new VaultChild(VAULT, {
      spawner: {
        run: () => ({
          pid: 41,
          stdout: openOutput,
          stderr: closedOutput,
          exited,
          kill: (): void => undefined,
        }),
      },
      logger: silentLog,
      now: () => clock,
      sleep: async () => child.requestStop(),
      outputDrainMs: 200,
    });
    const loop = child.start();
    await waitFor(() => child.snapshot().state === "running");
    expect(child.snapshot()).toMatchObject({ state: "running", pid: 41 });
    clock = DEFAULT_CRASH_LOOP.healthyResetMs - 500;
    exit(1);
    await nextMacrotask();
    const snap = child.snapshot();
    const snapshotDuringDrain = { state: snap.state, pid: snap.pid };
    clock = DEFAULT_CRASH_LOOP.healthyResetMs + 500;
    await loop;
    expect(snapshotDuringDrain).toEqual({ state: "starting", pid: null });
    expect(child.snapshot().consecutiveFailures).toBe(1);
  });

  test("an exit just short of the recovery bar keeps the failure history across a drain", async () => {
    let clock = 0;
    const exits: ((code: number) => void)[] = [];
    const openOutput = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({ start(): void {} });
    let attempts = 0;
    const child: VaultChild = new VaultChild(VAULT, {
      spawner: {
        run: () => {
          attempts++;
          return {
            pid: 50 + attempts,
            stdout: openOutput(),
            stderr: openOutput(),
            exited: new Promise<number>((r) => {
              exits.push(r);
            }),
            kill: (): void => undefined,
          };
        },
      },
      logger: silentLog,
      now: () => clock,
      sleep: async () => {
        if (attempts === 2) child.requestStop();
      },
      outputDrainMs: 100,
    });
    const loop = child.start();
    await waitFor(() => exits.length === 1);
    clock = 1_000;
    exits[0]?.(1);
    await waitFor(() => exits.length === 2);
    clock = 1_000 + DEFAULT_CRASH_LOOP.healthyResetMs - 500;
    exits[1]?.(1);
    await nextMacrotask();
    clock += 1_000;
    await loop;
    expect(child.snapshot().consecutiveFailures).toBe(2);
  });

  test("a read error on the child's output is logged and the loop carries on", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = createLogger({
      level: "warn",
      write: (line) => records.push(JSON.parse(line) as Record<string, unknown>),
    });
    const spawner = {
      run: () => ({
        pid: 7,
        stdout: new ReadableStream<Uint8Array>({
          pull(c): void {
            c.error(new Error("EIO"));
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(c): void {
            c.close();
          },
        }),
        exited: Promise.resolve(1),
        kill: (): void => undefined,
      }),
    };
    const child: VaultChild = new VaultChild(VAULT, {
      spawner,
      logger,
      now: () => 0,
      sleep: async () => child.requestStop(),
    });
    await child.start();
    expect(records.find((r) => r.msg === "ob output read failed")).toMatchObject({
      vault: "v",
      stream: "stdout",
      error: "EIO",
    });
    expect(child.snapshot().restarts).toBe(1);
  });

  test("the stop signal stops the child", async () => {
    const sp = createFakeSpawner();
    const kills: NodeJS.Signals[] = [];
    let release!: (code: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        release = r;
      }),
      onKill: (signal) => {
        kills.push(signal);
        release(143);
      },
    });
    const ctrl = new AbortController();
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
      signal: ctrl.signal,
    });
    const loop = child.start();
    await waitFor(() => child.snapshot().state === "running");
    ctrl.abort();
    await loop;
    expect(kills).toEqual(["SIGTERM"]);
    expect(child.snapshot().restarts).toBe(0);
  });
});

describe("VaultChild — the vault password never reaches the log", () => {
  test("output lines and a spawn failure are redacted, each line of a password that spans lines too", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "trace", write: (l) => lines.push(l) });
    let calls = 0;
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1, stdout: ["key alpha"], stderr: ["beta!"] });
    const spawner = {
      run: (cmd: string, args: readonly string[]) => {
        calls++;
        if (calls === 1) return sp.run(cmd, args);
        throw new Error("spawn failed for alpha\nbeta");
      },
    };
    const child: VaultChild = new VaultChild(
      { ...VAULT, e2eePassword: "alpha\nbeta" },
      {
        spawner,
        logger,
        now: () => 0,
        sleep: async () => {
          if (calls === 2) child.requestStop();
        },
      },
    );
    await child.start();
    const text = lines.join("\n");
    expect(text).toContain("key [redacted]");
    expect(text).toContain("[redacted]!");
    expect(child.snapshot().lastError).toBe("spawn/exited threw: spawn failed for [redacted]");
    expect(text).not.toContain("alpha");
    expect(text).not.toContain("beta");
  });
});

describe("VaultChild — a stop signal raised before it was built", () => {
  test("never spawns ob sync and reports itself stopped", async () => {
    const sp = createFakeSpawner();
    const child = new VaultChild(VAULT, {
      spawner: sp,
      logger: silentLog,
      now: () => 0,
      sleep: noSleep,
      signal: AbortSignal.abort(),
    });
    await child.start();
    await child.awaitExit();
    expect(sp.calls).toHaveLength(0);
    expect(child.snapshot().pid).toBeNull();
  });
});
