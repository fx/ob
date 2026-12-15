import type { WatchdogFs, WatchdogStat } from "../../src/obsidian/watchdog.ts";

interface FakeFile {
  text: string;
  mtimeMs: number;
  inode: string;
}

export interface RangeCall {
  readonly path: string;
  readonly start: number;
  readonly end: number;
}

export interface FakeWatchdogFs extends WatchdogFs {
  addDir(path: string, names: readonly string[]): void;
  write(path: string, text: string, mtimeMs?: number): void;
  append(path: string, text: string, mtimeMs?: number): void;
  replaceFile(path: string, text: string, opts?: { mtimeMs?: number; inode?: string }): void;
  remove(path: string): void;
  fail(path: string, err: Error): void;
  unfail(path: string): void;
  readonly rangeCalls: readonly RangeCall[];
}

export function errno(code: string, path: string): NodeJS.ErrnoException {
  const e = new Error(`${code}: operation failed, '${path}'`) as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

export function createFakeWatchdogFs(): FakeWatchdogFs {
  const dirs = new Map<string, readonly string[]>();
  const files = new Map<string, FakeFile>();
  const failures = new Map<string, Error>();
  const rangeCalls: RangeCall[] = [];
  const encoder = new TextEncoder();
  let nextInode = 1;

  function guard(path: string): void {
    const err = failures.get(path);
    if (err !== undefined) throw err;
  }

  function bytesOf(file: FakeFile): Uint8Array {
    return encoder.encode(file.text);
  }

  function mustGet(path: string): FakeFile {
    const f = files.get(path);
    if (f === undefined) throw errno("ENOENT", path);
    return f;
  }

  const fs: FakeWatchdogFs = {
    rangeCalls,
    addDir(path, names): void {
      dirs.set(path, [...names]);
    },
    write(path, text, mtimeMs = 1_000): void {
      const existing = files.get(path);
      files.set(path, {
        text,
        mtimeMs,
        inode: existing?.inode ?? String(nextInode++),
      });
    },
    append(path, text, mtimeMs): void {
      const f = mustGet(path);
      f.text += text;
      f.mtimeMs = mtimeMs ?? f.mtimeMs + 1;
    },
    replaceFile(path, text, opts = {}): void {
      files.set(path, {
        text,
        mtimeMs: opts.mtimeMs ?? 1_000,
        inode: opts.inode ?? String(nextInode++),
      });
    },
    remove(path): void {
      files.delete(path);
    },
    fail(path, err): void {
      failures.set(path, err);
    },
    unfail(path): void {
      failures.delete(path);
    },
    async readDir(path): Promise<readonly string[]> {
      guard(path);
      const names = dirs.get(path);
      if (names === undefined) throw errno("ENOENT", path);
      return names;
    },
    async readJson(path): Promise<unknown> {
      guard(path);
      return JSON.parse(mustGet(path).text) as unknown;
    },
    async stat(path): Promise<WatchdogStat> {
      guard(path);
      const f = mustGet(path);
      return { size: bytesOf(f).length, mtimeMs: f.mtimeMs, inode: f.inode };
    },
    async readRange(path, start, end): Promise<Uint8Array> {
      guard(path);
      rangeCalls.push({ path, start, end });
      return bytesOf(mustGet(path)).slice(start, end);
    },
  };
  return fs;
}

export interface PollDriver {
  now(): number;
  advance(ms: number): void;
  sleep(ms: number): Promise<void>;
  settle(): Promise<void>;
  nextPoll(): Promise<void>;
  release(): void;
  readonly sleeps: readonly number[];
}

export function createPollDriver(): PollDriver {
  let now = 0;
  let parked: (() => void) | null = null;
  let onPark: (() => void) | null = null;
  const sleeps: number[] = [];

  function park(resolve: () => void): void {
    parked = resolve;
    const cb = onPark;
    onPark = null;
    cb?.();
  }

  async function settle(): Promise<void> {
    if (parked !== null) return;
    await new Promise<void>((resolve) => {
      onPark = resolve;
    });
  }

  function release(): void {
    const resume = parked;
    parked = null;
    resume?.();
  }

  return {
    sleeps,
    now: () => now,
    advance: (ms): void => {
      now += ms;
    },
    sleep: (ms): Promise<void> => {
      sleeps.push(ms);
      return new Promise<void>(park);
    },
    settle,
    release,
    async nextPoll(): Promise<void> {
      await settle();
      release();
      await settle();
    },
  };
}
