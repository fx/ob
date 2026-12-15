import { promises as fs, type Dirent } from "node:fs";
import { join } from "node:path";
import {
  AlreadyExistsError,
  DocNotFoundError,
  FolderNotEmptyError,
  InvalidPathError,
} from "../errors.ts";
import { detectContentType } from "./contentType.ts";
import {
  type LinkScope,
  type PathOpHooks,
  type VaultServiceDeps,
  resolveVault,
  sha256,
  tryReindexResult,
} from "./files.ts";
import {
  type GuardContext,
  atStep,
  dropIndexedUnder,
  dropUnlessIndexable,
  guarded,
  guardedRead,
  tryDrop,
} from "./guarded.ts";
import { type LinksReport, type ReindexOutcome, buildFileIndex, rewriteLinks } from "./links.ts";
import { pathLockKey, withMoveMutex, withPathLock, withPathLocks } from "./lock.ts";
import { comparePaths, compareSegments } from "./order.ts";
import { ParentVanishedError, ensureParents, errnoOf, removeCreatedParents } from "./parents.ts";
import { assertNotSymlinkEscape, checkContainedDirectory, safeJoin } from "./path.ts";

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
  readonly onReadError?: (rel: string, error: unknown) => void;
};

export type WalkEntry =
  | { readonly type: "file"; readonly rel: string }
  | { readonly type: "folder"; readonly rel: string; readonly mtimeMs: number };

export { comparePaths } from "./order.ts";

export function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined || cursor === "") return undefined;
  return Buffer.from(cursor, "base64").toString("utf8");
}

export function encodeCursor(path: string): string {
  return Buffer.from(path, "utf8").toString("base64");
}

export async function* walkVaultEntries(
  root: string,
  sub = "",
  descend: (rel: string) => boolean = () => true,
  hooks: WalkHooks = {},
): AsyncIterable<WalkEntry> {
  if (sub !== "" && (await containedDirectory(root, sub, hooks)) === null) return;
  const entries = await readDirChecked(root, sub, hooks);
  if (entries !== null) yield* walkEntries(root, sub, entries, descend, hooks);
}

async function containedDirectory(
  root: string,
  rel: string,
  hooks: WalkHooks,
): Promise<import("node:fs").Stats | null> {
  const check = await checkContainedDirectory(join(root, rel), root);
  if (check.kind === "dir") return check.stat;
  if (check.kind === "error") hooks.onReadError?.(rel, check.error);
  return null;
}

