import type { Stats } from "node:fs";
import { constants, promises as fs } from "node:fs";
import { resolve, sep } from "node:path";
import { DocNotFoundError, InvalidPathError, assertSafeRelativePath } from "../errors.ts";
import { type PathOpHooks, type VaultServiceDeps, resolveVault } from "./files.ts";
import { pathLockKey, withPathLock } from "./lock.ts";
import { type VaultPath, assertNotSymlinkEscape, safeJoin, vaultPath } from "./path.ts";

export class OversizeReadError extends Error {
  readonly path: string;
  readonly maxBytes: number;
  constructor(path: string, maxBytes: number) {
    super(`file "${path}" exceeds ${maxBytes} bytes`);
    this.name = "OversizeReadError";
    this.path = path;
    this.maxBytes = maxBytes;
  }
}

const NOT_REACHED = "path traverses a symbolic link or non-directory";

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface GuardedReadOptions {
  readonly maxBytes?: number;
  readonly beforeOpen?: () => Promise<void>;
  readonly afterStat?: () => Promise<void>;
  readonly onRead?: (bytesRead: number) => void;
  readonly afterChunk?: () => Promise<void>;
  readonly readLimit?: (stat: Stats) => number;
}

export interface GuardedReadResult {
  readonly bytes: Uint8Array;
  readonly stat: Stats;
  readonly endStat?: Stats;
}

export async function guardedRead(
  boundary: GuardContext,
  rel: VaultPath,
  opts: GuardedReadOptions = {},
): Promise<GuardedReadResult> {
  const abs = safeJoin(boundary.base, rel);
  let handle: fs.FileHandle;
  try {
    await boundary.hooks?.beforeRead?.(rel);
    const g: GuardContext = { ...boundary, hooks: undefined, afterCheck: opts.beforeOpen };
    handle = await guarded(g, "read.open", [abs], () => fs.open(abs, READ_FLAGS));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new DocNotFoundError(rel);
    throw code === "ELOOP" || code === "ENOTDIR" ? new InvalidPathError(rel, NOT_REACHED) : e;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new InvalidPathError(rel, "not a regular file");
    const max = opts.maxBytes;
    if (max === undefined) {
      await opts.afterStat?.();
      return { bytes: await readAll(handle), stat };
    }
    const limit = Math.min(max + 1, opts.readLimit?.(stat) ?? max + 1);
    if (stat.size > max) throw new OversizeReadError(rel, max);
    await opts.afterStat?.();
    const bytes = await readBounded(handle, rel, max, limit, opts);
    if (opts.readLimit === undefined) return { bytes, stat };
    return { bytes, stat, endStat: await handle.stat() };
  } finally {
    await handle.close();
  }
}

async function readAll(handle: fs.FileHandle): Promise<Uint8Array> {
  const buf = await handle.readFile();
  const view = new Uint8Array(buf.byteLength);
  view.set(buf);
  return view;
}

