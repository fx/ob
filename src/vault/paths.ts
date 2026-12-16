import { constants, type Dirent, promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import {
  AlreadyExistsError,
  DocNotFoundError,
  FolderNotEmptyError,
  InvalidPathError,
} from "../errors.ts";
import { detectContentType } from "./contentType.ts";
import { type CursorContext, openCursor, sealCursor } from "./cursor.ts";
import {
  assertContained,
  atStep,
  dropIndexedUnder,
  dropUnlessIndexable,
  guardContext,
  guarded,
  guardedRead,
  tryDrop,
  vaultWide,
} from "./guarded.ts";
import type { GuardContext, PathOpHooks } from "./hooks.ts";
import { buildFileIndex, type LinksReport, type ReindexOutcome, rewriteLinks } from "./links.ts";
import { pathLockKey, withMoveMutex, withPathLock, withPathLocks } from "./lock.ts";
import { comparePaths, compareSegments } from "./order.ts";
import { checkContainedDirectory, safeJoin, type VaultPath, vaultPath } from "./path.ts";
import {
  collision,
  lstatDestination,
  PostPublicationError,
  publishWithParents,
  refusesHardLinks,
} from "./publish.ts";
import {
  type LinkScope,
  resolveVault,
  sha256,
  tryReindexResult,
  type VaultServiceDeps,
} from "./service.ts";

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;

export type PathType = "file" | "folder";

export type PathEntry =
  | {
      readonly type: "file";
      readonly path: string;
      readonly mtimeMs: number;
      readonly size: number;
      readonly sha256: string;
      readonly contentType: string;
    }
  | { readonly type: "folder"; readonly path: string; readonly mtimeMs: number };

export interface ListPathsOptions {
  readonly prefix?: string | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
  readonly type?: PathType | undefined;
  readonly recursive?: boolean | undefined;
}

export interface ListPathsResult {
  readonly items: PathEntry[];
  readonly nextCursor: string | null;
}

export interface DeletePathOptions {
  readonly recursive?: boolean | undefined;
}

function isGone(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export type WalkHooks = Pick<PathOpHooks, "beforeReadDir"> & {
  readonly onSkip?: (rel: string) => void;
  readonly onReadError: (rel: string, error: unknown) => void;
};

export function isUnreadable(error: unknown): boolean {
  return typeof (error as NodeJS.ErrnoException | null)?.syscall === "string";
}

export function warnUnreadable(
  deps: VaultServiceDeps,
  slug: string,
): (rel: string, error: unknown) => void {
  return (rel, error) => {
    if (error instanceof InvalidPathError) return;
    if (!isUnreadable(error)) throw error;
    deps.logger?.warn("skipped an entry that could not be read", {
      vault: slug,
      path: rel,
      error: (error as Error).message,
    });
  };
}

export type WalkEntry =
  | { readonly type: "file"; readonly rel: VaultPath }
  | {
      readonly type: "folder";
      readonly rel: VaultPath;
      readonly mtimeMs: number;
      readonly dev: number;
      readonly ino: number;
      readonly descended: boolean;
    };

export { comparePaths } from "./order.ts";

function listingContext(
  deps: VaultServiceDeps,
  slug: string,
  opts: ListPathsOptions,
): CursorContext {
  const shape = [
    "paths",
    slug,
    linkScopeOf(deps, slug).prefix,
    opts.prefix ?? "",
    opts.type ?? "",
    opts.recursive === false ? "flat" : "recursive",
  ];
  return () => shape;
}

export async function* walkVaultEntries(
  g: GuardContext,
  sub: string,
  descend: ((rel: string) => boolean) | undefined,
  hooks: WalkHooks,
): AsyncIterable<WalkEntry> {
  if (!(await scopeRootContained(g, hooks))) return;
  if (sub !== "" && (await containedDirectory(g, sub, hooks)) === null) return;
  const entries = await readDirChecked(g.base, sub, hooks);
  if (entries !== null) yield* walkEntries(g, sub, entries, descend ?? descendAll, hooks);
}

function descendAll(): boolean {
  return true;
}

async function scopeRootContained(g: GuardContext, hooks: WalkHooks): Promise<boolean> {
  if (resolve(g.base) === resolve(g.root)) return true;
  const check = await checkContainedDirectory(g.base, g.root, g.base);
  if (check.kind === "error") hooks.onReadError("", check.error);
  return check.kind === "dir";
}

async function containedDirectory(
  g: GuardContext,
  rel: string,
  hooks: WalkHooks,
): Promise<import("node:fs").Stats | null> {
  const check = await checkContainedDirectory(join(g.base, rel), g.root, g.base);
  if (check.kind === "dir") return check.stat;
  if (check.kind === "error") hooks.onReadError(rel, check.error);
  return null;
}

async function readDirChecked(
  root: string,
  sub: string,
  hooks: WalkHooks,
  before?: () => Promise<void>,
): Promise<Dirent[] | null> {
  try {
    await before?.();
    return await readDirSorted(root, sub);
  } catch (e) {
    hooks.onReadError(sub, e);
    return null;
  }
}

async function readDirSorted(root: string, sub: string): Promise<Dirent[] | null> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(sub === "" ? root : join(root, sub), { withFileTypes: true });
  } catch (e) {
    if (!isGone(e)) throw e;
    return null;
  }
  return entries.sort((a, b) => compareSegments(a.name, b.name));
}

