import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMMIT_FILE_CAP,
  COMPARE_FILE_CAP,
  capped,
  changedFiles,
  classify,
  decide,
  fresh,
  freshFromCommits,
  freshFromCompare,
  LEFT_OUT,
  type Need,
  SITE_INPUTS,
  SITE_PREFIX,
  STALE,
  TITLE,
} from "./ci.ts";

const PROJECT_CODE = /\bbunx?\b|\bnode\b|\bnpm\b|\bmake\b/;

const CI_SCRIPT = join(import.meta.dir, "ci.ts");

const WORKFLOWS = join(import.meta.dir, "..", ".github", "workflows");

interface Step {
  readonly id?: string;
  readonly if?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly uses?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly run?: string;
  readonly shell?: string;
  readonly "working-directory"?: string;
}

interface Job {
  readonly needs?: string | string[];
  readonly if?: string;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly "timeout-minutes"?: number;
  readonly concurrency?: Readonly<Record<string, unknown>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly steps?: Step[];
}

interface Workflow {
  readonly on: Readonly<Record<string, Readonly<Record<string, unknown>> | null>>;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly concurrency?: Readonly<Record<string, unknown>>;
  readonly defaults?: { readonly run?: { readonly shell?: string } };
  readonly jobs: Readonly<Record<string, Job>>;
}

const ci = Bun.YAML.parse(readFileSync(join(WORKFLOWS, "ci.yml"), "utf8")) as Workflow;

function job(name: string): Job {
  const found = ci.jobs[name];
  if (found === undefined) throw new Error(`ci.yml has no job ${name}`);
  return found;
}

function deploySiteProgram(): string {
  const run = job("deploy-site").steps?.find((s) => s.id === "recheck")?.run ?? "";
  const match = /decision=\$\(jq -r '([^']*)' "\$compare"\)/.exec(run);
  if (match?.[1] === undefined) throw new Error("deploy-site has no jq program");
  return match[1];
}

function needsOf(j: Job): string[] {
  if (j.needs === undefined) return [];
  return typeof j.needs === "string" ? [j.needs] : j.needs;
}

function topLevelTerms(expr: string, op: "&&" | "||"): string[] {
  const terms: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "'") quoted = !quoted;
    if (quoted) continue;
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && expr.startsWith(op, i)) {
      terms.push(expr.slice(start, i).trim());
      start = i + op.length;
      i += op.length - 1;
    }
  }
  terms.push(expr.slice(start).trim());
  return terms;
}

function unwrap(expr: string): string {
  const trimmed = expr.trim();
  return trimmed.startsWith("${{") && trimmed.endsWith("}}")
    ? trimmed.slice(3, -2).trim()
    : trimmed;
}

const ok = (outputs?: Record<string, string>): Need =>
  outputs === undefined ? { result: "success" } : { result: "success", outputs };
const skipped: Need = { result: "skipped" };

function allRan(code = "true", site = "true"): Record<string, Need> {
  return {
    changes: ok({ code, site }),
    static: ok(),
    title: ok(),
    test: ok(),
    coverage: ok(),
    image: ok(),
    site: ok(),
  };
}

