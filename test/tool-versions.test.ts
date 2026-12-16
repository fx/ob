import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

type Tool = "bun" | "node" | "obsidian-headless" | "mise";

interface Copy {
  readonly where: string;
  readonly tool: Tool;
  readonly version: string;
}

interface Sources {
  readonly mise: string;
  readonly dockerfile: string;
  readonly packageJson: string;
  readonly workflows: Readonly<Record<string, string>>;
}

interface Step {
  readonly uses?: unknown;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly run?: unknown;
}

const DOCKER_ARGS: Readonly<Record<string, Tool>> = {
  OBSIDIAN_HEADLESS_VERSION: "obsidian-headless",
};

const BASE_IMAGES: Readonly<Record<string, Tool>> = {
  node: "node",
  "oven/bun": "bun",
};

const EXACT = /^\d+\.\d+\.\d+$/;

function miseConfig(text: string): { minVersion: unknown; tools: Record<string, unknown> } {
  const parsed = Bun.TOML.parse(text) as { min_version?: unknown; tools?: Record<string, unknown> };
  return { minVersion: parsed.min_version, tools: parsed.tools ?? {} };
}

function recorded(text: string): Record<Tool, string> {
  const { minVersion, tools } = miseConfig(text);
  return {
    bun: String(tools.bun),
    node: String(tools.node),
    "obsidian-headless": String(tools["npm:obsidian-headless"]),
    mise: String(minVersion),
  };
}

function steps(text: string): { job: string; step: Step }[] {
  const parsed = Bun.YAML.parse(text) as { jobs?: Record<string, { steps?: Step[] }> };
  return Object.entries(parsed.jobs ?? {}).flatMap(([job, body]) =>
    (body.steps ?? []).map((step) => ({ job, step })),
  );
}

function action(step: Step): string {
  return typeof step.uses === "string" ? (step.uses.split("@")[0] ?? "") : "";
}

const RUNS_BUN = /\bbunx?\s/;
const RUNS_NODE_SCRIPTS = /\b(?:bun run|bunx|npx)\b|(?:^|\s)node\s/m;

function installsBun(step: Step): boolean {
  return action(step) === "jdx/mise-action";
}

function installsNode(step: Step): boolean {
  if (action(step) !== "jdx/mise-action") return false;
  const args = step.with?.install_args;
  if (args === undefined) return true;
  return String(args)
    .split(/\s+/)
    .some((tool) => tool.split("@")[0] === "node");
}

function jobs(workflows: Readonly<Record<string, string>>): { job: string; steps: Step[] }[] {
  return Object.entries(workflows).flatMap(([name, text]) => {
    const byJob = new Map<string, Step[]>();
    for (const { job, step } of steps(text)) byJob.set(job, [...(byJob.get(job) ?? []), step]);
    return [...byJob].map(([job, jobSteps]) => ({ job: `${name} ${job}`, steps: jobSteps }));
  });
}

function runs(jobSteps: readonly Step[], pattern: RegExp): boolean {
  return jobSteps.some((step) => typeof step.run === "string" && pattern.test(step.run));
}

function jobsWithout(
  workflows: Readonly<Record<string, string>>,
  pattern: RegExp,
  installs: (step: Step) => boolean,
): string[] {
  return jobs(workflows)
    .filter(({ steps: jobSteps }) => runs(jobSteps, pattern) && !jobSteps.some(installs))
    .map(({ job }) => job);
}

function jobsWithoutNode(workflows: Readonly<Record<string, string>>): string[] {
  return jobsWithout(workflows, RUNS_NODE_SCRIPTS, installsNode);
}

function jobsWithoutMise(workflows: Readonly<Record<string, string>>): string[] {
  return jobsWithout(workflows, RUNS_BUN, installsBun);
}

function copies(sources: Sources): Copy[] {
  const docker = [...sources.dockerfile.matchAll(/^ARG (\w+)=(\S+)$/gm)].flatMap((m) => {
    const tool = DOCKER_ARGS[m[1] ?? ""];
    return tool ? [{ where: `Dockerfile ARG ${m[1]}`, tool, version: m[2] ?? "" }] : [];
  });
  const bases = [
    ...sources.dockerfile.matchAll(
      /^FROM (\S+?):(\d+\.\d+\.\d+)\S*@sha256:[0-9a-f]{64} AS (\S+)$/gm,
    ),
  ].flatMap((m) => {
    const tool = BASE_IMAGES[m[1] ?? ""];
    return tool ? [{ where: `Dockerfile FROM ${m[1]} AS ${m[3]}`, tool, version: m[2] ?? "" }] : [];
  });
  const engines = (JSON.parse(sources.packageJson) as { engines?: { bun?: unknown } }).engines;
  const pkg: Copy = {
    where: "package.json engines.bun",
    tool: "bun",
    version: String(engines?.bun),
  };
  const workflows = Object.entries(sources.workflows).flatMap(([name, text]) =>
    steps(text).flatMap(({ job, step }) => {
      const found: Copy[] = [];
      if (action(step) === "jdx/mise-action") {
        const version = String(step.with?.version);
        found.push({ where: `${name} ${job} jdx/mise-action`, tool: "mise", version });
      }
      if (typeof step.run === "string") {
        for (const m of step.run.matchAll(/obsidian-headless@([\w.-]+)/g)) {
          found.push({
            where: `${name} ${job} run`,
            tool: "obsidian-headless",
            version: m[1] ?? "",
          });
        }
      }
      return found;
    }),
  );
  return [...docker, ...bases, pkg, ...workflows];
}

