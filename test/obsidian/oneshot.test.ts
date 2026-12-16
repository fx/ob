import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import {
  NEVER_ABORTED,
  ONE_SHOT_KILL_GRACE_MS,
  ONE_SHOT_TIMEOUT_MS,
  STOPPED_EXIT,
  TIMED_OUT_EXIT,
  runOneShot,
} from "../../src/obsidian/oneshot.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";

function captureLog(): {
  logger: ReturnType<typeof createLogger>;
  records: Record<string, unknown>[];
} {
  const records: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: "trace",
    write: (line) => records.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { logger, records };
}

function stubborn(): {
  readonly exitWhen: Promise<number>;
  readonly signals: NodeJS.Signals[];
  readonly onKill: (signal: NodeJS.Signals) => void;
} {
  const signals: NodeJS.Signals[] = [];
  let release!: (code: number) => void;
  const exitWhen = new Promise<number>((r) => {
    release = r;
  });
  return {
    exitWhen,
    signals,
    onKill: (signal): void => {
      signals.push(signal);
      if (signal === "SIGKILL") release(137);
    },
  };
}

describe("runOneShot", () => {
  test("defaults: two minutes, five seconds of grace, and a signal that never fires", () => {
    expect(ONE_SHOT_TIMEOUT_MS).toBe(120_000);
    expect(ONE_SHOT_KILL_GRACE_MS).toBe(5_000);
    expect(NEVER_ABORTED.aborted).toBe(false);
    expect(STOPPED_EXIT).toBe(143);
  });

  test("returns the exit code and forwards output with the command", async () => {
    const { logger, records } = captureLog();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 3, stderr: ["why it failed"] });
    const code = await runOneShot(
      { vault: "v", args: ["sync-config", "--path", "/p"], secrets: [] },
      { spawner: sp, logger },
    );
    expect(code).toBe(3);
    expect(sp.calls[0]?.cmd).toBe("ob");
    expect(records.find((r) => r.msg === "ob output")).toMatchObject({
      vault: "v",
      command: "sync-config",
      line: "why it failed",
    });
  });

  test("a run past its limit gets SIGTERM, then SIGKILL after the grace, and counts as failed", async () => {
    const { logger, records } = captureLog();
    const sp = createFakeSpawner();
    const child = stubborn();
    sp.enqueue({ exitWhen: child.exitWhen, onKill: child.onKill });
    const code = await runOneShot(
      { vault: "v", args: ["sync-status", "--path", "/p"], secrets: [] },
      { spawner: sp, logger, timeoutMs: 5, killGraceMs: 5 },
    );
    expect(code).toBe(TIMED_OUT_EXIT);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(records.some((r) => r.msg === "sync-status ran out of time" && r.timeoutMs === 5)).toBe(
      true,
    );
    expect(records.some((r) => r.msg === "sync-status ignored SIGTERM; sending SIGKILL")).toBe(
      true,
    );
  });

  test("a run that exits 0 after the limit fired still counts as failed", async () => {
    const sp = createFakeSpawner();
    let release!: (code: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        release = r;
      }),
      onKill: () => release(0),
    });
    const code = await runOneShot(
      { vault: "v", args: ["sync-setup"], secrets: [] },
      { spawner: sp, logger: captureLog().logger, timeoutMs: 1 },
    );
    expect(code).toBe(TIMED_OUT_EXIT);
  });

  test("the stop signal ends a running command at once", async () => {
    const sp = createFakeSpawner();
    const child = stubborn();
    sp.enqueue({ exitWhen: child.exitWhen, onKill: child.onKill });
    const ctrl = new AbortController();
    const run = runOneShot(
      { vault: "v", args: [], secrets: [] },
      {
        spawner: sp,
        logger: captureLog().logger,
        signal: ctrl.signal,
        killGraceMs: 5,
      },
    );
    await Bun.sleep(1);
    ctrl.abort();
    expect(await run).toBe(STOPPED_EXIT);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("an already fired stop signal terminates the command it just started", async () => {
    const sp = createFakeSpawner();
    const signals: NodeJS.Signals[] = [];
    let release!: (code: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        release = r;
      }),
      onKill: (signal) => {
        signals.push(signal);
        release(143);
      },
    });
    const code = await runOneShot(
      { vault: "v", args: ["sync-status"], secrets: [] },
      { spawner: sp, logger: captureLog().logger, signal: AbortSignal.abort() },
    );
    expect(code).toBe(143);
    expect(signals).toEqual(["SIGTERM"]);
  });

  test("a rejecting exit still clears its timers and settles the output", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitWhen: Promise.reject(new Error("exited threw")) });
    await expect(
      runOneShot(
        { vault: "v", args: ["sync-status"], secrets: [] },
        { spawner: sp, logger: captureLog().logger },
      ),
    ).rejects.toThrow("exited threw");
  });

  test("secrets are redacted from forwarded output", async () => {
    const { logger, records } = captureLog();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1, stderr: ["bad password pw123"] });
    await runOneShot(
      { vault: "v", args: ["sync-setup"], secrets: ["pw123"] },
      { spawner: sp, logger },
    );
    expect(records.find((r) => r.msg === "ob output")?.line).toBe("bad password [redacted]");
  });
});

describe("runOneShot — a stop that coincides with exit 0", () => {
  test("a run that exits 0 on the stop signal is reported as stopped, not as success", async () => {
    const { logger } = captureLog();
    const sp = createFakeSpawner();
    let exit!: (code: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        exit = r;
      }),
      onKill: () => exit(0),
    });
    const ctrl = new AbortController();
    const run = runOneShot(
      { vault: "v", args: ["sync-setup"], secrets: [] },
      { spawner: sp, logger, signal: ctrl.signal, drainMs: 5 },
    );
    await Bun.sleep(1);
    ctrl.abort();
    expect(await run).toBe(STOPPED_EXIT);
  });

  test("an exit 0 in the same tick as the stop signal is reported as stopped", async () => {
    const { logger } = captureLog();
    const sp = createFakeSpawner();
    let exit!: (code: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        exit = r;
      }),
    });
    const ctrl = new AbortController();
    const run = runOneShot(
      { vault: "v", args: ["sync-status"], secrets: [] },
      { spawner: sp, logger, signal: ctrl.signal, drainMs: 5 },
    );
    await Bun.sleep(1);
    exit(0);
    ctrl.abort();
    expect(await run).toBe(STOPPED_EXIT);
  });
});

describe("runOneShot — a stop during the output drain", () => {
  test("a run that exited 0 but is stopped while its output drains is reported as stopped", async () => {
    const { logger } = captureLog();
    const open = new ReadableStream<Uint8Array>({ start(): void {} });
    const closed = new ReadableStream<Uint8Array>({
      start(c): void {
        c.close();
      },
    });
    const ctrl = new AbortController();
    const run = runOneShot(
      { vault: "v", args: ["sync-status"], secrets: [] },
      {
        spawner: {
          run: () => ({
            pid: 9,
            stdout: open,
            stderr: closed,
            exited: Promise.resolve(0),
            kill: (): void => undefined,
          }),
        },
        logger,
        signal: ctrl.signal,
        drainMs: 200,
      },
    );
    await Bun.sleep(30);
    ctrl.abort();
    expect(await run).toBe(STOPPED_EXIT);
  });
});
