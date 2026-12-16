import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import {
  type Backoff,
  DEFAULT_BACKOFF,
  backoffDelay,
  runWithBackoff,
  sleepUnlessAborted,
} from "../../src/obsidian/backoff.ts";

const silentLog = createLogger({ level: "error", write: () => undefined });
const noSleep = async (_ms: number): Promise<void> => undefined;
const fastBackoff: Backoff = { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 5 };
const live = (): AbortSignal => new AbortController().signal;
const abortedSignal = (): AbortSignal => AbortSignal.abort();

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

describe("sleepUnlessAborted", () => {
  test("sleeps the whole delay while nothing aborts", async () => {
    const sleeps: number[] = [];
    await sleepUnlessAborted(
      async (ms) => {
        sleeps.push(ms);
      },
      10_000,
      live(),
    );
    expect(sleeps).toEqual([10_000]);
  });

  test("an aborted signal skips the sleep", async () => {
    let slept = false;
    await sleepUnlessAborted(
      async () => {
        slept = true;
      },
      10_000,
      abortedSignal(),
    );
    expect(slept).toBe(false);
  });

  test("an abort during the sleep ends it at once and removes its listener", async () => {
    const ctrl = new AbortController();
    const signal = ctrl.signal;
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((
      type: string,
      listener: () => void,
      opts?: AddEventListenerOptions,
    ) => {
      added.push(listener);
      add(type, listener, opts);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, listener: () => void) => {
      removed.push(listener);
      remove(type, listener);
    }) as typeof signal.removeEventListener;
    const forever = new Promise<void>(() => undefined);
    const done = sleepUnlessAborted(() => forever, 60_000, signal);
    ctrl.abort();
    await done;
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  });
});

