import { resolve } from "node:path";
import type { VaultPath } from "./path.ts";

const queues = new Map<string, Promise<void>>();

export function pathLockKey(root: string, rel: VaultPath): string {
  return resolve(root, rel);
}

export async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => next);
  queues.set(key, tail);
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
