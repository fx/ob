import { promises as fs } from "node:fs";
import { InvalidPathError } from "../errors.ts";
import { type VaultServiceDeps, resolveVault } from "./files.ts";
import { assertNotSymlinkEscape, safeJoin } from "./path.ts";

export interface CreateFolderResult {
  readonly path: string;
  readonly mtimeMs: number;
  readonly created: boolean;
}

function canonicalFolderPath(path: string): string {
  return path.replace(/\/+$/, "");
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
  let existing: import("node:fs").Stats | null;
  try {
    existing = await fs.lstat(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") existing = null;
    else throw e;
  }
  if (existing !== null) {
    if (!existing.isDirectory()) {
      throw new InvalidPathError(rel, "path already exists as a file, not a directory");
    }
    return { path: rel, mtimeMs: existing.mtimeMs, created: false };
  }
  await fs.mkdir(abs, { recursive: true });
  const stat = await fs.stat(abs);
  return { path: rel, mtimeMs: stat.mtimeMs, created: true };
}