describe("runWithBackoff", () => {
  test("returns ok:true on first-attempt success", async () => {
    let calls = 0;
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        return 0;
      },
      backoff: fastBackoff,
      sleep: noSleep,
      logger: silentLog,
      signal: live(),
      secrets: [],
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  test("retries transient non-zero exits and reports each delay", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithBackoff({
      opName: "sync-config",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        return calls < 3 ? 1 : 0;
      },
      backoff: { initialMs: 1_000, factor: 2, capMs: 60_000, maxAttempts: 5 },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      logger: silentLog,
      signal: live(),
      secrets: [],
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  test("returns ok:false with lastExit after every attempt failed", async () => {
    let calls = 0;
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        return 7;
      },
      backoff: fastBackoff,
      sleep: noSleep,
      logger: silentLog,
      signal: live(),
      secrets: [],
    });
    expect(result).toEqual({ ok: false, lastExit: 7 });
    expect(calls).toBe(5);
  });

  test("treats throws as transient (-1 exit) and continues retrying", async () => {
    let calls = 0;
    const result = await runWithBackoff({
      opName: "sync-config",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        if (calls === 1) throw new Error("ENOENT: ob not on PATH");
        if (calls === 2) throw "raw non-Error throw";
        return 0;
      },
      backoff: fastBackoff,
      sleep: noSleep,
      logger: silentLog,
      signal: live(),
      secrets: [],
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  test("after all attempts throw, reports lastExit -1 and preserves lastError", async () => {
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        throw new Error("nope");
      },
      backoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 2 },
      sleep: noSleep,
      logger: silentLog,
      signal: live(),
      secrets: [],
    });
    expect(result).toEqual({ ok: false, lastExit: -1, lastError: "nope" });
  });

  test("an aborted signal short-circuits before the first attempt", async () => {
    let calls = 0;
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        return 0;
      },
      backoff: fastBackoff,
      sleep: noSleep,
      logger: silentLog,
      signal: abortedSignal(),
      secrets: [],
    });
    expect(result).toEqual({ ok: "cancelled" });
    expect(calls).toBe(0);
  });

  test("an attempt that ends because of the abort is cancelled, not failed", async () => {
    let calls = 0;
    const ctrl = new AbortController();
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        ctrl.abort();
        return 143;
      },
      backoff: fastBackoff,
      sleep: noSleep,
      logger: silentLog,
      signal: ctrl.signal,
      secrets: [],
    });
    expect(result).toEqual({ ok: "cancelled" });
    expect(calls).toBe(1);
  });

  test("an abort during the backoff sleep ends it and cancels", async () => {
    let calls = 0;
    const ctrl = new AbortController();
    const result = await runWithBackoff({
      opName: "sync-config",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        return 1;
      },
      backoff: { initialMs: 60_000, factor: 1, capMs: 60_000, maxAttempts: 5 },
      sleep: () => {
        ctrl.abort();
        return new Promise<void>(() => undefined);
      },
      logger: silentLog,
      signal: ctrl.signal,
      secrets: [],
    });
    expect(result).toEqual({ ok: "cancelled" });
    expect(calls).toBe(1);
  });

  test("emits log lines with opName/vaultSlug substitution", async () => {
    const lines: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
    const log = createLogger({
      level: "trace",
      write: (line) => {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const { level, msg, ts: _ts, ...fields } = obj;
        lines.push({ level: String(level), msg: String(msg), fields });
      },
    });
    let calls = 0;
    await runWithBackoff({
      opName: "sync-config",
      vaultSlug: "vault-x",
      attempt: async () => {
        calls++;
        return calls < 2 ? 5 : 0;
      },
      backoff: { initialMs: 1, factor: 1, capMs: 1, maxAttempts: 3 },
      sleep: noSleep,
      logger: log,
      signal: live(),
      secrets: [],
    });
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l.msg).toContain("sync-config");
      expect(l.fields.vault).toBe("vault-x");
    }
    expect(lines.some((l) => l.msg === "running sync-config")).toBe(true);
    expect(lines.some((l) => l.msg === "sync-config failed" && l.fields.exitCode === 5)).toBe(true);
    expect(lines.some((l) => l.msg === "sync-config backing off")).toBe(true);
    expect(lines.some((l) => l.msg === "sync-config succeeded")).toBe(true);
  });

  test("emits cancellation log line carrying vault and attempt", async () => {
    const lines: Array<{ msg: string; fields: Record<string, unknown> }> = [];
    const log = createLogger({
      level: "trace",
      write: (line) => {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const { msg, ts: _ts, level: _level, ...fields } = obj;
        lines.push({ msg: String(msg), fields });
      },
    });
    await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => 0,
      backoff: fastBackoff,
      sleep: noSleep,
      logger: log,
      signal: abortedSignal(),
      secrets: [],
    });
    const cancelled = lines.find((l) => l.msg === "sync-setup cancelled by stop signal");
    expect(cancelled).toBeDefined();
    expect(cancelled?.fields.vault).toBe("v");
    expect(cancelled?.fields.attempt).toBe(1);
  });

  test("emits transient-throw warn line with error text", async () => {
    const lines: Array<{ msg: string; fields: Record<string, unknown> }> = [];
    const log = createLogger({
      level: "trace",
      write: (line) => {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const { msg, ts: _ts, level: _level, ...fields } = obj;
        lines.push({ msg: String(msg), fields });
      },
    });
    let calls = 0;
    await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return 0;
      },
      backoff: fastBackoff,
      sleep: noSleep,
      logger: log,
      signal: live(),
      secrets: [],
    });
    const threw = lines.find((l) => l.msg === "sync-setup threw — treating as transient failure");
    expect(threw).toBeDefined();
    expect(threw?.fields.error).toBe("boom");
  });

  test("a thrown message is redacted in the log and in lastError", async () => {
    const lines: string[] = [];
    const log = createLogger({ level: "trace", write: (l) => lines.push(l) });
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        throw new Error("bad --password alpha\nbeta");
      },
      backoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 1 },
      sleep: noSleep,
      logger: log,
      signal: live(),
      secrets: ["alpha\nbeta"],
    });
    expect(result).toEqual({
      ok: false,
      lastExit: -1,
      lastError: "bad --password [redacted]",
    });
    expect(lines.join("\n")).not.toMatch(/alpha|beta/);
  });
});

describe("runWithBackoff — a stop that coincides with exit 0", () => {
  test("an attempt that exits 0 in the same tick as the stop signal is cancelled", async () => {
    const ctrl = new AbortController();
    const records: Record<string, unknown>[] = [];
    const result = await runWithBackoff({
      opName: "sync-setup",
      vaultSlug: "v",
      attempt: async () => {
        ctrl.abort();
        return 0;
      },
      backoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 3 },
      sleep: async () => undefined,
      logger: createLogger({
        level: "trace",
        write: (l) => records.push(JSON.parse(l) as Record<string, unknown>),
      }),
      signal: ctrl.signal,
      secrets: [],
    });
    expect(result).toEqual({ ok: "cancelled" });
    expect(records.map((r) => r.msg)).not.toContain("sync-setup succeeded");
  });
});
