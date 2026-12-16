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
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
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

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Answer {
  readonly status: unknown;
  readonly count: number;
  readonly paths: readonly string[];
}

function readAnswer(compare: unknown): Answer | null {
  if (!isRecord(compare)) return null;
  const paths = changedPaths(compare.files, Number.POSITIVE_INFINITY);
  if (paths === null) return null;
  return { status: compare.status, count: (compare.files as unknown[]).length, paths };
}

export function freshFromCompare(compare: unknown): Fresh {
  const answer = readAnswer(compare);
  if (answer === null || answer.count >= COMPARE_FILE_CAP) return STALE;
  if (answer.status === "identical") return answer.count === 0 ? fresh([]) : STALE;
  if (answer.status !== "ahead") return STALE;
  return fresh(answer.paths);
}

export function capped(compare: unknown): boolean {
  const answer = readAnswer(compare);
  return answer !== null && answer.status === "ahead" && answer.count >= COMPARE_FILE_CAP;
}

const SHA = /^[0-9a-f]{40}$/;

interface Commit {
  readonly sha: string;
  readonly paths: readonly string[];
}

function readCommit(line: string): Commit | null {
  let commit: unknown;
  try {
    commit = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(commit)) return null;
  const { requested, sha, parents, files } = commit;
  if (typeof sha !== "string" || !SHA.test(sha) || requested !== sha) return null;
  if (parents !== 1) return null;
  const paths = changedPaths(files, COMMIT_FILE_CAP);
  return paths === null ? null : { sha, paths };
}

function listedShas(commits: unknown): string[] | null {
  if (!Array.isArray(commits)) return null;
  const shas: string[] = [];
  for (const commit of commits as unknown[]) {
    if (!isRecord(commit) || typeof commit.sha !== "string" || !SHA.test(commit.sha)) return null;
    shas.push(commit.sha);
  }
  return shas;
}

export function freshFromCommits(compare: unknown, commitLines: string): Fresh {
  if (!capped(compare) || !isRecord(compare)) return STALE;
  const total = compare.total_commits;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 1) return STALE;
  const listed = listedShas(compare.commits);
  if (listed === null || listed.length > total) return STALE;
  const lines = commitLines.split("\n").filter((line) => line !== "");
  if (lines.length !== total) return STALE;
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const line of lines) {
    const commit = readCommit(line);
    if (commit === null || seen.has(commit.sha)) return STALE;
    seen.add(commit.sha);
    paths.push(...commit.paths);
  }
  if (!listed.every((sha) => seen.has(sha))) return STALE;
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
