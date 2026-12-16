import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startWatcher, type WatcherEvent } from "../../src/indexer/watcher.ts";
import { tempDir } from "../helpers/tmp.ts";
import { simulatedLatency, waitFor } from "../helpers/wait.ts";

function tmpRoot(): string {
  return tempDir("watcher-test");
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop();
    if (fn !== undefined) await fn();
  }
});

function collect(): { events: WatcherEvent[]; on: (e: WatcherEvent) => void } {
  const events: WatcherEvent[] = [];
  return {
    events,
    on: (e) => {
      events.push(e);
    },
  };
}

describe("startWatcher (real fs)", () => {
  test("ignores hidden directories like .obsidian/", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    await w.ready();
    mkdirSync(join(root, ".obsidian"), { recursive: true });
    writeFileSync(join(root, ".obsidian", "workspace.json"), "{}");
    writeFileSync(join(root, "sentinel.md"), "x");
    await waitFor(() => sink.events.some((e) => e.relPath === "sentinel.md"));
    expect(sink.events.map((e) => [e.kind, e.relPath])).toEqual([["upsert", "sentinel.md"]]);
  });

  test("a non-markdown file is reported as a remove, so any rows it holds are dropped", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    await w.ready();
    writeFileSync(join(root, "x.txt"), "not md");
    await waitFor(() => sink.events.length > 0);
    expect(sink.events.map((e) => [e.kind, e.relPath])).toEqual([["remove", "x.txt"]]);
  });

  test("emits one upsert event for a new markdown file", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    await w.ready();
    writeFileSync(join(root, "note.md"), "# H");
    await waitFor(() => sink.events.length > 0);
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]?.kind).toBe("upsert");
    expect(sink.events[0]?.relPath).toBe("note.md");
  });

  test("debounce coalesces 5 rapid writes into one event", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 75 });
    cleanup.push(async () => w.stop());
    await w.ready();
    const target = join(root, "x.md");
    for (let i = 0; i < 5; i++) {
      writeFileSync(target, `content ${i}`);
      await simulatedLatency(10);
    }
    await waitFor(() => sink.events.length > 0);
    writeFileSync(join(root, "sentinel.md"), "x");
    await waitFor(() => sink.events.some((e) => e.relPath === "sentinel.md"));
    expect(sink.events.map((e) => [e.kind, e.relPath])).toEqual([
      ["upsert", "x.md"],
      ["upsert", "sentinel.md"],
    ]);
  });

  test("unlink emits a remove event", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    await w.ready();
    const f = join(root, "y.md");
    writeFileSync(f, "x");
    await waitFor(() => sink.events.length > 0, 2000);
    sink.events.length = 0;
    unlinkSync(f);
    await waitFor(() => sink.events.length > 0, 2000);
    expect(sink.events[0]?.kind).toBe("remove");
  });

  test("emits ready promise that resolves once chokidar settles", async () => {
    const root = tmpRoot();
    const w = startWatcher(root, () => undefined, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    const a = w.ready();
    const b = w.ready();
    expect(a).toBe(b);
    await a;
  });

  test("nested-directory writes are observed", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    await w.ready();
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "z.md"), "x");
    await waitFor(() => sink.events.length > 0);
    expect(sink.events[0]?.relPath).toBe("sub/z.md");
  });

  test("stop flushes pending events before tearing down", async () => {
    const root = tmpRoot();
    const sink = collect();
    const clock: { fired: number; pending: Array<() => void> } = { fired: 0, pending: [] };
    const w = startWatcher(root, sink.on, {
      debounceMs: 60_000,
      setTimer: (cb) => {
        clock.pending.push(cb);
        return clock.pending.length - 1;
      },
      clearTimer: () => undefined,
    });
    cleanup.push(async () => undefined);
    await w.ready();
    writeFileSync(join(root, "fl.md"), "x");
    await waitFor(() => clock.pending.length > 0);
    expect(sink.events).toEqual([]);
    await w.stop();
    expect(sink.events.length).toBe(1);
    expect(sink.events[0]?.kind).toBe("upsert");
    expect(sink.events[0]?.relPath).toBe("fl.md");
  });

  test("clean shutdown when no pending events", async () => {
    const root = tmpRoot();
    const sink = collect();
    const w = startWatcher(root, sink.on, { debounceMs: 50 });
    await w.ready();
    await w.stop();
    expect(sink.events).toEqual([]);
  });

  test("chokidar `error` events surface via lastError() + logger + onError (LDn0)", async () => {
    const root = tmpRoot();
    const sink = collect();
    let captured: Error | null = null;
    const logEntries: string[] = [];
    const logFields: unknown[] = [];
    const logger = {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: (msg: string, fields?: unknown): void => {
        logEntries.push(msg);
        logFields.push(fields);
      },
      error: () => undefined,
    };
    let injectedFsw: { emit: (e: string, a: unknown) => void } | undefined;
    const fakeWatch = (() => {
      const handlers = new Map<string, ((arg: unknown) => void)[]>();
      const on = (evt: string, cb: (arg: unknown) => void): unknown => {
        const list = handlers.get(evt) ?? [];
        list.push(cb);
        handlers.set(evt, list);
        return injectedFsw;
      };
      const fsw = {
        on,
        once: on,
        close: async (): Promise<void> => undefined,
        emit: (evt: string, arg: unknown): void => {
          for (const h of handlers.get(evt) ?? []) h(arg);
        },
      };
      injectedFsw = fsw;
      return fsw;
    }) as unknown as typeof import("chokidar").watch;
    const w = startWatcher(root, sink.on, {
      watchImpl: fakeWatch,
      logger,
      vault: "v",
      onError: (e) => {
        captured = e;
      },
    });
    cleanup.push(async () => w.stop());
    const ENOSPC = new Error("ENOSPC: no space");
    injectedFsw?.emit("error", ENOSPC);
    expect(captured).not.toBeNull();
    expect((captured as unknown as Error).message).toBe("ENOSPC: no space");
    expect(w.lastError()?.message).toBe("ENOSPC: no space");
    expect(logEntries).toContain("indexer: chokidar error");
    expect(logFields).toContainEqual({ vault: "v", error: "ENOSPC: no space" });
  });

  test("non-Error error payload is wrapped in Error", async () => {
    const root = tmpRoot();
    let injectedFsw: { emit: (e: string, a: unknown) => void } | undefined;
    const fakeWatch = (() => {
      const handlers = new Map<string, ((arg: unknown) => void)[]>();
      const fsw = {
        on: (evt: string, cb: (arg: unknown) => void): unknown => {
          const list = handlers.get(evt) ?? [];
          list.push(cb);
          handlers.set(evt, list);
          return injectedFsw;
        },
        once: (evt: string, cb: (arg: unknown) => void): unknown => {
          const list = handlers.get(evt) ?? [];
          list.push(cb);
          handlers.set(evt, list);
          return injectedFsw;
        },
        close: async (): Promise<void> => undefined,
        emit: (evt: string, arg: unknown): void => {
          for (const h of handlers.get(evt) ?? []) h(arg);
        },
      };
      injectedFsw = fsw;
      return fsw;
    }) as unknown as typeof import("chokidar").watch;
    const w = startWatcher(root, () => undefined, { watchImpl: fakeWatch });
    cleanup.push(async () => w.stop());
    injectedFsw?.emit("error", "string error");
    expect(w.lastError()?.message).toBe("string error");
  });

  test("stop settles ready() on a watcher that never became ready", async () => {
    const root = tmpRoot();
    let closed = false;
    const fakeWatch = (() => ({
      on: (): void => undefined,
      once: (): void => undefined,
      close: async (): Promise<void> => {
        closed = true;
      },
    })) as unknown as typeof import("chokidar").watch;
    const w = startWatcher(root, () => undefined, { watchImpl: fakeWatch });
    const ready = w.ready();
    await w.stop();
    await ready;
    expect(closed).toBe(true);
  });

  test("lastError() returns null before any error fires", async () => {
    const root = tmpRoot();
    const w = startWatcher(root, () => undefined, { debounceMs: 50 });
    cleanup.push(async () => w.stop());
    expect(w.lastError()).toBeNull();
  });
});
