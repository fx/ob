import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");

function testRuns(text: string): string[] {
  const suites = [...text.matchAll(/(?:\bbun|\$bun\\?")\s+test(?=\s|$)([^&;|\n]*)/g)];
  const scripts = [...text.matchAll(/\bbun((?:\s+--[\w-]+)*)\s+test\/[\w./-]+\.ts/g)];
  return [...suites, ...scripts].map((m) => m[0]);
}

function sources(): Record<string, string> {
  const workflows = join(ROOT, ".github", "workflows");
  const files: Record<string, string> = {};
  for (const name of ["package.json", "stryker.config.json", "README.md"]) {
    files[name] = readFileSync(join(ROOT, name), "utf8");
  }
  for (const name of readdirSync(join(ROOT, "test"))) {
    if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      files[`test/${name}`] = readFileSync(join(ROOT, "test", name), "utf8");
    }
  }
  for (const name of readdirSync(workflows)) {
    files[`.github/workflows/${name}`] = readFileSync(join(workflows, name), "utf8");
  }
  return files;
}

test("every bun test run and every Bun parent of a test script skips .env: scripts, mutation config, workflows, README, usage lines", () => {
  const runs = Object.entries(sources()).flatMap(([file, text]) =>
    testRuns(text).map((run) => ({ file, run })),
  );
  expect(runs.length).toBeGreaterThanOrEqual(12);
  expect(runs.filter((r) => !r.run.includes("--no-env-file"))).toEqual([]);
});

test("the test script's flags keep a planted .env value out of the suite", async () => {
  const dir = tempDir("env-file");
  writeFileSync(join(dir, ".env"), "OB_PLANTED_ENV=from-dotenv\n");
  writeFileSync(
    join(dir, "planted.test.ts"),
    'import { expect, test } from "bun:test";\ntest("unseen", () => expect(process.env.OB_PLANTED_ENV).toBeUndefined());\n',
  );
  const script = (JSON.parse(sources()["package.json"] ?? "{}") as { scripts: { test: string } })
    .scripts.test;
  const flags = script.split(/\s+/).slice(2);
  const run = async (args: readonly string[]): Promise<number> => {
    const proc = Bun.spawn([process.execPath, "test", ...args, "./planted.test.ts"], {
      cwd: dir,
      env: { PATH: "/nonexistent", HOME: dir, TMPDIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return proc.exited;
  };
  expect(flags).toContain("--no-env-file");
  const [skipped, loaded] = await Promise.all([
    run(flags),
    run(flags.filter((f) => f !== "--no-env-file")),
  ]);
  expect(skipped).toBe(0);
  expect(loaded).not.toBe(0);
}, 30_000);

test("bun run does not hand .env to the script it runs, so the package.json wrappers need no flag", async () => {
  const dir = tempDir("env-run");
  writeFileSync(join(dir, ".env"), "OB_PLANTED_ENV=from-dotenv\n");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "planted", scripts: { show: 'echo "seen=$OB_PLANTED_ENV"' } }),
  );
  const proc = Bun.spawn([process.execPath, "run", "show"], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(out.trim()).toBe("seen=");
}, 30_000);
