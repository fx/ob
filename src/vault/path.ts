import { promises as fs } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { InvalidPathError, assertSafeRelativePath } from "../errors.ts";

export { InvalidPathError } from "../errors.ts";

function toPosixRelative(absRoot: string, absPath: string): string {
  return relative(absRoot, absPath).split(sep).join("/");
}

declare const vaultPathBrand: unique symbol;

export type VaultPath = string & { readonly [vaultPathBrand]: true };

export function vaultPath(path: string): VaultPath {
  const lead = path.startsWith("/") ? "/" : "";
  const segments = path.split("/").filter((seg) => seg !== "" && seg !== ".");
  return `${lead}${segments.join("/")}` as VaultPath;
}

export function isCanonicalPath(path: string): boolean {
  return path !== "" && !path.startsWith("/") && vaultPath(path) === path;
}

export function safeJoin(root: string, rel: VaultPath): string {
  assertSafeRelativePath(rel);
  return resolve(root, rel);
}

export async function assertNotSymlinkEscape(
  absPath: string,
  root: string,
  reportFrom: string = root,
): Promise<void> {
  const absRoot = resolve(root);
  const reported = toPosixRelative(resolve(reportFrom), absPath);
  let current = absPath;
  while (current.length >= absRoot.length && current !== absRoot) {
    let stat: import("node:fs").Stats;
    try {
      stat = await fs.lstat(current);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        current = dirname(current);
        continue;
      }
      if (err.code === "ENOTDIR") {
        throw new InvalidPathError(reported, "path traverses a non-directory");
      }
      if (err.code === "ENAMETOOLONG") {
        throw new InvalidPathError(reported, "name too long");
      }
      throw e;
    }
    if (stat.isSymbolicLink()) {
      throw new InvalidPathError(reported, "path traverses a symbolic link");
    }
    current = dirname(current);
  }
}

export type DirectoryCheck =
  | { readonly kind: "dir"; readonly stat: import("node:fs").Stats }
  | { readonly kind: "skip" }
  | { readonly kind: "error"; readonly error: unknown };

export async function checkContainedDirectory(
  absDir: string,
  root: string,
  reportFrom: string = root,
): Promise<DirectoryCheck> {
  const absRoot = resolve(root);
  const dir = resolve(absDir);
  let leaf: import("node:fs").Stats | null = null;
  for (let current = dir; current !== absRoot; current = dirname(current)) {
    if (current.length < absRoot.length) {
      return { kind: "error", error: new InvalidPathError(absDir, "not under the root") };
    }
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(current);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { kind: "skip" };
      return { kind: "error", error: e };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      if (current === dir) return { kind: "skip" };
      return {
        kind: "error",
        error: new InvalidPathError(
          toPosixRelative(resolve(reportFrom), dir),
          "path traverses a symbolic link or non-directory",
        ),
      };
    }
    leaf ??= st;
  }
  return leaf === null ? { kind: "skip" } : { kind: "dir", stat: leaf };
}