function mismatches(sources: Sources): Copy[] {
  const want = recorded(sources.mise);
  return copies(sources).filter((c) => c.version !== want[c.tool]);
}

function repo(): Sources {
  const workflows: Record<string, string> = {};
  for (const name of readdirSync(WORKFLOWS)) {
    workflows[name] = readFileSync(join(WORKFLOWS, name), "utf8");
  }
  return {
    mise: readFileSync(join(ROOT, "mise.toml"), "utf8"),
    dockerfile: readFileSync(join(ROOT, "Dockerfile"), "utf8"),
    packageJson: readFileSync(join(ROOT, "package.json"), "utf8"),
    workflows,
  };
}

describe("tool versions", () => {
  test("mise.toml records every tool CI runs, each at an exact version", () => {
    const { minVersion, tools } = miseConfig(repo().mise);
    expect(Object.keys(tools).sort()).toEqual(
      [
        "actionlint",
        "bun",
        "hadolint",
        "lychee",
        "node",
        "npm:obsidian-headless",
        "shellcheck",
        "zizmor",
      ].sort(),
    );
    const loose = Object.entries({ ...tools, min_version: minVersion }).filter(
      ([, version]) => typeof version !== "string" || !EXACT.test(version),
    );
    expect(loose).toEqual([]);
  });

  test("every copy of the Bun, Node, obsidian-headless and mise versions equals mise.toml", () => {
    const sources = repo();
    const where = copies(sources).map((c) => c.where);
    expect(where).toEqual(
      expect.arrayContaining([
        "Dockerfile FROM node AS node-tools",
        "Dockerfile FROM oven/bun AS bun-deps",
        "Dockerfile FROM oven/bun AS runtime",
        "Dockerfile ARG OBSIDIAN_HEADLESS_VERSION",
        "package.json engines.bun",
        "ci.yml static jdx/mise-action",
      ]),
    );
    expect(mismatches(sources)).toEqual([]);
  });

  test("workflows install Bun and Node through mise, never through a setup action of their own", () => {
    const { workflows } = repo();
    const own = Object.entries(workflows).flatMap(([name, text]) =>
      steps(text)
        .filter(({ step }) => ["oven-sh/setup-bun", "actions/setup-node"].includes(action(step)))
        .map(({ job, step }) => `${name} ${job} ${action(step)}`),
    );
    expect(own).toEqual([]);
    expect(
      jobs(workflows).filter(({ steps: jobSteps }) => runs(jobSteps, RUNS_BUN)).length,
    ).toBeGreaterThan(0);
    expect(jobsWithoutMise(workflows)).toEqual([]);
  });

  test("every job that runs Bun has a mise step of its own, whatever the other jobs of its workflow do", () => {
    const workflow = (second: string): string =>
      [
        "jobs:",
        "  first:",
        "    steps:",
        "      - uses: jdx/mise-action@v5",
        "      - run: bun install --frozen-lockfile",
        "  second:",
        "    steps:",
        second,
        "      - run: bun test --no-env-file",
      ].join("\n");
    expect(
      jobsWithoutMise({
        "one.yml": workflow("      - uses: actions/checkout@v4"),
        "both.yml": workflow("      - uses: jdx/mise-action@v5"),
      }),
    ).toEqual(["one.yml second"]);
  });

  test("a job that runs package scripts installs Node through mise, so their node shebangs use the pinned Node", () => {
    expect(jobsWithoutNode(repo().workflows)).toEqual([]);
    const step = (body: string): string =>
      ["jobs:", "  build:", "    steps:", body, "      - run: bun run build"].join("\n");
    expect(
      jobsWithoutNode({
        "bare.yml": step(
          "      - uses: jdx/mise-action@v5\n        with:\n          install_args: bun",
        ),
        "node.yml": step(
          "      - uses: jdx/mise-action@v5\n        with:\n          install_args: bun node",
        ),
        "all.yml": step("      - uses: jdx/mise-action@v5"),
        "tests.yml": ["jobs:", "  t:", "    steps:", "      - run: bun test --no-env-file"].join(
          "\n",
        ),
        "split.yml": [
          "jobs:",
          "  setup:",
          "    steps:",
          "      - uses: jdx/mise-action@v5",
          "        with:",
          "          install_args: bun node",
          "  build:",
          "    steps:",
          "      - uses: jdx/mise-action@v5",
          "        with:",
          "          install_args: bun",
          "      - run: bun run build",
        ].join("\n"),
      }),
    ).toEqual(["bare.yml build", "split.yml build"]);
  });

  test("a copy that drifts from mise.toml is reported by where it is", () => {
    const sources = repo();
    const drifted: Sources = {
      mise: sources.mise,
      dockerfile: sources.dockerfile.replace(/^FROM node:[\d.]+-/m, "FROM node:0.0.1-"),
      packageJson: JSON.stringify({ engines: { bun: ">=1.1.0" } }),
      workflows: {
        "x.yml": [
          "jobs:",
          "  build:",
          "    steps:",
          "      - uses: jdx/mise-action@v5",
          "      - run: npm install -g obsidian-headless@0.0.1",
        ].join("\n"),
      },
    };
    expect(mismatches(drifted).map((c) => `${c.where}=${c.version}`)).toEqual([
      "Dockerfile FROM node AS node-tools=0.0.1",
      "package.json engines.bun=>=1.1.0",
      "x.yml build jdx/mise-action=undefined",
      "x.yml build run=0.0.1",
    ]);
  });
});
