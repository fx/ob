import { promises as fs, type Stats } from "node:fs";
import { InvalidPathError } from "../errors.ts";
import { assertContained, guardContext, guarded } from "./guarded.ts";
import { pathLockKey, withPathLock } from "./lock.ts";
import { errnoOf } from "./parents.ts";
import { safeJoin, vaultPath } from "./path.ts";
import { lstatDestination, publishWithParents } from "./publish.ts";
import { resolveVault, type VaultServiceDeps } from "./service.ts";

export interface CreateFolderResult {
  readonly path: string;
  readonly mtimeMs: number;
  readonly created: boolean;
}

const NOT_A_FOLDER = "path already exists as a file, not a directory";

const KEPT_VANISHING = "something kept appearing and vanishing at the path while it was created";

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
  const rel = vaultPath(path);
  const abs = safeJoin(v.root, rel);
  const g = guardContext(deps, slug);
  await assertContained(g, abs);
  return withPathLock(pathLockKey(v.root, rel), async () => {
    for (let attempt = 1; ; attempt++) {
      await assertContained(g, abs);
      const existing = await lstatDestination(abs, rel);
      if (existing !== null) return existingFolder(rel, existing);
      try {
        await publishWithParents(g, abs, rel, async () => {
          await guarded(g, "folder.mkdir", [abs], () => fs.mkdir(abs));
        });
      } catch (e) {
        if (errnoOf(e) !== "EEXIST") throw e;
        const raced = await lstatDestination(abs, rel);
        if (raced !== null) return existingFolder(rel, raced);
        if (attempt === 1) continue;
        throw new InvalidPathError(rel, KEPT_VANISHING);
      }
      const made = await lstatDestination(abs, rel);
      const mtimeMs = made === null ? (deps.now ?? Date.now)() : made.mtimeMs;
      return { path: rel, mtimeMs, created: true };
    }
  });
}