async function* walkEntries(
  g: GuardContext,
  sub: string,
  entries: readonly Dirent[],
  descend: (rel: string) => boolean,
  hooks: WalkHooks,
): AsyncIterable<WalkEntry> {
  for (const ent of entries) {
    const rel = vaultPath(sub === "" ? ent.name : `${sub}/${ent.name}`);
    if (ent.name.startsWith(".") || ent.isSymbolicLink()) {
      hooks.onSkip?.(rel);
      continue;
    }
    if (ent.isDirectory()) {
      const st = await containedDirectory(g, rel, hooks);
      if (st === null) continue;
      if (!descend(rel)) {
        yield {
          type: "folder",
          rel,
          mtimeMs: st.mtimeMs,
          dev: st.dev,
          ino: st.ino,
          descended: false,
        };
        continue;
      }
      const before = hooks.beforeReadDir;
      const children = await readDirChecked(
        g.base,
        rel,
        hooks,
        before === undefined ? undefined : () => before(rel),
      );
      if (children === null) continue;
      yield { type: "folder", rel, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino, descended: true };
      yield* walkEntries(g, rel, children, descend, hooks);
    } else if (ent.isFile()) {
      yield { type: "file", rel };
    }
  }
}

async function readEntry(
  deps: VaultServiceDeps,
  g: GuardContext,
  ent: WalkEntry,
  onReadError: (rel: string, error: unknown) => void,
): Promise<PathEntry | null> {
  if (ent.type === "folder") {
    if (!ent.descended && !(await folderListable(deps, g, ent, onReadError))) return null;
    return { type: "folder", path: ent.rel, mtimeMs: ent.mtimeMs };
  }
  let read: Awaited<ReturnType<typeof guardedRead>>;
  try {
    await deps.hooks?.beforeListRead?.(ent.rel);
    read = await guardedRead(g, ent.rel);
  } catch (e) {
    if (e instanceof DocNotFoundError || e instanceof InvalidPathError) return null;
    onReadError(ent.rel, e);
    return null;
  }
  return {
    type: "file",
    path: ent.rel,
    mtimeMs: read.stat.mtimeMs,
    size: read.bytes.byteLength,
    sha256: sha256(read.bytes),
    contentType: detectContentType(ent.rel),
  };
}