describe("changes", () => {
  test("only docs/, top-level Markdown and site/ leave the code jobs out", () => {
    expect(classify(["docs/specs/architecture/index.md", "README.md", "CHANGELOG.md"])).toEqual({
      code: false,
      site: false,
    });
    expect(classify(["site/src/App.tsx"])).toEqual({ code: false, site: true });
    expect(classify(["docs/index.md", "site/index.html"])).toEqual({ code: false, site: true });
    expect(classify([""])).toEqual({ code: false, site: false });
  });

  test("a rename listed as both its paths, as git diff --no-renames prints it, counts both", () => {
    expect(classify(["docs/retired.ts", "src/retired.ts"])).toEqual({ code: true, site: false });
    expect(classify(["docs/old.html", "site/old.html"])).toEqual({ code: false, site: true });
    expect(classify(["docs/new.ts", "src/new.ts"])).toEqual({ code: true, site: false });
  });

  test("the changes job lists a rename as a deletion and an addition, NUL-separated", () => {
    const run = job("changes").steps?.find((s) => s.id === "list")?.run ?? "";
    const diff = run.indexOf('git diff --no-renames --name-only -z "$range" > "$changed"; then');
    const classified = run.indexOf('bun --no-env-file test/ci.ts changes < "$changed"', diff);
    const otherwise = run.indexOf("else", classified);
    const all = run.indexOf("bun --no-env-file test/ci.ts changes --all", otherwise);
    expect(run).toContain('if [ -n "$range" ] && git diff');
    expect(diff).toBeGreaterThan(-1);
    expect(classified).toBeGreaterThan(diff);
    expect(otherwise).toBeGreaterThan(classified);
    expect(all).toBeGreaterThan(otherwise);
    const diffs = Object.values(ci.jobs).flatMap((j) =>
      (j.steps ?? []).flatMap((s) =>
        typeof s.run === "string" ? [...s.run.matchAll(/git (?:diff|log|show)[^\n|;)>]*/g)] : [],
      ),
    );
    expect(diffs.length).toBeGreaterThan(0);
    expect(
      diffs.map((m) => m[0]).filter((cmd) => !cmd.includes("--no-renames") || !cmd.includes(" -z")),
    ).toEqual([]);
  });

  test("paths arrive NUL-separated and unquoted, whatever bytes they hold", () => {
    expect(changedFiles("site/caf\u00e9.md\0")).toEqual(["site/caf\u00e9.md"]);
    expect(classify(changedFiles("site/caf\u00e9.md\0"))).toEqual({ code: false, site: true });
    expect(changedFiles("src/a\nb.ts\0docs/x.md\0")).toEqual(["src/a\nb.ts", "docs/x.md"]);
    expect(changedFiles("")).toEqual([]);
    expect(classify(changedFiles(""))).toEqual({ code: false, site: false });
  });

  test("the changes command reads the NUL-separated list: an empty diff selects nothing", async () => {
    const run = async (stdin: string, ...args: string[]): Promise<string> => {
      const proc = Bun.spawn([process.execPath, "--no-env-file", CI_SCRIPT, "changes", ...args], {
        stdin: new TextEncoder().encode(stdin),
        stdout: "pipe",
        env: {},
      });
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return out;
    };
    expect(await run("site/caf\u00e9.md\0")).toBe("code=false\nsite=true\n");
    expect(await run("docs/r\u00e9sum\u00e9.md\0src/x.ts\0")).toBe("code=true\nsite=false\n");
    expect(await run("")).toBe("code=false\nsite=false\n");
    expect(await run("", "--all")).toBe("code=true\nsite=true\n");
  });

  test("the workflow and mise.toml feed the site job as well as the code jobs", () => {
    expect(SITE_INPUTS).toEqual([".github/workflows/ci.yml", "mise.toml"]);
    for (const file of SITE_INPUTS) expect(classify([file])).toEqual({ code: true, site: true });
    expect(classify([".github/workflows/mutation.yml"])).toEqual({ code: true, site: false });
  });

  test("everything the image build reads is code", () => {
    const dockerignore = readFileSync(join(import.meta.dir, "..", ".dockerignore"), "utf8");
    const kept = dockerignore
      .split("\n")
      .filter((line) => line.startsWith("!"))
      .map((line) => line.slice(1));
    expect(kept.length).toBeGreaterThan(0);
    for (const file of [
      ...kept,
      "Dockerfile",
      ".dockerignore",
      "mise.toml",
      ".github/workflows/ci.yml",
    ]) {
      expect(classify([file]).code).toBe(true);
    }
    expect(classify(["src/server.ts"]).code).toBe(true);
  });

  test("the site job reads nothing outside site/ but the workflow and mise.toml", () => {
    const steps = job("site").steps ?? [];
    const runs = steps.filter((s) => s.run !== undefined);
    expect(runs.length).toBeGreaterThan(0);
    for (const s of runs) expect(s["working-directory"]).toBe("site");
    expect(steps.flatMap((s) => (s.uses === undefined ? [] : [s.uses.split("@")[0]]))).toEqual([
      "actions/checkout",
      "jdx/mise-action",
      "actions/upload-pages-artifact",
    ]);
  });

  test("anything else is code, Markdown below the top level included", () => {
    expect(classify(["test/fixtures/vault/note.md"])).toEqual({ code: true, site: false });
    expect(classify([".gitignore"])).toEqual({ code: true, site: false });
    expect(classify(["Dockerfile", "site/x.ts"])).toEqual({ code: true, site: true });
    expect(classify(["docs.md/x"])).toEqual({ code: true, site: false });
  });
});

describe("title", () => {
  test("a Conventional Commit title passes", () => {
    for (const title of [
      "feat: add search",
      "fix(api): clamp limit to 100",
      "feat!: drop the token bootstrap",
      "ci(pages): build the site without the mise cache",
      "chore(main): release 1.6.0",
    ]) {
      expect(TITLE.test(title), title).toBe(true);
    }
  });

  test("anything else fails", () => {
    for (const title of [
      "Add search",
      "feat add search",
      "feat:add search",
      "feature: add search",
      "fix(): empty scope",
      "feat: ",
      "",
    ]) {
      expect(TITLE.test(title), title).toBe(false);
    }
  });
});