async function readBounded(
  handle: fs.FileHandle,
  rel: string,
  max: number,
  limit: number,
  opts: GuardedReadOptions,
): Promise<Uint8Array> {
  const buf = new Uint8Array(limit);
  let total = 0;
  try {
    while (total < buf.byteLength) {
      const { bytesRead } = await handle.read(buf, total, buf.byteLength - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      await opts.afterChunk?.();
    }
  } finally {
    opts.onRead?.(total);
  }
  if (total > max) throw new OversizeReadError(rel, max);
  return buf.slice(0, total);
}

export async function dropUnlessIndexable(
  deps: VaultServiceDeps,
  slug: string,
  path: VaultPath,
): Promise<boolean> {
  try {
    await deps.indexer.drop(slug, path, { unlessIndexable: true });
    return true;
  } catch (e) {
    logDropFailure(deps, slug, path, e);
    return false;
  }
}

export async function tryDrop(
  deps: VaultServiceDeps,
  slug: string,
  path: VaultPath,
): Promise<boolean> {
  try {
    await deps.indexer.drop(slug, path);
    return true;
  } catch (e) {
    logDropFailure(deps, slug, path, e);
    return false;
  }
}

function logDropFailure(deps: VaultServiceDeps, slug: string, path: string, e: unknown): void {
  deps.logger?.warn("indexer.drop failed; chokidar will reconcile", {
    vault: slug,
    path,
    error: e instanceof Error ? e.message : String(e),
  });
}

export async function dropGuarded(
  deps: VaultServiceDeps,
  slug: string,
  path: VaultPath,
): Promise<boolean> {
  try {
    assertSafeRelativePath(path);
  } catch (e) {
    deps.logger?.warn("drop guard refused an unsafe path", {
      vault: slug,
      path,
      error: (e as Error).message,
    });
    return false;
  }
  const key = pathLockKey(resolveVault(deps, slug).root, path);
  return withPathLock(key, () => dropUnlessIndexable(deps, slug, path));
}

function hasHiddenSegment(path: string): boolean {
  return path.split("/").some((seg) => seg.startsWith(".") && seg !== "." && seg !== "..");
}

export async function dropIndexedUnder(
  deps: VaultServiceDeps,
  slug: string,
  folder: VaultPath,
): Promise<boolean> {
  let paths: string[];
  try {
    paths = await deps.indexer.indexedPaths(slug, `${folder}/`);
  } catch (e) {
    deps.logger?.warn("indexer.indexedPaths failed; chokidar will reconcile", {
      vault: slug,
      path: folder,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
  let ok = true;
  const root = resolveVault(deps, slug).root;
  for (const stored of paths) {
    const p = vaultPath(stored);
    if (!hasHiddenSegment(p)) {
      ok = (await dropGuarded(deps, slug, p)) && ok;
      continue;
    }
    ok =
      (await withPathLock(pathLockKey(root, p), async () => {
        try {
          await deps.indexer.dropHidden(slug, p);
          return true;
        } catch (e) {
          logDropFailure(deps, slug, p, e);
          return false;
        }
      })) && ok;
  }
  return ok;
}

export type PublishSite = "write" | "copy" | "rewrite";

export type PublishStep = "openTmp" | "writeTmp" | "statTmp" | "rename" | "link" | "unlinkTmp";

export type GuardSite =
  | "read.open"
  | "list.openDir"
  | "folder.mkdir"
  | "write.read"
  | "parents.mkdir"
  | "parents.rmdir"
  | "delete.remove"
  | "move.link"
  | "move.rename"
  | "move.beforeSourceCheck"
  | "move.unlinkSource"
  | "move.afterPublish"
  | "copy.read"
  | "copy.mkdirStaging"
  | "copy.entry"
  | "copy.renameStaging"
  | "copy.rmStaging"
  | "rewrite.read"
  | `${PublishSite}.${PublishStep}`;

declare const guardBrand: unique symbol;

export interface GuardContext {
  readonly root: string;
  readonly base: string;
  readonly hooks?: PathOpHooks | undefined;
  readonly afterCheck?: (() => Promise<void>) | undefined;
  readonly [guardBrand]: true;
}

export function guardContext(deps: VaultServiceDeps, slug: string): GuardContext {
  const base = resolveVault(deps, slug).root;
  const root = deps.linkScope?.(slug)?.root ?? base;
  return { root, base, hooks: deps.hooks } as GuardContext;
}

export function vaultWide(g: GuardContext): GuardContext {
  return { ...g, base: g.root };
}

export function assertContained(g: GuardContext, abs: string): Promise<void> {
  return assertNotSymlinkEscape(abs, g.root, g.base);
}

export async function atStep(
  g: GuardContext,
  site: GuardSite,
  paths: readonly string[],
): Promise<void> {
  await g.hooks?.beforeStep?.(site, paths);
}

export async function guarded<T>(
  g: GuardContext,
  site: GuardSite,
  paths: readonly string[],
  op: () => Promise<T>,
): Promise<T> {
  await atStep(g, site, paths);
  for (const p of paths) await assertContained(g, p);
  await g.afterCheck?.();
  return op();
}

export interface StagingRoot {
  readonly abs: string;
}

const liveStaging = new WeakSet<StagingRoot>();

export function createdStagingRoot(abs: string): StagingRoot {
  const root: StagingRoot = Object.freeze({ abs });
  liveStaging.add(root);
  return root;
}

export function releaseStagingRoot(root: StagingRoot): void {
  liveStaging.delete(root);
}

export async function stagingInterior<T>(
  staging: StagingRoot,
  target: string,
  op: () => Promise<T>,
): Promise<T> {
  if (
    !liveStaging.has(staging) ||
    resolve(target) !== target ||
    !target.startsWith(`${staging.abs}${sep}`)
  ) {
    throw new Error("stagingInterior: target is not strictly inside a live staging root");
  }
  return op();
}
