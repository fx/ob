import { InvalidInputError } from "../errors.ts";
import { type VaultServiceDeps, monotonicNow } from "./files.ts";
import type { GrepMatch, ScanParams, WorkerMessage } from "./grepWorker.ts";
import { guardContext } from "./guarded.ts";

export type { GrepMatch } from "./grepWorker.ts";

export const GREP_TIME_BUDGET_MS = 5_000;
export const GREP_BYTE_BUDGET = 64 * 1024 * 1024;
export const GREP_MAX_FILE_BYTES = 1024 * 1024;
export const GREP_MAX_CONCURRENT = 2;
export const DEFAULT_GREP_LIMIT = 100;

export type GrepReason = "limit" | "bytes" | "time";

export interface GrepArgs {
  readonly pattern: string;
  readonly regex?: boolean | undefined;
  readonly ignoreCase?: boolean | undefined;
  readonly prefix?: string | undefined;
  readonly limit?: number | undefined;
  readonly context?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly arrivedAt?: number | undefined;
}

export interface GrepResult {
  readonly matches: GrepMatch[];
  readonly truncated: boolean;
  readonly reason: GrepReason | null;
  readonly filesScanned: number;
  readonly filesSkipped: number;
}

export interface GrepWorkerHandle {
  start(params: ScanParams): void;
  onMessage(cb: (message: WorkerMessage) => void): void;
  onError(cb: (error: Error) => void): void;
  terminate(): void;
  readonly exited: Promise<void>;
}

export interface GrepRuntime {
  readonly timeBudgetMs?: number;
  readonly byteBudget?: number;
  readonly maxFileBytes?: number;
  readonly slots?: Semaphore;
  readonly spawn?: () => GrepWorkerHandle;
  readonly setTimer?: (ms: number, fire: () => void) => () => void;
}

export class Semaphore {
  #free: number;
  readonly #queue: (() => void)[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  get waiting(): number {
    return this.#queue.length;
  }

  get available(): number {
    return this.#free;
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.#free > 0) {
      this.#free--;
      return Promise.resolve(this.#releaser());
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal.removeEventListener("abort", leave);
        resolve(this.#releaser());
      };
      const leave = (): void => {
        this.#queue.splice(this.#queue.indexOf(grant), 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      this.#queue.push(grant);
    });
  }

  #releaser(): () => void {
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      const next = this.#queue.shift();
      if (next === undefined) this.#free++;
      else next();
    };
  }
}

export const grepSlots = new Semaphore(GREP_MAX_CONCURRENT);

export const GREP_WORKER_URL = new URL("./grepWorker.ts", import.meta.url).href;

export function spawnGrepWorker(url: string = GREP_WORKER_URL): GrepWorkerHandle {
  const w = new Worker(url);
  const exited = new Promise<void>((resolve) => {
    w.addEventListener("close", () => resolve(), { once: true });
  });
  return {
    start: (params) => w.postMessage(params),
    onMessage: (cb) => {
      w.onmessage = (event: MessageEvent): void => cb(event.data as WorkerMessage);
    },
    onError: (cb) => {
      w.onerror = (event: ErrorEvent): void => {
        event.preventDefault();
        cb(new Error(event.message));
      };
    },
    terminate: () => w.terminate(),
    exited,
  };
}

function setTimer(ms: number, fire: () => void): () => void {
  const t = setTimeout(fire, ms);
  return () => clearTimeout(t);
}

