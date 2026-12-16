import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { InvalidPathError } from "../errors.ts";
import { assertContained, guarded } from "./guarded.ts";
import type { GuardContext } from "./hooks.ts";

export class ParentVanishedError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function errnoOf(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

const NOT_A_FOLDER = "a parent of the destination is not a folder";

export async function ensureParents(
  g: GuardContext,
  dstAbs: string,
  dst: string,
): Promise<string[]> {
  const missing: string[] = [];
  for (let level = dirname(dstAbs); level.length > g.root.length; level = dirname(level)) {
    let st: import("node:fs").Stats;
    try {
      st = await fs.lstat(level);
    } catch (e) {
      if (errnoOf(e) === "ENOENT") {
        missing.unshift(level);
        continue;
      }
      if (errnoOf(e) === "ENOTDIR") throw new InvalidPathError(dst, NOT_A_FOLDER);
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new InvalidPathError(dst, NOT_A_FOLDER);
    break;
  }
  const created: string[] = [];
  try {
    for (const level of missing) {
      try {
        await guarded(g, "parents.mkdir", [level], () => fs.mkdir(level));
        created.push(level);
      } catch (e) {
        if (errnoOf(e) === "ENOENT") throw new ParentVanishedError(dst);
        if (errnoOf(e) !== "EEXIST") throw e;
        const st = await fs.lstat(level);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new InvalidPathError(dst, NOT_A_FOLDER);
      }
    }
    await assertContained(g, dirname(dstAbs)).catch((e: unknown) => {
      throw e instanceof InvalidPathError ? new InvalidPathError(dst, e.reason) : e;
    });
  } catch (e) {
    await removeCreatedParents(g, created);
    throw e;
  }
  return created;
}

export async function removeCreatedParents(
  g: GuardContext,
  created: readonly string[],
): Promise<void> {
  for (const level of [...created].reverse()) {
    try {
      await guarded(g, "parents.rmdir", [level], () => fs.rmdir(level));
    } catch (e) {
      if (errnoOf(e) === "ENOENT") continue;
      return;
    }
  }
}
