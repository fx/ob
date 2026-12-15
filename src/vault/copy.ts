import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AlreadyExistsError, DocNotFoundError, InvalidPathError } from "../errors.ts";
import { type VaultServiceDeps, resolveVault, tryReindexResult } from "./files.ts";
import {
  type GuardContext,
  atStep,
  createdStagingRoot,
  guarded,
  guardedRead,
  releaseStagingRoot,
  stagingInterior,
  tryDrop,
} from "./guarded.ts";
import { pathLockKey, withPathLock, withPathLocks } from "./lock.ts";
import { ParentVanishedError, ensureParents, errnoOf, removeCreatedParents } from "./parents.ts";
import {
  type PathType,
  REINDEX_CONCURRENCY,
  collision,
  failListing,
  lstatDestination,
  lstatSource,
  mapLimit,
  publishWithParents,
  refusesHardLinks,
  reindexLocked,
  validatePair,
  walkVaultEntries,
  warnNoHardLinks,
} from "./paths.ts";

export interface CopyPathOptions {
  readonly destination: string;
  readonly overwrite?: boolean | undefined;
  readonly recursive?: boolean | undefined;
}

export interface CopyPathResult {
  readonly path: string;
  readonly destination: string;
  readonly type: PathType;
  readonly overwritten: boolean;
  readonly indexed: boolean;
  readonly files: number;
  readonly skipped: number;
}

interface Pair {
  readonly src: string;
  readonly dst: string;
  readonly srcAbs: string;
  readonly dstAbs: string;
}

export async function copyPath(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
  opts: CopyPathOptions,
): Promise<CopyPathResult> {
  const v = resolveVault(deps, slug);
  const g: GuardContext = { root: v.root, hooks: deps.hooks };
  const pair = await validatePair(v.root, path, opts.destination);
  const { src, dst, srcAbs, dstAbs } = pair;
  const first = await withPathLocks(
    [pathLockKey(v.root, src), pathLockKey(v.root, dst)],
    async (): Promise<CopyPathResult | { readonly created: string[] }> => {
      const sst = await lstatSource(srcAbs, src);
      if (!sst.isDirectory()) return copyFileLocked(deps, slug, g, pair, opts.overwrite === true);
      if (opts.recursive !== true) {
        throw new InvalidPathError(src, "is a folder; copying it needs recursive: true");
      }
      if ((await lstatDestination(dstAbs, dst)) !== null) throw new AlreadyExistsError(dst);
      return { created: await ensureParentsOnce(g, dstAbs, dst) };
    },
  );
  if (!("created" in first)) return first;
  return copyFolder(deps, slug, g, pair, first.created);
}

async function ensureParentsOnce(g: GuardContext, dstAbs: string, dst: string): Promise<string[]> {
  try {
    return await ensureParents(g, dstAbs, dst);
  } catch (e) {
    if (!(e instanceof ParentVanishedError)) throw e;
    return ensureParents(g, dstAbs, dst);
  }
}