export function escapeLiteral(pattern: string): string {
  return pattern.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

function compile(args: GrepArgs): { source: string; flags: string } {
  const source = args.regex === true ? args.pattern : escapeLiteral(args.pattern);
  const flags = args.ignoreCase === true ? "iu" : "u";
  try {
    new RegExp(source, flags);
  } catch (e) {
    throw new InvalidInputError("pattern is not a valid regular expression", {
      reason: (e as Error).message,
    });
  }
  return { source, flags };
}

function timeResult(matches: GrepMatch[], filesScanned: number, filesSkipped: number): GrepResult {
  return { matches, truncated: true, reason: "time", filesScanned, filesSkipped };
}

function onAbort(signal: AbortSignal, fire: () => void): () => void {
  if (signal.aborted) fire();
  else signal.addEventListener("abort", fire, { once: true });
  return () => signal.removeEventListener("abort", fire);
}

export async function grep(
  deps: VaultServiceDeps,
  slug: string,
  args: GrepArgs,
  rt: GrepRuntime = {},
): Promise<GrepResult> {
  const stop = new AbortController();
  const now = deps.clock ?? monotonicNow;
  const elapsed = args.arrivedAt === undefined ? 0 : now() - args.arrivedAt;
  const remaining = (rt.timeBudgetMs ?? GREP_TIME_BUDGET_MS) - elapsed;
  let cancelTimer = (): void => {};
  if (remaining <= 0) stop.abort();
  else cancelTimer = (rt.setTimer ?? setTimer)(remaining, () => stop.abort());
  const unsubscribe =
    args.signal === undefined ? () => {} : onAbort(args.signal, () => stop.abort());
  try {
    const boundary = { ...guardContext(deps, slug), hooks: undefined };
    const { source, flags } = compile(args);
    const params: ScanParams = {
      boundary,
      prefix: args.prefix ?? "",
      source,
      flags,
      limit: args.limit ?? DEFAULT_GREP_LIMIT,
      context: args.context ?? 0,
      byteBudget: rt.byteBudget ?? GREP_BYTE_BUDGET,
      maxFileBytes: rt.maxFileBytes ?? GREP_MAX_FILE_BYTES,
    };
    let release: () => void;
    try {
      release = await (rt.slots ?? grepSlots).acquire(stop.signal);
    } catch {
      return timeResult([], 0, 0);
    }
    if (stop.signal.aborted) {
      release();
      return timeResult([], 0, 0);
    }
    let handle: GrepWorkerHandle;
    try {
      handle = (rt.spawn ?? deps.spawnGrepWorker ?? spawnGrepWorker)();
    } catch (e) {
      release();
      throw e;
    }
    const warn = (path: string): void => {
      deps.logger?.warn("grep skipped an entry that could not be read", { vault: slug, path });
    };
    return await run(handle, params, stop.signal, release, warn);
  } finally {
    cancelTimer();
    unsubscribe();
  }
}

function run(
  handle: GrepWorkerHandle,
  params: ScanParams,
  stop: AbortSignal,
  release: () => void,
  warn: (path: string) => void,
): Promise<GrepResult> {
  void handle.exited.then(release);
  const matches: GrepMatch[] = [];
  let filesScanned = 0;
  let filesSkipped = 0;
  return new Promise<GrepResult>((resolve, reject) => {
    let settled = false;
    let unsubscribe = (): void => {};
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      unsubscribe();
      handle.terminate();
      finish();
    };
    handle.onMessage((m) => {
      if (settled) return;
      if (m.type === "error") {
        settle(() => reject(new Error(`grep scan failed: ${m.message}`)));
        return;
      }
      matches.push(...m.matches);
      for (const path of m.unreadable ?? []) warn(path);
      filesScanned = m.filesScanned;
      filesSkipped = m.filesSkipped;
      const done = m.done;
      if (done === undefined) return;
      settle(() =>
        resolve({
          matches,
          truncated: done.reason !== null,
          reason: done.reason,
          filesScanned,
          filesSkipped,
        }),
      );
    });
    handle.onError((e) => settle(() => reject(e)));
    unsubscribe = onAbort(stop, () =>
      settle(() => resolve(timeResult(matches, filesScanned, filesSkipped))),
    );
    if (settled) return;
    try {
      handle.start(params);
    } catch (e) {
      settle(() => reject(e));
    }
  });
}