const DIR_FLAGS =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function folderListable(
  deps: VaultServiceDeps,
  g: GuardContext,
  ent: Extract<WalkEntry, { type: "folder" }>,
  onReadError: (rel: string, error: unknown) => void,
): Promise<boolean> {
  const abs = safeJoin(g.base, ent.rel);
  const before = deps.hooks?.beforeReadDir;
  const opening: GuardContext = {
    ...g,
    afterCheck: before === undefined ? undefined : () => before(ent.rel),
  };
  try {
    const handle = await guarded(opening, "list.openDir", [abs], () => fs.open(abs, DIR_FLAGS));
    try {
      await deps.hooks?.afterOpenDir?.(ent.rel);
      const st = await handle.stat();
      return st.isDirectory() && st.dev === ent.dev && st.ino === ent.ino;
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (isGone(e) || e instanceof InvalidPathError || isNotReached(e)) return false;
    onReadError(ent.rel, e);
    return false;
  }
}

function isNotReached(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === "ELOOP" || code === "ENOTDIR";
}

export async function listPaths(
  deps: VaultServiceDeps,
  slug: string,
  opts: ListPathsOptions = {},
): Promise<ListPathsResult> {
  const g = guardContext(deps, slug);
  const limit = Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const context = listingContext(deps, slug, opts);
  const cursor =
    opts.cursor === undefined || opts.cursor === "" ? undefined : openCursor(context, opts.cursor);
  const prefix = opts.prefix ?? "";
  const recursive = opts.recursive ?? true;
  const base = prefix.slice(0, prefix.lastIndexOf("/") + 1);

  const matches = (rel: string): boolean =>
    rel.startsWith(prefix) && (recursive || !rel.slice(base.length).includes("/"));
  const descend = (dir: string): boolean => {
    const d = `${dir}/`;
    if (!recursive) return base.startsWith(d);
    if (!prefix.startsWith(d) && !d.startsWith(prefix)) return false;
    return cursor === undefined || comparePaths(dir, cursor) >= 0 || cursor.startsWith(d);
  };

  const onReadError = warnUnreadable(deps, slug);
  const hooks = walkHooks(deps, onReadError);
  const items: PathEntry[] = [];
  for await (const ent of walkVaultEntries(g, "", descend, hooks)) {
    if (cursor !== undefined && comparePaths(ent.rel, cursor) <= 0) continue;
    if (!matches(ent.rel)) continue;
    if (opts.type !== undefined && ent.type !== opts.type) continue;
    const item = await readEntry(deps, g, ent, onReadError);
    if (item === null) continue;
    if (items.length >= limit) {
      return {
        items,
        nextCursor: sealCursor(context, (items[items.length - 1] as PathEntry).path),
      };
    }
    items.push(item);
  }
  return { items, nextCursor: null };
}

function refuseSpecialEntry(st: import("node:fs").Stats | null, rel: VaultPath): void {
  if (st !== null && !st.isFile() && !st.isDirectory()) {
    throw new InvalidPathError(rel, "not a regular file or folder");
  }
}

export async function deletePath(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
  opts: DeletePathOptions = {},
): Promise<void> {
  const v = resolveVault(deps, slug);
  const rel = vaultPath(path);
  const abs = safeJoin(v.root, rel);
  const g = guardContext(deps, slug);
  await assertContained(g, abs);
  refuseSpecialEntry(await lstatOrNull(abs), rel);
  const removedFolder = await withPathLock(pathLockKey(v.root, rel), async (): Promise<boolean> => {
    await assertContained(g, abs);
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(abs);
    } catch (e) {
      throw isGone(e) ? new DocNotFoundError(rel) : e;
    }
    refuseSpecialEntry(st, rel);
    if (st.isDirectory()) {
      await removeFolder(deps, g, abs, rel, opts.recursive === true);
      return true;
    }
    await deps.hooks?.beforeRemove?.(rel);
    try {
      await guarded(g, "delete.remove", [abs], () => fs.unlink(abs));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    await deps.hooks?.afterRemove?.(rel);
    await dropUnlessIndexable(deps, slug, rel);
    return false;
  });
  if (removedFolder) await dropIndexedUnder(deps, slug, rel);
}

async function removeFolder(
  deps: VaultServiceDeps,
  g: GuardContext,
  abs: string,
  rel: VaultPath,
  recursive: boolean,
): Promise<void> {
  if (!recursive) {
    await assertContained(g, abs);
    if ((await fs.readdir(abs)).length > 0) throw new FolderNotEmptyError(rel);
    await deps.hooks?.beforeRemove?.(rel);
    try {
      await guarded(g, "delete.remove", [abs], () => fs.rmdir(abs));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw code === "ENOTEMPTY" || code === "EEXIST" ? new FolderNotEmptyError(rel) : e;
    }
  } else {
    await deps.hooks?.beforeRemove?.(rel);
    await guarded(g, "delete.remove", [abs], () => fs.rm(abs, { recursive: true, force: false }));
  }
  await deps.hooks?.afterRemove?.(rel);
}

export interface MovePathOptions {
  readonly destination: string;
  readonly overwrite?: boolean | undefined;
  readonly updateLinks?: boolean | undefined;
}

export interface MovePathResult {
  readonly path: string;
  readonly destination: string;
  readonly type: PathType;
  readonly overwritten: boolean;
  readonly indexed: boolean;
  readonly links: LinksReport | null;
}

const warnedNoHardLinks = new Set<string>();

export function warnNoHardLinks(deps: VaultServiceDeps, slug: string): void {
  const key = linkScopeOf(deps, slug).root;
  if (warnedNoHardLinks.has(key)) return;
  warnedNoHardLinks.add(key);
  deps.logger?.warn(
    "vault filesystem refuses hard links; move and copy publish with check-then-rename",
    { vault: slug },
  );
}

export function linkScopeOf(deps: VaultServiceDeps, slug: string): LinkScope {
  return deps.linkScope?.(slug) ?? { root: resolveVault(deps, slug).root, prefix: "" };
}

export async function lstatOrNull(abs: string): Promise<import("node:fs").Stats | null> {
  try {
    return await fs.lstat(abs);
  } catch (e) {
    if (isGone(e)) return null;
    throw e;
  }
}

export function walkHooks(
  deps: VaultServiceDeps,
  onReadError: (rel: string, error: unknown) => void,
): WalkHooks {
  const beforeReadDir = deps.hooks?.beforeReadDir;
  return { onReadError, ...(beforeReadDir !== undefined && { beforeReadDir }) };
}

export async function listFiles(
  g: GuardContext,
  sub: string,
  hooks: WalkHooks,
): Promise<VaultPath[]> {
  const out: VaultPath[] = [];
  for await (const ent of walkVaultEntries(g, sub, undefined, hooks)) {
    if (ent.type === "file") out.push(ent.rel);
  }
  return out;
}

export function failListing(_rel: string, error: unknown): never {
  throw error;
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const REINDEX_CONCURRENCY = 4;

export function reindexLocked(
  deps: VaultServiceDeps,
  slug: string,
  root: string,
  path: VaultPath,
): Promise<ReindexOutcome> {
  return withPathLock(pathLockKey(root, path), () => tryReindexResult(deps, slug, path));
}

export async function validatePair(
  root: string,
  g: GuardContext,
  path: string,
  destination: string,
): Promise<{ src: VaultPath; dst: VaultPath; srcAbs: string; dstAbs: string }> {
  const src = vaultPath(path);
  const dst = vaultPath(destination);
  const srcAbs = safeJoin(root, src);
  const dstAbs = safeJoin(root, dst);
  if (src === dst) throw new InvalidPathError(dst, "destination equals the source");
  if (dst.startsWith(`${src}/`))
    throw new InvalidPathError(dst, "destination lies inside the source");
  await assertContained(g, srcAbs);
  await assertContained(g, dstAbs);
  return { src, dst, srcAbs, dstAbs };
}

export async function lstatSource(abs: string, rel: string): Promise<import("node:fs").Stats> {
  const st = await lstatOrNull(abs);
  if (st === null) throw new DocNotFoundError(rel);
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
    throw new InvalidPathError(rel, "not a regular file or folder");
  }
  return st;
}

interface Moved {
  readonly type: PathType;
  readonly overwritten: boolean;
  readonly pairs: readonly (readonly [VaultPath, VaultPath])[];
  readonly before: readonly string[] | null;
  readonly after: readonly string[] | null;
  readonly dropsOk: boolean;
  readonly pairsComplete: boolean;
  readonly afterComplete: boolean;
}

export async function movePath(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
  opts: MovePathOptions,
): Promise<MovePathResult> {
  const v = resolveVault(deps, slug);
  const g = guardContext(deps, slug);
  const scope = linkScopeOf(deps, slug);
  const updateLinks = opts.updateLinks !== false;
  return withMoveMutex(slug, async () => {
    const { src, dst, srcAbs, dstAbs } = await validatePair(v.root, g, path, opts.destination);
    const moved = await withPathLocks(
      [pathLockKey(v.root, src), pathLockKey(v.root, dst)],
      async (): Promise<Moved> => {
        await assertContained(g, srcAbs);
        await assertContained(g, dstAbs);
        const sst = await lstatSource(srcAbs, src);
        const type: PathType = sst.isDirectory() ? "folder" : "file";
        const dstSt = await lstatDestination(dstAbs, dst);
        let completion = false;
        if (dstSt !== null) {
          if (opts.overwrite !== true || type === "folder" || !dstSt.isFile()) {
            throw new AlreadyExistsError(dst);
          }
          completion = dstSt.dev === sst.dev && dstSt.ino === sst.ino;
        }
        const overwritten = dstSt !== null && !completion;
        const before = updateLinks
          ? await listFiles(vaultWide(g), "", walkHooks(deps, failListing))
          : null;
        await publishWithParents(g, dstAbs, dst, async () => {
          if (completion) return removeSourceIfSame(g, srcAbs, dstAbs);
          if (type === "folder" || overwritten || opts.overwrite === true) {
            const codes = type === "folder" ? ["ENOTEMPTY", "EEXIST", "ENOTDIR"] : ["EISDIR"];
            try {
              await guarded(g, "move.rename", [srcAbs, dstAbs], () => fs.rename(srcAbs, dstAbs));
            } catch (e) {
              throw collision(e, dst, codes);
            }
            return;
          }
          try {
            await guarded(g, "move.link", [srcAbs, dstAbs], () => fs.link(srcAbs, dstAbs));
          } catch (e) {
            if (!refusesHardLinks(e)) throw collision(e, dst, ["EEXIST"]);
            warnNoHardLinks(deps, slug);
            if ((await lstatDestination(dstAbs, dst)) !== null) throw new AlreadyExistsError(dst);
            await guarded(g, "move.rename", [srcAbs, dstAbs], () => fs.rename(srcAbs, dstAbs));
            return;
          }
          await removeSourceIfSame(g, srcAbs, dstAbs);
        });
        await atStep(g, "move.afterPublish", [srcAbs, dstAbs]);
        let unlisted = 0;
        const skipUnlisted = (rel: string, e: unknown): void => {
          unlisted++;
          deps.logger?.warn("move published but could not list a folder; it was skipped", {
            vault: slug,
            path: rel,
            error: e instanceof Error ? e.message : String(e),
          });
        };
        const pairs: [VaultPath, VaultPath][] =
          type === "file"
            ? [[src, dst]]
            : (await listFiles(g, dst, walkHooks(deps, skipUnlisted))).map((p) => [
                vaultPath(`${src}${p.slice(dst.length)}`),
                p,
              ]);
        const pairsComplete = unlisted === 0;
        let dropsOk = true;
        if (type === "file") dropsOk = await dropUnlessIndexable(deps, slug, src);
        if (overwritten) dropsOk = (await tryDrop(deps, slug, dst)) && dropsOk;
        const listedBefore = unlisted;
        const after = updateLinks
          ? await listFiles(vaultWide(g), "", walkHooks(deps, skipUnlisted))
          : null;
        const afterComplete = unlisted === listedBefore;
        return { type, overwritten, pairs, before, after, dropsOk, pairsComplete, afterComplete };
      },
    );
    const folderDropsOk = moved.type === "folder" ? await dropIndexedUnder(deps, slug, src) : true;
    let links: LinksReport | null = null;
    let rewritten = new Map<string, ReindexOutcome>();
    if (moved.after !== null && !moved.afterComplete) {
      links = {
        updated: [],
        failed: [
          {
            path: dst,
            code: "internal",
            message: "links were not rewritten: the vault could not be fully listed after the move",
          },
        ],
      };
    } else if (moved.before !== null && moved.after !== null) {
      const toVault = (p: string): string => (scope.prefix === "" ? p : `${scope.prefix}/${p}`);
      const out = await rewriteLinks({
        deps,
        slug,
        g,
        scope,
        moves: new Map(moved.pairs.map(([from, to]) => [toVault(from), toVault(to)])),
        before: buildFileIndex(moved.before),
        after: buildFileIndex(moved.after),
        afterFiles: moved.after,
      });
      links = out.report;
      rewritten = out.reindexed;
    }
    const outcomes = await mapLimit(moved.pairs, REINDEX_CONCURRENCY, ([, to]) => {
      const done = rewritten.get(to);
      return done !== undefined ? Promise.resolve(done) : reindexLocked(deps, slug, v.root, to);
    });
    const indexed =
      moved.pairsComplete &&
      moved.dropsOk &&
      folderDropsOk &&
      outcomes.every((o) => o.ok) &&
      outcomes.some((o) => o.indexed);
    return {
      path: src,
      destination: dst,
      type: moved.type,
      overwritten: moved.overwritten,
      indexed,
      links,
    };
  });
}

async function removeSourceIfSame(g: GuardContext, srcAbs: string, dstAbs: string): Promise<void> {
  try {
    await atStep(g, "move.beforeSourceCheck", [srcAbs, dstAbs]);
    const [a, b] = await Promise.all([fs.lstat(srcAbs), fs.lstat(dstAbs)]);
    if (a.dev !== b.dev || a.ino !== b.ino) throw new Error("source was replaced after the link");
    await guarded(g, "move.unlinkSource", [srcAbs, dstAbs], () => fs.unlink(srcAbs));
  } catch (e) {
    throw new PostPublicationError(
      "move published its destination but could not remove its source",
      e,
    );
  }
}
