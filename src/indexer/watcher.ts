import { relative, sep } from "node:path";
import { type FSWatcher, watch } from "chokidar";
import type { Logger } from "../log.ts";
import { isIndexablePath, shouldIgnorePath } from "./scanner.ts";

export type WatcherEventKind = "upsert" | "remove";

export interface WatcherEvent {
  readonly kind: WatcherEventKind;
  readonly absPath: string;
  readonly relPath: string;
}

export interface WatcherOptions {
  readonly debounceMs?: number;
  readonly watchImpl?: typeof watch;
  readonly setTimer?: (cb: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly logger?: Logger;
  readonly vault?: string;
  readonly onError?: (err: Error) => void;
}

export interface WatcherHandle {
  ready(): Promise<void>;
  lastError(): Error | null;
  stop(): Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 250;

export function startWatcher(
  root: string,
  onEvent: (ev: WatcherEvent) => void,
  opts: WatcherOptions = {},
): WatcherHandle {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const setTimer = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const watchImpl = opts.watchImpl ?? watch;

  const fsw: FSWatcher = watchImpl(root, {
    ignoreInitial: true,
    persistent: true,
    followSymlinks: false,
    ignored: (absPath: string): boolean => {
      const rel = relative(root, absPath);
      if (rel === "" || rel === ".") return false;
      return shouldIgnorePath(rel);
    },
  });

  const pending = new Map<string, unknown>();

  const emit = async (relPath: string, absPath: string): Promise<void> => {
    const kind: WatcherEventKind = (await isIndexablePath(root, relPath)) ? "upsert" : "remove";
    onEvent({ kind, absPath, relPath });
  };

  const flush = (relPath: string, absPath: string): void => {
    if (!pending.has(relPath)) return;
    pending.delete(relPath);
    void emit(relPath, absPath);
  };

  const queue = (absPath: string): void => {
    const rel = relative(root, absPath).split(sep).join("/");
    const cur = pending.get(rel);
    if (cur !== undefined) clearTimer(cur);
    pending.set(
      rel,
      setTimer(() => flush(rel, absPath), debounceMs),
    );
  };

  fsw.on("add", queue);
  fsw.on("change", queue);
  fsw.on("unlink", queue);

  let lastError: Error | null = null;
  fsw.on("error", (err) => {
    const e = err instanceof Error ? err : new Error(String(err));
    lastError = e;
    if (opts.logger !== undefined) {
      opts.logger.warn("indexer: chokidar error", { vault: opts.vault, error: e.message });
    }
    if (opts.onError !== undefined) opts.onError(e);
  });

  let resolveReady: () => void;
  const readyPromise = new Promise<void>((r) => {
    resolveReady = r;
  });
  fsw.once("ready", () => resolveReady());

  return {
    ready(): Promise<void> {
      return readyPromise;
    },
    lastError(): Error | null {
      return lastError;
    },
    async stop(): Promise<void> {
      resolveReady();
      const fired: Promise<void>[] = [];
      for (const [rel, timer] of pending.entries()) {
        clearTimer(timer);
        fired.push(emit(rel, `${root}${sep}${rel.split("/").join(sep)}`));
      }
      pending.clear();
      await Promise.all(fired);
      await fsw.close();
    },
  };
}
