import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

const MAX_LINKS = 40;

export function chosenModelDir(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

interface Budget {
  links: number;
}

function walk(base: string, path: string, budget: Budget): string {
  let current = isAbsolute(path) ? sep : base;
  for (const part of path.split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(next).isSymbolicLink();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      current = next;
      continue;
    }
    if (!isLink) {
      current = next;
      continue;
    }
    budget.links += 1;
    if (budget.links > MAX_LINKS) throw new Error(`more than ${MAX_LINKS} links`);
    current = walk(current, readlinkSync(next), budget);
  }
  return current;
}

export function resolvedPath(path: string): string {
  return walk(realpathSync(process.cwd()), path, { links: 0 });
}

function contains(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

interface ModelDirGuard {
  readonly repo: string;
  readonly home: string;
}

type ModelDirCheck =
  | { readonly path: string; readonly problem: null }
  | { readonly path: null; readonly problem: string };

function refused(problem: string): ModelDirCheck {
  return { path: null, problem };
}

export function checkModelDir(dir: string, guard: ModelDirGuard): ModelDirCheck {
  let target: string;
  try {
    target = resolvedPath(dir);
  } catch (error) {
    return refused(
      `${dir} cannot be resolved: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const repo = resolvedPath(guard.repo);
  const home = resolvedPath(guard.home);
  if (target === dirname(target)) return refused(`${target} is the filesystem root`);
  if (contains(repo, target)) return refused(`${target} is the repository or inside it`);
  if (contains(target, repo)) return refused(`${target} contains the repository`);
  if (contains(target, home)) return refused(`${target} is your home directory or contains it`);
  return { path: target, problem: null };
}

export function modelDirProblem(dir: string, guard: ModelDirGuard): string | null {
  return checkModelDir(dir, guard).problem;
}