describe("gate decision table", () => {
  test("every job succeeded: passes", () => {
    expect(decide(allRan(), "pull_request")).toEqual([]);
  });

  test("a job failed: fails and names it", () => {
    expect(decide({ ...allRan(), test: { result: "failure" } }, "pull_request")).toEqual([
      "test: failure",
    ]);
  });

  test("a job was cancelled: fails and names it", () => {
    expect(decide({ ...allRan(), image: { result: "cancelled" } }, "push")).toEqual([
      "image: cancelled",
    ]);
  });

  test("jobs left out by rule: a docs-only pull request passes", () => {
    const needs = {
      ...allRan("false", "false"),
      test: skipped,
      coverage: skipped,
      image: skipped,
      site: skipped,
    };
    expect(decide(needs, "pull_request")).toEqual([]);
  });

  test("the title job is left out by rule on a push, and required on a pull request", () => {
    expect(decide({ ...allRan(), title: skipped }, "push")).toEqual([]);
    expect(decide({ ...allRan(), title: skipped }, "pull_request")).toEqual([
      "title: left out, but its rule requires it",
    ]);
  });

  test("a job left out for any other reason fails", () => {
    expect(decide({ ...allRan(), test: skipped, coverage: skipped }, "push")).toEqual([
      "test: left out, but its rule requires it",
      "coverage: left out, but its rule requires it",
    ]);
    expect(decide({ ...allRan("true", "false"), site: ok(), static: skipped }, "push")).toEqual([
      "static: left out, but its rule requires it",
    ]);
  });

  test("a failed changes job requires every job, so the ones it held back fail too", () => {
    const needs = {
      changes: { result: "failure" },
      static: ok(),
      title: ok(),
      test: skipped,
      coverage: skipped,
      image: skipped,
      site: skipped,
    };
    expect(decide(needs, "pull_request")).toEqual([
      "changes: failure",
      "test: left out, but its rule requires it",
      "coverage: left out, but its rule requires it",
      "image: left out, but its rule requires it",
      "site: left out, but its rule requires it",
    ]);
  });

  test("a job that never reported, or that the table does not know, fails", () => {
    const { image: _image, ...rest } = allRan();
    expect(decide(rest, "push")).toEqual(["image: never reported"]);
    expect(decide({ ...allRan(), extra: ok() }, "push")).toEqual([
      "extra: no rule in the gate's table",
    ]);
  });
});

describe("freshness on main", () => {
  test("commit A, then a docs-only commit B: A still moves :main and deploys the site", () => {
    expect(fresh(["docs/specs/architecture/index.md", "README.md"])).toEqual({
      image: true,
      site: true,
    });
  });

  test("commit A, then a site-only commit B: A moves :main, and B's run deploys the site", () => {
    expect(fresh(["site/src/App.tsx"])).toEqual({ image: true, site: false });
  });

  test("commit A, then a code commit C: C's run moves :main, and A still deploys the site", () => {
    expect(fresh(["src/server.ts"])).toEqual({ image: false, site: true });
    expect(fresh(["docs/index.md", "Dockerfile"])).toEqual({ image: false, site: true });
  });

  test("A at the tip of main: nothing newer, so A moves :main and deploys", () => {
    expect(fresh([""])).toEqual({ image: true, site: true });
    expect(fresh([])).toEqual({ image: true, site: true });
  });
});

describe("freshness from the compare API", () => {
  const ahead = (...filenames: string[]) => ({
    status: "ahead",
    files: filenames.map((filename) => ({ filename })),
  });

  test("main is still at the commit: current", () => {
    expect(freshFromCompare({ status: "identical", files: [] })).toEqual({
      image: true,
      site: true,
    });
  });

  test("main moved on: the newer files decide, with the classifier changes uses", () => {
    expect(freshFromCompare(ahead("README.md", "docs/index.md"))).toEqual({
      image: true,
      site: true,
    });
    expect(freshFromCompare(ahead("site/index.html"))).toEqual({ image: true, site: false });
    expect(freshFromCompare(ahead("src/server.ts"))).toEqual({ image: false, site: true });
  });

  test("a rename counts both its paths, so moving code or site files away still counts", () => {
    const renamed = (previous: string, filename: string) => ({
      status: "ahead",
      files: [{ filename, previous_filename: previous, status: "renamed" }],
    });
    expect(freshFromCompare(renamed("src/retired.ts", "docs/retired.ts"))).toEqual({
      image: false,
      site: true,
    });
    expect(freshFromCompare(renamed("site/old.html", "docs/old.html"))).toEqual({
      image: true,
      site: false,
    });
    expect(freshFromCompare(renamed("docs/new.ts", "src/new.ts"))).toEqual({
      image: false,
      site: true,
    });
    expect(
      freshFromCompare({
        status: "ahead",
        files: [{ filename: "docs/x.md", previous_filename: 7 }],
      }),
    ).toEqual(STALE);
  });

  test("main no longer contains the commit, or the answer is incomplete or malformed: stale", () => {
    expect(freshFromCompare({ status: "behind", files: [] })).toEqual(STALE);
    expect(freshFromCompare({ status: "diverged", files: [] })).toEqual(STALE);
    expect(freshFromCompare({})).toEqual(STALE);
    expect(freshFromCompare({ status: "ahead" })).toEqual(STALE);
    expect(freshFromCompare({ status: "ahead", files: [{ filename: 3 }] })).toEqual(STALE);
    const capped = Array.from({ length: COMPARE_FILE_CAP }, (_, i) => `docs/${i}.md`);
    expect(freshFromCompare(ahead(...capped))).toEqual(STALE);
    expect(freshFromCompare(ahead(...capped.slice(1)))).toEqual({ image: true, site: true });
  });

  test("the file list is checked before the status decides, identical included", () => {
    expect(freshFromCompare({ status: "identical" })).toEqual(STALE);
    expect(freshFromCompare({ status: "identical", files: null })).toEqual(STALE);
    expect(freshFromCompare({ status: "identical", files: [{ filename: 3 }] })).toEqual(STALE);
    expect(freshFromCompare({ status: "identical", files: [{ filename: "docs/x.md" }] })).toEqual(
      STALE,
    );
    expect(freshFromCompare({ status: "ahead", files: {} })).toEqual(STALE);
    expect(freshFromCompare({ status: "ahead", files: [null] })).toEqual(STALE);
    expect(freshFromCompare({ status: "ahead", files: ["docs/x.md"] })).toEqual(STALE);
    expect(
      freshFromCompare({
        status: "ahead",
        files: [{ filename: "docs/x.md", previous_filename: null }],
      }),
    ).toEqual(STALE);
    expect(freshFromCompare(null)).toEqual(STALE);
    expect(freshFromCompare([])).toEqual(STALE);
    expect(freshFromCompare("identical")).toEqual(STALE);
  });
});