async function copyFileLocked(
  deps: VaultServiceDeps,
  slug: string,
  g: GuardContext,
  { src, dst, srcAbs, dstAbs }: Pair,
  overwrite: boolean,
): Promise<CopyPathResult> {
  const dstSt = await lstatDestination(dstAbs, dst);
  if (dstSt !== null && (!overwrite || !dstSt.isFile())) throw new AlreadyExistsError(dst);
  await atStep(g, "copy.read", [srcAbs]);
  const { bytes } = await guardedRead(g.root, src);
  const uuid = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
  await publishWithParents(g, dstAbs, dst, async () => {
    const tmp = join(dirname(dstAbs), `.${basename(dstAbs)}.${uuid()}.tmp`);
    const handle = await guarded(g, "copy.openTmp", [tmp], () => fs.open(tmp, "wx"));
    try {
      try {
        await guarded(g, "copy.writeTmp", [tmp], () => handle.writeFile(bytes));
      } finally {
        await handle.close();
      }
      if (overwrite) {
        await guarded(g, "copy.rename", [tmp, dstAbs], () => fs.rename(tmp, dstAbs)).catch((e) => {
          throw collision(e, dst, ["EISDIR"]);
        });
        return;
      }
      try {
        await guarded(g, "copy.link", [tmp, dstAbs], () => fs.link(tmp, dstAbs));
      } catch (e) {
        if (!refusesHardLinks(e)) throw collision(e, dst, ["EEXIST"]);
        warnNoHardLinks(deps, slug);
        if ((await lstatDestination(dstAbs, dst)) !== null) throw new AlreadyExistsError(dst);
        await guarded(g, "copy.rename", [tmp, dstAbs], () => fs.rename(tmp, dstAbs));
        return;
      }
    } catch (e) {
      await removeOwnTemp(g, tmp);
      throw e;
    }
    try {
      await guarded(g, "copy.unlinkTmp", [tmp], () => fs.unlink(tmp));
    } catch (e) {
      deps.logger?.warn("copy published but could not remove its temp file", {
        vault: slug,
        path: dst,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  });
  const dropOk = dstSt !== null ? await tryDrop(deps, slug, dst) : true;
  const r = await tryReindexResult(deps, slug, dst);
  return {
    path: src,
    destination: dst,
    type: "file",
    overwritten: dstSt !== null,
    indexed: dropOk && r.ok && r.indexed,
    files: 1,
    skipped: 0,
  };
}

async function removeOwnTemp(g: GuardContext, tmp: string): Promise<void> {
  await guarded(g, "copy.unlinkTmp", [tmp], () => fs.unlink(tmp)).catch(() => undefined);
}

async function createStaging(
  g: GuardContext,
  pair: Pair,
  staging: string,
  created: string[],
): Promise<string[]> {
  try {
    await guarded(g, "copy.mkdirStaging", [staging], () => fs.mkdir(staging));
    return created;
  } catch (e) {
    if (errnoOf(e) !== "ENOENT") throw e;
  }
  return withPathLock(pathLockKey(g.root, pair.dst), async () => {
    const again = await ensureParents(g, pair.dstAbs, pair.dst);
    try {
      await guarded(g, "copy.mkdirStaging", [staging], () => fs.mkdir(staging));
    } catch (e) {
      await removeCreatedParents(g, again);
      throw e;
    }
    return [...new Set([...created, ...again])].sort((a, b) => a.length - b.length);
  });
}

async function copyFolder(
  deps: VaultServiceDeps,
  slug: string,
  g: GuardContext,
  pair: Pair,
  createdParents: string[],
): Promise<CopyPathResult> {
  const { src, dst, dstAbs } = pair;
  const uuid = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
  const stagingAbs = join(dirname(dstAbs), `.${basename(dstAbs)}.${uuid()}.copy`);
  let created: string[];
  try {
    created = await createStaging(g, pair, stagingAbs, createdParents);
  } catch (e) {
    await removeCreatedParents(g, createdParents);
    throw e;
  }
  const staging = createdStagingRoot(stagingAbs);
  let skipped = 0;
  const copied: string[] = [];
  try {
    const walk = walkVaultEntries(g.root, src, undefined, {
      onSkip: () => skipped++,
      onReadError: failListing,
    });
    for await (const ent of walk) {
      const target = join(stagingAbs, ent.rel.slice(src.length + 1));
      await atStep(g, "copy.entry", [join(g.root, ent.rel), target]);
      if (ent.type === "folder") {
        await stagingInterior(staging, target, () => fs.mkdir(target));
        continue;
      }
      let bytes: Uint8Array;
      try {
        ({ bytes } = await guardedRead(g.root, ent.rel));
      } catch (e) {
        if (e instanceof DocNotFoundError) continue;
        throw e;
      }
      await stagingInterior(staging, target, () => fs.writeFile(target, bytes, { flag: "wx" }));
      copied.push(`${dst}${ent.rel.slice(src.length)}`);
    }
    await withPathLock(pathLockKey(g.root, dst), async () => {
      if ((await lstatDestination(dstAbs, dst)) !== null) throw new AlreadyExistsError(dst);
      try {
        await guarded(g, "copy.renameStaging", [stagingAbs, dstAbs], () =>
          fs.rename(stagingAbs, dstAbs),
        );
      } catch (e) {
        throw collision(e, dst, ["ENOTEMPTY", "EEXIST", "ENOTDIR"]);
      }
    });
  } catch (e) {
    await guarded(g, "copy.rmStaging", [stagingAbs], () =>
      fs.rm(stagingAbs, { recursive: true, force: false }),
    ).catch((rmErr) => {
      deps.logger?.warn("folder copy failed and could not remove its staging folder", {
        vault: slug,
        path: dst,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    });
    await removeCreatedParents(g, created);
    throw e;
  } finally {
    releaseStagingRoot(staging);
  }
  const outcomes = await mapLimit(copied, REINDEX_CONCURRENCY, (p) =>
    reindexLocked(deps, slug, g.root, p),
  );
  return {
    path: src,
    destination: dst,
    type: "folder",
    overwritten: false,
    indexed: outcomes.every((o) => o.ok) && outcomes.some((o) => o.indexed),
    files: copied.length,
    skipped,
  };
}
