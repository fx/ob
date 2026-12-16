export interface Changes {
  readonly code: boolean;
  readonly site: boolean;
}

export const EVERYTHING: Changes = { code: true, site: true };

export const SITE_PREFIX = "site/";

export const SITE_INPUTS: readonly string[] = [".github/workflows/ci.yml", "mise.toml"];

export function classify(files: readonly string[]): Changes {
  let code = false;
  let site = false;
  for (const file of files) {
    if (file === "") continue;
    if (file.startsWith(SITE_PREFIX)) site = true;
    else if (SITE_INPUTS.includes(file)) {
      code = true;
      site = true;
    } else if (file.startsWith("docs/")) continue;
    else if (!file.includes("/") && file.endsWith(".md")) continue;
    else code = true;
  }
  return { code, site };
}

export function changedFiles(nulSeparated: string): string[] {
  return nulSeparated.split("\0").filter((file) => file !== "");
}

export interface Fresh {
  readonly image: boolean;
  readonly site: boolean;
}

export function fresh(newer: readonly string[]): Fresh {
  const changes = classify(newer);
  return { image: !changes.code, site: !changes.site };
}

export const STALE: Fresh = { image: false, site: false };

export const COMPARE_FILE_CAP = 300;

export const COMMIT_FILE_CAP = 3000;

function changedPaths(files: unknown, cap: number): string[] | null {
  if (!Array.isArray(files) || files.length >= cap) return null;
  const paths: string[] = [];
  for (const entry of files as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const file = entry as { readonly filename?: unknown; readonly previous_filename?: unknown };
    if (typeof file.filename !== "string") return null;
    paths.push(file.filename);
    if ("previous_filename" in file) {
      if (typeof file.previous_filename !== "string") return null;
      paths.push(file.previous_filename);
    }
  }
  return paths;
}

export function freshFromCompare(compare: unknown): Fresh {
  if (typeof compare !== "object" || compare === null) return STALE;
  const answer = compare as { readonly status?: unknown; readonly files?: unknown };
  const paths = changedPaths(answer.files, COMPARE_FILE_CAP);
  if (paths === null) return STALE;
  if (answer.status === "identical") return paths.length === 0 ? fresh([]) : STALE;
  if (answer.status !== "ahead") return STALE;
  return fresh(paths);
}

export function capped(compare: unknown): boolean {
  if (typeof compare !== "object" || compare === null) return false;
  const files = (compare as { readonly files?: unknown }).files;
  return Array.isArray(files) && files.length >= COMPARE_FILE_CAP;
}

function commitPaths(line: string): string[] | null {
  let commit: unknown;
  try {
    commit = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof commit !== "object" || commit === null) return null;
  const { parents, files } = commit as { readonly parents?: unknown; readonly files?: unknown };
  if (parents !== 1) return null;
  return changedPaths(files, COMMIT_FILE_CAP);
}

export function freshFromCommits(compare: unknown, commitLines: string): Fresh {
  if (typeof compare !== "object" || compare === null) return STALE;
  const answer = compare as { readonly status?: unknown; readonly total_commits?: unknown };
  if (answer.status !== "ahead") return STALE;
  const lines = commitLines.split("\n").filter((line) => line !== "");
  if (lines.length !== answer.total_commits) return STALE;
  const paths: string[] = [];
  for (const line of lines) {
    const changed = commitPaths(line);
    if (changed === null) return STALE;
    paths.push(...changed);
  }
  return fresh(paths);
}

export const TITLE =
  /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([\w./-]+\))?!?: \S.*$/;

export interface Need {
  readonly result?: string;
  readonly outputs?: Readonly<Record<string, string>>;
}

export interface Context {
  readonly event: string;
  readonly changes: Changes;
}

export const LEFT_OUT: Readonly<Record<string, (ctx: Context) => boolean>> = {
  changes: () => false,
  static: () => false,
  title: (ctx) => ctx.event !== "pull_request",
  test: (ctx) => !ctx.changes.code,
  coverage: (ctx) => !ctx.changes.code,
  image: (ctx) => !ctx.changes.code,
  site: (ctx) => !ctx.changes.site,
};

function changesOf(need: Need | undefined): Changes {
  return {
    code: need?.outputs?.code !== "false",
    site: need?.outputs?.site !== "false",
  };
}

export function decide(needs: Readonly<Record<string, Need>>, event: string): string[] {
  const ctx: Context = { event, changes: changesOf(needs.changes) };
  const problems: string[] = [];
  for (const job of Object.keys(needs)) {
    if (!(job in LEFT_OUT)) problems.push(`${job}: no rule in the gate's table`);
  }
  for (const [job, leftOut] of Object.entries(LEFT_OUT)) {
    const result = needs[job]?.result;
    if (result === "success") continue;
    if (result === "skipped" && leftOut(ctx)) continue;
    if (result === undefined) problems.push(`${job}: never reported`);
    else if (result === "skipped") problems.push(`${job}: left out, but its rule requires it`);
    else problems.push(`${job}: ${result}`);
  }
  return problems;
}

function outputLines(changes: Changes): string {
  return `code=${changes.code}\nsite=${changes.site}\n`;
}

async function main(args: readonly string[]): Promise<number> {
  const command = args[0];
  if (command === "changes") {
    const all = args[1] === "--all";
    const files = all ? [] : changedFiles(await Bun.stdin.text());
    process.stdout.write(outputLines(all ? EVERYTHING : classify(files)));
    return 0;
  }
  if (command === "fresh") {
    const compare: unknown = JSON.parse(await Bun.stdin.text());
    const commits = args[1];
    const current =
      commits !== undefined && capped(compare)
        ? freshFromCommits(compare, await Bun.file(commits).text())
        : freshFromCompare(compare);
    process.stdout.write(`image_current=${current.image}\nsite_current=${current.site}\n`);
    return 0;
  }
  if (command === "title") {
    const title = process.env.TITLE ?? "";
    if (TITLE.test(title)) return 0;
    process.stderr.write(`not a Conventional Commit title: ${JSON.stringify(title)}\n`);
    return 1;
  }
  if (command === "gate") {
    const needs = JSON.parse(process.env.NEEDS ?? "{}") as Record<string, Need>;
    const problems = decide(needs, process.env.EVENT_NAME ?? "");
    for (const [job, need] of Object.entries(needs)) {
      process.stdout.write(`${job}: ${need.result ?? "unknown"}\n`);
    }
    for (const problem of problems) process.stderr.write(`gate: ${problem}\n`);
    return problems.length === 0 ? 0 : 1;
  }
  process.stderr.write(
    "usage: bun --no-env-file test/ci.ts changes [--all] | fresh [commits.jsonl] | title | gate\n",
  );
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
