import { resolve } from "node:path";
import type { VaultPath } from "./path.ts";

const queues = new Map<string, Promise<void>>();

const waiterListeners = new Map<string, () => void>();

export function nextWaiter(key: string): Promise<void> {
  return new Promise((resolve) => {
    waiterListeners.set(key, resolve);
  });
}

export function pathLockKey(root: string, rel: VaultPath): string {
  return resolve(root, rel);
}

export async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const queued = queues.get(key);
  const previous = queued ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => next);
  queues.set(key, tail);
  const listener = queued === undefined ? undefined : waiterListeners.get(key);
  if (listener !== undefined) {
    waiterListeners.delete(key);
    listener();
  }
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

export async function withPathLocks<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(keys)].sort();
  const acquire = (i: number): Promise<T> =>
    i === ordered.length ? fn() : withPathLock(ordered[i] as string, () => acquire(i + 1));
  return acquire(0);
}

export function withMoveMutex<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  return withPathLock(`\0move:${slug}`, fn);
}
