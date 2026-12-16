import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function chosenModelDir(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
  }
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

interface ModelDirGuard {
  readonly repo: string;
  readonly home: string;
}

export function modelDirProblem(dir: string, guard: ModelDirGuard): string | null {
  const target = canonical(dir);
  const repo = canonical(guard.repo);
  const home = canonical(guard.home);
  if (target === dirname(target)) return `${target} is the filesystem root`;
  if (within(target, repo)) return `${target} is the repository or inside it`;
  if (within(repo, target)) return `${target} contains the repository`;
  if (within(home, target)) return `${target} is your home directory or contains it`;
  return null;
}