describe("freshness from each commit, when the compare answer hits its cap", () => {
  const sha = (n: number) => n.toString(16).padStart(40, "0");
  const atCap = {
    status: "ahead",
    total_commits: 2,
    commits: [{ sha: sha(1) }],
    files: Array.from({ length: COMPARE_FILE_CAP }, (_, i) => ({ filename: `docs/${i}.md` })),
  };
  const commit = (n: number, ...files: unknown[]) =>
    JSON.stringify({ requested: sha(n), sha: sha(n), parents: 1, files });
  const lines = (...commits: string[]) => `${commits.join("\n")}\n`;
  const docs = commit(1, { filename: "docs/a.md" });

  test("only a well-formed ahead answer with a full file list counts as capped", () => {
    expect(capped(atCap)).toBe(true);
    expect(capped({ ...atCap, files: atCap.files.slice(1) })).toBe(false);
    expect(capped({ ...atCap, status: "behind" })).toBe(false);
    expect(capped({ ...atCap, status: "identical" })).toBe(false);
    expect(capped({ ...atCap, status: undefined })).toBe(false);
    expect(capped({ ...atCap, files: [...atCap.files.slice(1), { filename: 3 }] })).toBe(false);
    expect(capped({ ...atCap, files: [...atCap.files.slice(1), null] })).toBe(false);
    expect(capped({ ...atCap, files: [...atCap.files.slice(1), ["docs/x.md"]] })).toBe(false);
    expect(
      capped({
        ...atCap,
        files: [...atCap.files.slice(1), { filename: "a", previous_filename: 1 }],
      }),
    ).toBe(false);
    expect(capped({ status: "ahead" })).toBe(false);
    expect(capped(null)).toBe(false);
    expect(capped([atCap])).toBe(false);
  });

  test("the union of every commit's files decides", () => {
    expect(freshFromCommits(atCap, lines(docs, commit(2, { filename: "README.md" })))).toEqual({
      image: true,
      site: true,
    });
    expect(freshFromCommits(atCap, lines(docs, commit(2, { filename: "site/a.html" })))).toEqual({
      image: true,
      site: false,
    });
    expect(
      freshFromCommits(
        atCap,
        lines(docs, commit(2, { filename: "docs/b.ts", previous_filename: "src/b.ts" })),
      ),
    ).toEqual({ image: false, site: true });
  });

  test("a malformed capped answer is stale, whatever the commits say", () => {
    const two = lines(docs, commit(2, { filename: "docs/b.md" }));
    const bad = (answer: unknown) => expect(freshFromCommits(answer, two)).toEqual(STALE);
    bad({ ...atCap, files: [...atCap.files.slice(1), { filename: 3 }] });
    bad({ ...atCap, files: [...atCap.files.slice(1), null] });
    bad({ ...atCap, files: atCap.files.slice(1) });
    bad({ ...atCap, status: "diverged" });
    bad({ ...atCap, status: "identical" });
    bad({ ...atCap, total_commits: "2" });
    bad({ ...atCap, total_commits: 0 });
    bad({ ...atCap, total_commits: -2 });
    bad({ ...atCap, total_commits: 2.5 });
    bad({ ...atCap, total_commits: undefined });
    bad({ ...atCap, commits: undefined });
    bad({ ...atCap, commits: [{ sha: "short" }] });
    bad({ ...atCap, commits: [{}] });
    bad({ ...atCap, commits: [{ sha: sha(1) }, { sha: sha(2) }, { sha: sha(3) }] });
    bad({ ...atCap, commits: [{ sha: sha(9) }] });
    bad(null);
    bad([atCap]);
  });

  test("a missing, extra, repeated, foreign, merge, truncated or malformed commit is stale", () => {
    const bad = (text: string) => expect(freshFromCommits(atCap, text)).toEqual(STALE);
    bad(lines(docs));
    bad(lines(docs, commit(2), commit(3)));
    bad(lines(docs, docs));
    bad(lines(commit(2), commit(3)));
    bad(lines(docs, JSON.stringify({ requested: sha(2), sha: sha(3), parents: 1, files: [] })));
    bad(lines(docs, JSON.stringify({ sha: sha(2), parents: 1, files: [] })));
    bad(lines(docs, JSON.stringify({ requested: "x", sha: "x", parents: 1, files: [] })));
    bad(lines(docs, JSON.stringify({ requested: sha(2), sha: sha(2), parents: 2, files: [] })));
    const full = Array.from({ length: COMMIT_FILE_CAP }, (_, i) => ({ filename: `docs/${i}.md` }));
    bad(lines(docs, commit(2, ...full)));
    expect(freshFromCommits(atCap, lines(docs, commit(2, ...full.slice(1))))).toEqual({
      image: true,
      site: true,
    });
    bad(lines(docs, "{"));
    bad(lines(docs, "null"));
    bad(lines(docs, commit(2, { filename: 3 })));
    bad(lines(docs, JSON.stringify({ requested: sha(2), sha: sha(2), parents: 1 })));
  });
});

