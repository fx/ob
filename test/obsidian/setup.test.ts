import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import {
  backoffDelay,
  DEFAULT_BACKOFF,
  ensureVaultSetup,
  SetupPermanentError,
  SetupTransientError,
} from "../../src/obsidian/setup.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";
import { nextMacrotask } from "../helpers/wait.ts";

const silentLog = createLogger({ level: "error", write: () => undefined });

const FAKE_VAULT = { name: "v", slug: "v", path: "/tmp/v" };
const noSleep = async (_ms: number): Promise<void> => undefined;

describe("backoffDelay", () => {
  test("zero index returns initial", () => {
    expect(backoffDelay(DEFAULT_BACKOFF, 0)).toBe(1_000);
  });
  test("doubles each step", () => {
    expect(backoffDelay(DEFAULT_BACKOFF, 1)).toBe(2_000);
    expect(backoffDelay(DEFAULT_BACKOFF, 2)).toBe(4_000);
  });
  test("caps at capMs", () => {
    expect(backoffDelay(DEFAULT_BACKOFF, 20)).toBe(60_000);
  });
});

describe("SetupTransientError", () => {
  test("carries attempt and exit code", () => {
    const err = new SetupTransientError(2, 1, "v");
    expect(err.attempt).toBe(2);
    expect(err.exitCode).toBe(1);
    expect(err.name).toBe("SetupTransientError");
    expect(err.message).toContain("v");
  });
});

describe("ensureVaultSetup", () => {
  test("skips setup when already configured", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    await ensureVaultSetup(FAKE_VAULT, { spawner: sp, logger: silentLog, sleep: noSleep });
    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0]?.args[0]).toBe("sync-status");
  });

  test("runs sync-setup when not configured (success on first try)", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    await ensureVaultSetup(FAKE_VAULT, { spawner: sp, logger: silentLog, sleep: noSleep });
    expect(sp.calls).toHaveLength(2);
    expect(sp.calls[1]?.args).toEqual(["sync-setup", "--vault", "v", "--path", "/tmp/v"]);
  });

  test("includes --password when e2eePassword is set", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    await ensureVaultSetup(
      { ...FAKE_VAULT, e2eePassword: "secret" },
      { spawner: sp, logger: silentLog, sleep: noSleep },
    );
    expect(sp.calls[1]?.args).toEqual([
      "sync-setup",
      "--vault",
      "v",
      "--path",
      "/tmp/v",
      "--password",
      "secret",
    ]);
  });

  test("retries with backoff and succeeds on attempt 4", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    const sleeps: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sleeps.push(ms);
    };
    await ensureVaultSetup(FAKE_VAULT, { spawner: sp, logger: silentLog, sleep });
    expect(sp.calls).toHaveLength(5);
    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
  });

  test("throws SetupPermanentError after 5 attempts", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    for (let i = 0; i < 5; i++) sp.enqueue({ exitCode: 1 });
    let err: unknown;
    try {
      await ensureVaultSetup(FAKE_VAULT, {
        spawner: sp,
        logger: silentLog,
        sleep: noSleep,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SetupPermanentError);
    expect((err as SetupPermanentError).attempts).toBe(5);
    expect(sp.calls).toHaveLength(6);
  });

  test("respects custom obBin", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    await ensureVaultSetup(FAKE_VAULT, {
      spawner: sp,
      logger: silentLog,
      sleep: noSleep,
      obBin: "/custom/ob",
    });
    expect(sp.calls[0]?.cmd).toBe("/custom/ob");
  });

  test("respects custom backoff (maxAttempts=2)", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    let err: unknown;
    try {
      await ensureVaultSetup(FAKE_VAULT, {
        spawner: sp,
        logger: silentLog,
        sleep: noSleep,
        backoff: { initialMs: 5, factor: 2, capMs: 100, maxAttempts: 2 },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SetupPermanentError);
    expect(sp.calls).toHaveLength(3);
  });
});

describe("ensureVaultSetup — the vault password never reaches the log", () => {
  const PASSWORD = "alpha\nbeta";

  function capture(): { logger: ReturnType<typeof createLogger>; text: () => string } {
    const lines: string[] = [];
    return {
      logger: createLogger({ level: "trace", write: (l) => lines.push(l) }),
      text: () => lines.join("\n"),
    };
  }

  test("sync-status output on stdout and stderr is redacted", async () => {
    const log = capture();
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0, stdout: ["status alpha"], stderr: ["beta seen"] });
    await ensureVaultSetup(
      { ...FAKE_VAULT, e2eePassword: PASSWORD },
      { spawner: sp, logger: log.logger, sleep: noSleep },
    );
    expect(log.text()).toContain("status [redacted]");
    expect(log.text()).toContain("[redacted] seen");
    expect(log.text()).not.toMatch(/alpha|beta/);
  });

  test("an error thrown by sync-status is redacted", async () => {
    const log = capture();
    let calls = 0;
    const spawner = {
      run: () => {
        calls++;
        throw new Error(`cannot run with alpha\nbeta (${calls})`);
      },
    };
    let err: unknown;
    try {
      await ensureVaultSetup(
        { ...FAKE_VAULT, e2eePassword: PASSWORD },
        {
          spawner,
          logger: log.logger,
          sleep: noSleep,
          backoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 1 },
        },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SetupPermanentError);
    expect((err as Error).message).not.toMatch(/alpha|beta/);
    expect(log.text()).toContain("sync-status threw");
    expect(log.text()).not.toMatch(/alpha|beta/);
  });
});

describe("ensureVaultSetup — a stop while sync-status drains its output", () => {
  test("a sync-status that exited 0 is not taken as configured once the stop fires", async () => {
    const lines: string[] = [];
    const ctrl = new AbortController();
    const open = new ReadableStream<Uint8Array>({ start(): void {} });
    const closed = new ReadableStream<Uint8Array>({
      start(c): void {
        c.close();
      },
    });
    const setup = ensureVaultSetup(FAKE_VAULT, {
      spawner: {
        run: () => ({
          pid: 5,
          stdout: open,
          stderr: closed,
          exited: Promise.resolve(0),
          kill: (): void => undefined,
        }),
      },
      logger: createLogger({ level: "trace", write: (l) => lines.push(l) }),
      sleep: noSleep,
      signal: ctrl.signal,
      drainMs: 200,
    });
    await nextMacrotask();
    ctrl.abort();
    await setup;
    const msgs = lines.map((l) => (JSON.parse(l) as { msg: string }).msg);
    expect(msgs).not.toContain("vault already configured");
    expect(msgs).toContain("sync-setup cancelled by stop signal");
  });
});

describe("ensureVaultSetup — a stop signal that fired before setup began", () => {
  test("runs neither sync-status nor sync-setup and logs nothing", async () => {
    const lines: string[] = [];
    const sp = createFakeSpawner();
    await ensureVaultSetup(FAKE_VAULT, {
      spawner: sp,
      logger: createLogger({ level: "trace", write: (l) => lines.push(l) }),
      sleep: noSleep,
      signal: AbortSignal.abort(),
    });
    expect(sp.calls).toHaveLength(0);
    expect(lines).toEqual([]);
  });
});