async function readDirChecked(
  root: string,
  sub: string,
  hooks: WalkHooks,
): Promise<Dirent[] | null> {
  try {
    return await readDirSorted(root, sub);
  } catch (e) {
    if (hooks.onReadError === undefined) throw e;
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
  root: string,
  sub: string,
  entries: readonly Dirent[],
  descend: (rel: string) => boolean,
  hooks: WalkHooks,
): AsyncIterable<WalkEntry> {
  for (const ent of entries) {
    const rel = sub === "" ? ent.name : `${sub}/${ent.name}`;
    if (ent.name.startsWith(".") || ent.isSymbolicLink()) {
      hooks.onSkip?.(rel);
      continue;
    }
    if (ent.isDirectory()) {
      const st = await containedDirectory(root, rel, hooks);
      if (st === null) continue;
      const folder: WalkEntry = { type: "folder", rel, mtimeMs: st.mtimeMs };
      if (!descend(rel)) {
        yield folder;
        continue;
      }
      await hooks.beforeReadDir?.(rel);
      const children = await readDirChecked(root, rel, hooks);
      if (children === null) continue;
      yield folder;
      yield* walkEntries(root, rel, children, descend, hooks);
    } else if (ent.isFile()) {
      yield { type: "file", rel };
    }
  }
}

async function readEntry(
  deps: VaultServiceDeps,
  root: string,
  ent: WalkEntry,
): Promise<PathEntry | null> {
  if (ent.type === "folder") return { type: "folder", path: ent.rel, mtimeMs: ent.mtimeMs };
  await deps.hooks?.beforeListRead?.(ent.rel);
  let read: Awaited<ReturnType<typeof guardedRead>>;
  try {
    read = await guardedRead(root, ent.rel);
  } catch (e) {
    if (e instanceof DocNotFoundError || e instanceof InvalidPathError) return null;
    throw e;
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

export async function listPaths(
  deps: VaultServiceDeps,
  slug: string,
  opts: ListPathsOptions = {},
): Promise<ListPathsResult> {
  const v = resolveVault(deps, slug);
  const limit = Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const cursor = decodeCursor(opts.cursor);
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

  const items: PathEntry[] = [];
  for await (const ent of walkVaultEntries(v.root, "", descend, deps.hooks)) {
    if (cursor !== undefined && comparePaths(ent.rel, cursor) <= 0) continue;
    if (!matches(ent.rel)) continue;
    if (opts.type !== undefined && ent.type !== opts.type) continue;
    if (items.length >= limit) {
      return { items, nextCursor: encodeCursor((items[items.length - 1] as PathEntry).path) };
    }
    const item = await readEntry(deps, v.root, ent);
    if (item !== null) items.push(item);
  }
  return { items, nextCursor: null };
}

export function canonicalPath(path: string): string {
  const lead = path.startsWith("/") ? "/" : "";
  return (
    lead +
    path
      .split("/")
      .filter((seg) => seg !== "" && seg !== ".")
      .join("/")
  );
}

export async function deletePath(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
  opts: DeletePathOptions = {},
): Promise<void> {
  const v = resolveVault(deps, slug);
  const rel = canonicalPath(path);
  const abs = safeJoin(v.root, rel);
  await assertNotSymlinkEscape(abs, v.root);
  const g: GuardContext = { root: v.root, hooks: deps.hooks };
  const removedFolder = await withPathLock(pathLockKey(v.root, rel), async (): Promise<boolean> => {
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(abs);
    } catch (e) {
      throw isGone(e) ? new DocNotFoundError(rel) : e;
    }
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
  rel: string,
  recursive: boolean,
): Promise<void> {
  if (!recursive) {
    await assertNotSymlinkEscape(abs, g.root);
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

export class PostPublicationError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

const NO_HARD_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP"]);

export function refusesHardLinks(e: unknown): boolean {
  return NO_HARD_LINK_CODES.has(errnoOf(e) as string);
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

export async function lstatDestination(
  abs: string,
  rel: string,
): Promise<import("node:fs").Stats | null> {
  try {
    return await fs.lstat(abs);
  } catch (e) {
    if (errnoOf(e) === "ENOENT") return null;
    if (errnoOf(e) === "ENOTDIR")
      throw new InvalidPathError(rel, "a parent of the destination is a file");
    throw e;
  }
}

export function collision(e: unknown, dst: string, codes: readonly string[]): unknown {
  return codes.includes(errnoOf(e) as string) ? new AlreadyExistsError(dst) : e;
}

export async function publishWithParents(
  g: GuardContext,
  dstAbs: string,
  dst: string,
  publish: () => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let created: string[];
    try {
      created = await ensureParents(g, dstAbs, dst);
    } catch (e) {
      if (e instanceof ParentVanishedError && attempt === 1) continue;
      throw e;
    }
    try {
      await publish();
      return;
    } catch (e) {
      if (e instanceof PostPublicationError) throw e;
      await removeCreatedParents(g, created);
      if (errnoOf(e) === "ENOENT" && attempt === 1) continue;
      throw e;
    }
  }
}

export async function listFiles(
  root: string,
  sub = "",
  onReadError?: (rel: string, error: unknown) => void,
): Promise<string[]> {
  const out: string[] = [];
  const hooks: WalkHooks = onReadError === undefined ? {} : { onReadError };
  for await (const ent of walkVaultEntries(root, sub, undefined, hooks)) {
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
  path: string,
): Promise<ReindexOutcome> {
  return withPathLock(pathLockKey(root, path), () => tryReindexResult(deps, slug, path));
}

export async function validatePair(
  root: string,
  path: string,
  destination: string,
): Promise<{ src: string; dst: string; srcAbs: string; dstAbs: string }> {
  const src = canonicalPath(path);
  const dst = canonicalPath(destination);
  const srcAbs = safeJoin(root, src);
  const dstAbs = safeJoin(root, dst);
  if (src === dst) throw new InvalidPathError(dst, "destination equals the source");
  if (dst.startsWith(`${src}/`))
    throw new InvalidPathError(dst, "destination lies inside the source");
  await assertNotSymlinkEscape(srcAbs, root);
  await assertNotSymlinkEscape(dstAbs, root);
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
  readonly pairs: readonly (readonly [string, string])[];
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
  const g: GuardContext = { root: v.root, hooks: deps.hooks };
  const scope = linkScopeOf(deps, slug);
  const { src, dst, srcAbs, dstAbs } = await validatePair(v.root, path, opts.destination);
  const updateLinks = opts.updateLinks !== false;
  return withMoveMutex(slug, async () => {
    const moved = await withPathLocks(
      [pathLockKey(v.root, src), pathLockKey(v.root, dst)],
      async (): Promise<Moved> => {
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
        const before = updateLinks ? await listFiles(scope.root, "", failListing) : null;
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
        const pairs: [string, string][] =
          type === "file"
            ? [[src, dst]]
            : (await listFiles(v.root, dst, skipUnlisted)).map((p) => [
                `${src}${p.slice(dst.length)}`,
                p,
              ]);
        const pairsComplete = unlisted === 0;
        let dropsOk = true;
        if (type === "file") dropsOk = await dropUnlessIndexable(deps, slug, src);
        if (overwritten) dropsOk = (await tryDrop(deps, slug, dst)) && dropsOk;
        const listedBefore = unlisted;
        const after = updateLinks ? await listFiles(scope.root, "", skipUnlisted) : null;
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