describe("ci.yml", () => {
  test("is the only workflow besides the scheduled mutation and convergence runs", () => {
    expect(readdirSync(WORKFLOWS).sort()).toEqual(["ci.yml", "convergence.yml", "mutation.yml"]);
  });

  test("runs on every pull request, every push to main and every v* tag, with no path filter", () => {
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push"]);
    expect(ci.on.pull_request).toEqual({ types: ["opened", "synchronize", "reopened", "edited"] });
    expect(ci.on.push).toEqual({ branches: ["main"], tags: ["v*"] });
  });

  test("cancels a superseded pull request run, and no other", () => {
    expect(String(ci.concurrency?.group)).toContain("github.event.pull_request.number");
    expect(String(ci.concurrency?.group)).toContain("github.run_id");
    expect(ci.concurrency?.["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });

  test("has exactly the jobs of the design, each with a time limit", () => {
    expect(Object.keys(ci.jobs).sort()).toEqual(
      [
        "changes",
        "static",
        "title",
        "test",
        "coverage",
        "image",
        "site",
        "gate",
        "publish",
        "release",
        "deploy-site",
      ].sort(),
    );
    const untimed = Object.entries(ci.jobs)
      .filter(([, j]) => typeof j["timeout-minutes"] !== "number")
      .map(([name]) => name);
    expect(untimed).toEqual([]);
  });

  test("gate stands for every job its table names, and runs whatever they did", () => {
    expect(needsOf(job("gate")).sort()).toEqual(Object.keys(LEFT_OUT).sort());
    expect(job("gate").if).toBe("always()");
  });

  test("each job is left out under exactly the rule the gate's table holds", () => {
    expect(job("changes").if).toBeUndefined();
    expect(job("static").if).toBeUndefined();
    expect(job("title").if).toBe("github.event_name == 'pull_request'");
    expect(job("test").if).toBe("needs.changes.outputs.code == 'true'");
    expect(job("image").if).toBe("needs.changes.outputs.code == 'true'");
    expect(job("site").if).toBe("needs.changes.outputs.site == 'true'");
    expect(needsOf(job("coverage"))).toEqual(["test"]);
    expect(job("coverage").if).toBe("${{ !cancelled() && needs.test.result != 'skipped' }}");
  });

  test("publish, release and deploy-site do not run on a push whose gate failed", () => {
    for (const name of ["publish", "release", "deploy-site"]) {
      const j = job(name);
      expect(needsOf(j), name).toContain("gate");
      const expr = unwrap(j.if ?? "");
      expect(topLevelTerms(expr, "||"), name).toHaveLength(1);
      expect(topLevelTerms(expr, "&&"), name).toContain("needs.gate.result == 'success'");
      expect(expr, name).not.toMatch(/\b(?:always|failure|cancelled)\s*\(/);
    }
    expect(topLevelTerms(unwrap(job("publish").if ?? ""), "&&")).toContain(
      "needs.image.result == 'success'",
    );
    expect(topLevelTerms(unwrap(job("deploy-site").if ?? ""), "&&")).toEqual(
      expect.arrayContaining(["needs.site.result == 'success'", "github.ref == 'refs/heads/main'"]),
    );
    expect(topLevelTerms(unwrap(job("release").if ?? ""), "&&")).toContain(
      "github.ref == 'refs/heads/main'",
    );
  });

  test("each write permission belongs to one job, and the workflow grants none by default", () => {
    expect(ci.permissions).toEqual({});
    const holders = (scope: string, level: string): string[] =>
      Object.entries(ci.jobs)
        .filter(([, j]) => j.permissions?.[scope] === level)
        .map(([name]) => name)
        .sort();
    expect(holders("packages", "write")).toEqual(["publish"]);
    expect(holders("contents", "write")).toEqual(["release"]);
    expect(holders("pages", "write")).toEqual(["deploy-site"]);
    expect(holders("id-token", "write")).toEqual(["coverage", "deploy-site"]);
  });

  test("jobs that can write packages, deploy or obtain an id-token run no project code, but publish's recheck", () => {
    for (const name of ["publish", "deploy-site", "coverage", "release"]) {
      const runners = (job(name).steps ?? []).filter(
        (s) => typeof s.run === "string" && PROJECT_CODE.test(s.run),
      );
      expect(
        runners.map((s) => s.id),
        name,
      ).toEqual(name === "publish" ? ["fresh"] : []);
    }
  });

  test("publish's recheck runs with no token in reach", () => {
    const steps = job("publish").steps ?? [];
    const fresh = steps.find((s) => s.id === "fresh");
    expect(fresh?.env).toBeUndefined();
    expect(fresh?.run).not.toContain("${{");
    for (const s of steps) {
      const env = Object.values(s.env ?? {}).join(" ");
      if (/github\.token|secrets\./.test(env)) {
        expect(PROJECT_CODE.test(s.run ?? ""), s.id ?? s.run).toBe(false);
      }
      const run = s.run ?? "";
      const login = run.indexOf("docker login");
      if (login > -1) {
        expect(run.indexOf("trap 'docker logout ghcr.io' EXIT"), run).toBeGreaterThan(login);
      }
    }
    expect(steps.filter((s) => s.uses?.startsWith("docker/login-action@") === true)).toEqual([]);
  });

  test("every checkout leaves no credentials behind", () => {
    const persisting = Object.entries(ci.jobs).flatMap(([name, j]) =>
      (j.steps ?? [])
        .filter((s) => s.uses?.startsWith("actions/checkout@") === true)
        .filter((s) => s.with?.["persist-credentials"] !== false)
        .map(() => name),
    );
    expect(persisting).toEqual([]);
  });

  test("the jobs whose output is published take nothing from a cache into it", () => {
    for (const name of ["image", "site", "publish", "deploy-site"]) {
      for (const s of job(name).steps ?? []) {
        const action = s.uses?.split("@")[0] ?? "";
        if (action === "jdx/mise-action") expect(s.with?.cache, name).toBe(false);
        expect(action, name).not.toBe("actions/cache");
        if (action === "actions/cache/restore") {
          expect(name).toBe("image");
          expect(s.with?.path).toBe("~/.cache/ob-models");
        }
        if (action === "docker/build-push-action") {
          expect(s.with?.["cache-from"], name).toBeUndefined();
          expect(s.with?.push, name).toBe(false);
        }
      }
    }
  });

  test("publish and deploy-site each run one at a time in a queue that keeps every pending run", () => {
    expect(job("publish").concurrency).toEqual({
      group: "publish-main",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(job("deploy-site").concurrency).toEqual({
      group: "pages",
      "cancel-in-progress": false,
      queue: "max",
    });
    const grouped = Object.entries(ci.jobs)
      .filter(([, j]) => j.concurrency !== undefined)
      .map(([name]) => name)
      .sort();
    expect(grouped).toEqual(["deploy-site", "publish"]);
  });

  test("release creates a release only in the run of the commit that merged the release pull request", () => {
    const steps = job("release").steps ?? [];
    const please = steps.flatMap((s, i) =>
      s.uses?.startsWith("googleapis/release-please-action@") === true ? [i] : [],
    );
    expect(please).toHaveLength(2);
    const [releases = -1, pulls = -1] = please;
    const kind = steps.findIndex((s) => s.id === "kind");
    expect(kind).toBe(releases - 1);
    expect(steps[kind]?.env?.SHA).toBe("${{ github.sha }}");
    expect(steps[kind]?.run).toContain('gh api "repos/$REPO/commits/$SHA/pulls"');
    expect(steps[kind]?.run).toContain('index($2, "release-please--") == 1');
    expect(steps[kind]?.run).toContain("$1 == repo");
    expect(steps[releases]?.if).toBe("steps.kind.outputs.release == 'true'");
    expect(steps[releases]?.with?.["skip-github-pull-request"]).toBe(true);
    expect(steps[releases]?.with?.["skip-github-release"]).toBeUndefined();
    expect(pulls).toBeGreaterThan(releases);
    expect(steps[pulls]?.if).toBeUndefined();
    expect(steps[pulls]?.with?.["skip-github-release"]).toBe(true);
  });

  test("every run step has pipefail in effect, so a failure inside a pipeline fails its step", () => {
    expect(ci.defaults?.run?.shell).toBe("bash");
    for (const [name, j] of Object.entries(ci.jobs)) {
      expect(j.defaults, name).toBeUndefined();
      for (const s of j.steps ?? []) {
        if (s.run !== undefined) expect(s.shell, `${name}: ${s.run}`).toBeUndefined();
      }
    }
  });

  test("gate only decides from its table, and leaves freshness to the jobs that act", () => {
    const j = job("gate");
    expect(j.outputs).toBeUndefined();
    expect((j.steps ?? []).filter((s) => s.run?.includes("gh api") === true)).toEqual([]);
  });

  test("no step reads main from the checkout, whose origin/main is the run's own commit on a push", () => {
    const readers = Object.entries(ci.jobs).flatMap(([name, j]) =>
      (j.steps ?? [])
        .filter((s) => typeof s.run === "string" && /origin\/main|refs\/remotes/.test(s.run))
        .map(() => name),
    );
    expect(readers).toEqual([]);
  });

  test("publish pushes its own tags first, then decides about :main again just before pushing it", () => {
    const steps = job("publish").steps ?? [];
    const at = (find: (s: Step) => boolean): number => steps.findIndex(find);
    const others = at((s) => s.run?.includes('"" | *:main) continue ;;') === true);
    const checkout = at((s) => s.uses?.startsWith("actions/checkout@") === true);
    const compare = at((s) => s.id === "compare");
    const fresh = at((s) => s.id === "fresh");
    const main = at((s) => s.env?.MAIN_CURRENT !== undefined);
    expect(others).toBeGreaterThan(-1);
    expect(checkout).toBeGreaterThan(others);
    expect(compare).toBeGreaterThan(checkout);
    expect(fresh).toBe(compare + 1);
    expect(main).toBe(fresh + 1);
    for (const i of [checkout, compare, fresh, main]) {
      expect(steps[i]?.if).toBe("github.ref == 'refs/heads/main'");
    }
    const fetch = steps[compare]?.run ?? "";
    const tip = fetch.indexOf('tip=$(gh api "repos/$REPO/git/ref/heads/main" --jq .object.sha)');
    const checked = fetch.indexOf('if ! [[ "$tip" =~ ^[0-9a-f]{40}$ ]]; then');
    const answer = fetch.indexOf(
      'gh api "repos/$REPO/compare/$SHA...$tip" > "$RUNNER_TEMP/compare.json"',
    );
    const empty = fetch.indexOf(': > "$RUNNER_TEMP/commits.jsonl"');
    const atCap = fetch.indexOf(
      `jq -e '(.files | type) == "array" and (.files | length) >= ${COMPARE_FILE_CAP}'`,
    );
    const shas = fetch.indexOf(
      "gh api --paginate \"repos/$REPO/compare/$SHA...$tip?per_page=100\" --jq '.commits[].sha'",
    );
    const each = fetch.indexOf('gh api --paginate "repos/$REPO/commits/$commit?per_page=100"');
    const shape = fetch.indexOf(
      'jq -cs --arg requested "$commit" \'{requested: $requested, sha: .[0].sha, parents: (.[0].parents | length), files: [.[].files[]]}\' >> "$RUNNER_TEMP/commits.jsonl"',
    );
    expect(tip).toBeGreaterThan(-1);
    expect(checked).toBeGreaterThan(tip);
    expect(fetch.indexOf("exit 1", checked)).toBeLessThan(answer);
    expect(answer).toBeGreaterThan(checked);
    expect(empty).toBeGreaterThan(answer);
    expect(fetch).not.toContain("...main");
    expect(fetch.match(/heads\/main/g)).toEqual(["heads/main"]);
    expect(atCap).toBeGreaterThan(empty);
    expect(shas).toBeGreaterThan(atCap);
    expect(each).toBeGreaterThan(shas);
    expect(shape).toBeGreaterThan(each);
    expect(steps[compare]?.env?.SHA).toBe("${{ github.sha }}");
    expect(steps[fresh]?.run).toContain(
      'current=$(bun --no-env-file test/ci.ts fresh "$RUNNER_TEMP/commits.jsonl" < "$RUNNER_TEMP/compare.json")',
    );
    expect(steps[main]?.env?.MAIN_CURRENT).toBe("${{ steps.fresh.outputs.image_current }}");
    const run = steps[main]?.run ?? "";
    const check = run.indexOf('case "$MAIN_CURRENT" in');
    const current = run.indexOf("true) ;;", check);
    const skip = run.indexOf("false)", current);
    const done = run.indexOf("exit 0", skip);
    const missing = run.indexOf("*)", done);
    const fail = run.indexOf("exit 1", missing);
    const login = run.indexOf("docker login");
    const pushAt = run.indexOf('docker push "$tag"');
    expect(check).toBeGreaterThan(-1);
    expect(current).toBeGreaterThan(check);
    expect(skip).toBeGreaterThan(current);
    expect(done).toBeGreaterThan(skip);
    expect(missing).toBeGreaterThan(done);
    expect(fail).toBeGreaterThan(missing);
    expect(login).toBeGreaterThan(fail);
    expect(pushAt).toBeGreaterThan(login);
    expect(run.slice(login)).toContain("*:main)");
  });

  test("deploy-site asks the API again just before deploying, and skips when the site is stale", () => {
    const j = job("deploy-site");
    const steps = j.steps ?? [];
    expect(steps.map((s) => s.id)).toEqual(["recheck", "deployment"]);
    expect(steps.map((s) => s.uses?.split("@")[0])).toEqual([undefined, "actions/deploy-pages"]);
    const recheck = steps[0];
    expect(recheck?.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      REPO: "${{ github.repository }}",
      SHA: "${{ github.sha }}",
    });
    const run = recheck?.run ?? "";
    const ask = run.indexOf('gh api "repos/$REPO/compare/$SHA...main" > "$compare"');
    const decide = run.indexOf("decision=$(jq -r '");
    const current = run.indexOf('current) echo "current=true" >> "$GITHUB_OUTPUT" ;;');
    const stale = run.indexOf('echo "current=false" >> "$GITHUB_OUTPUT"');
    const other = run.indexOf("*)", stale);
    expect(ask).toBeGreaterThan(-1);
    expect(decide).toBeGreaterThan(ask);
    expect(current).toBeGreaterThan(decide);
    expect(stale).toBeGreaterThan(current);
    expect(run.indexOf("exit 1", other)).toBeGreaterThan(other);
    const cap = run.indexOf("capped)", stale);
    expect(cap).toBeGreaterThan(stale);
    expect(run.indexOf("exit 1", cap)).toBeLessThan(other);
    expect(run.indexOf("exit 1", cap)).toBeGreaterThan(cap);
    expect(steps[1]?.if).toBe("steps.recheck.outputs.current == 'true'");
  });

  test("deploy-site's jq program names exactly the site inputs classify uses", () => {
    const program = deploySiteProgram();
    const site = /any\(\$paths\[\]; ([^\n]*)\) then "stale"/.exec(program)?.[1] ?? "";
    expect(site).not.toBe("");
    expect([...program.matchAll(/startswith\(/g)]).toHaveLength(1);
    expect([...site.matchAll(/startswith\("([^"]*)"\)/g)].map((m) => m[1])).toEqual([SITE_PREFIX]);
    expect([...site.matchAll(/\. == "([^"]*)"/g)].map((m) => m[1])).toEqual([...SITE_INPUTS]);
    expect(site.replace(/startswith\("[^"]*"\)|\. == "[^"]*"| or /g, "")).toBe("");
    expect(program).toContain(`elif $count >= ${COMPARE_FILE_CAP} then "capped"`);
  });

  test("deploy-site's jq program decides as freshFromCompare does for the site, and reports the cap", () => {
    const jq = Bun.which("jq", { PATH: "/usr/bin:/usr/local/bin:/bin:/opt/homebrew/bin" });
    if (jq === null) throw new Error("this test runs deploy-site's program with jq; install jq");
    const program = deploySiteProgram();
    const ahead = (...files: unknown[]) => ({ status: "ahead", files });
    const full = Array.from({ length: COMPARE_FILE_CAP }, (_, i) => ({
      filename: `docs/${i}.md`,
    }));
    const answers: unknown[] = [
      { status: "identical", files: [] },
      { status: "identical" },
      { status: "identical", files: [{ filename: "docs/x.md" }] },
      ahead({ filename: "docs/x.md" }, { filename: "README.md" }),
      ahead({ filename: "src/server.ts" }),
      ahead({ filename: "site/index.html" }),
      ahead({ filename: ".github/workflows/ci.yml" }),
      ahead({ filename: "mise.toml" }),
      ahead({ filename: ".github/workflows/mutation.yml" }),
      ahead({ filename: "docs/old.html", previous_filename: "site/old.html" }),
      ahead({ filename: "src/new.ts", previous_filename: "docs/new.ts" }),
      ahead({ filename: "docs/x.md", previous_filename: null }),
      ahead({ filename: "docs/x.md", previous_filename: 7 }),
      ahead({ filename: 3 }),
      ahead(null),
      ahead("docs/x.md"),
      ahead(),
      { status: "ahead" },
      { status: "ahead", files: {} },
      { status: "behind", files: [] },
      { status: "diverged", files: [] },
      {},
      null,
      [],
      "identical",
      ahead(...full),
      ahead(...full.slice(1), { filename: 3 }),
      ahead(...full.slice(1), null),
      ahead(...full.slice(1), { filename: "site/a", previous_filename: null }),
      { status: "identical", files: full },
      { files: full },
      { status: "behind", files: full },
      ahead(...full.slice(1)),
    ];
    for (const answer of answers) {
      const result = Bun.spawnSync([jq, "-r", program], {
        stdin: new TextEncoder().encode(JSON.stringify(answer)),
        env: {},
      });
      expect(result.exitCode, JSON.stringify(answer)).toBe(0);
      const site = freshFromCompare(answer).site ? "current" : "stale";
      const expected = capped(answer) ? "capped" : site;
      expect(result.stdout.toString().trim(), JSON.stringify(answer)).toBe(expected);
    }
  });

  test("coverage uploads through OIDC, except from forks and Dependabot, which use the token their runs can read", () => {
    const upload = (job("coverage").steps ?? []).find((s) =>
      s.uses?.startsWith("codecov/codecov-action@"),
    );
    expect(upload?.with?.use_oidc).toBe(
      "${{ !github.event.pull_request || (github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]') }}",
    );
    expect(upload?.with?.token).toBe("${{ secrets.CODECOV_TOKEN }}");
    expect(upload?.with?.fail_ci_if_error).toBe(true);
  });

  test("release fails without its token and has no fallback", () => {
    const steps = job("release").steps ?? [];
    const please = steps.find((s) => s.uses?.startsWith("googleapis/release-please-action@"));
    expect(please?.with?.token).toBe("${{ secrets.RELEASE_PLEASE_TOKEN }}");
    expect(steps[0]?.run).toContain('if [ -z "$TOKEN" ]');
    expect(steps[0]?.run).toContain("exit 1");
  });
});
