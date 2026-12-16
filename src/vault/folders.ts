import { promises as fs, type Stats } from "node:fs";
import { InvalidPathError } from "../errors.ts";
import { type VaultServiceDeps, guardContext, resolveVault } from "./files.ts";
import { guarded } from "./guarded.ts";
import { pathLockKey, withPathLock } from "./lock.ts";
import { errnoOf } from "./parents.ts";
import { assertNotSymlinkEscape, safeJoin } from "./path.ts";
import { lstatDestination, publishWithParents } from "./publish.ts";

export interface CreateFolderResult {
  readonly path: string;
  readonly mtimeMs: number;
  readonly created: boolean;
}

function canonicalFolderPath(path: string): string {
  return path.replace(/\/+$/, "");
}

const NOT_A_FOLDER = "path already exists as a file, not a directory";

function existingFolder(rel: string, st: Stats): CreateFolderResult {
  if (!st.isDirectory()) throw new InvalidPathError(rel, NOT_A_FOLDER);
  return { path: rel, mtimeMs: st.mtimeMs, created: false };
}

export async function createFolder(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
): Promise<CreateFolderResult> {
  const v = resolveVault(deps, slug);
  const rel = canonicalFolderPath(path);
  const abs = safeJoin(v.root, rel);
  await assertNotSymlinkEscape(abs, v.root);
  const g = guardContext(deps, slug);
  return withPathLock(pathLockKey(v.root, rel), async () => {
    await assertNotSymlinkEscape(abs, g.root);
    const existing = await lstatDestination(abs, rel);
    if (existing !== null) return existingFolder(rel, existing);
    try {
      await publishWithParents(g, abs, rel, async () => {
        await guarded(g, "folder.mkdir", [abs], () => fs.mkdir(abs));
      });
    } catch (e) {
      if (errnoOf(e) !== "EEXIST") throw e;
      return existingFolder(rel, (await lstatDestination(abs, rel)) as Stats);
    }
    const stat = (await lstatDestination(abs, rel)) as Stats;
    return { path: rel, mtimeMs: stat.mtimeMs, created: true };
  });
}
