import { expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");

function testRuns(text: string): string[] {
  return [...text.matchAll(/(?:\bbun|\$bun\\?")\s+test(?=\s|$)([^&;|\n]*)/g)].map((m) => m[0]);
}

function sources(): Record<string, string> {
  const workflows = join(ROOT, ".github", "workflows");
  const files: Record<string, string> = {
    "package.json": readFileSync(join(ROOT, "package.json"), "utf8"),
    "stryker.config.json": readFileSync(join(ROOT, "stryker.config.json"), "utf8"),
  };
  for (const name of readdirSync(workflows)) {
    files[`.github/workflows/${name}`] = readFileSync(join(workflows, name), "utf8");
  }
  return files;
}

test("every bun test run in the scripts, the mutation config and the workflows skips .env", () => {
  const runs = Object.entries(sources()).flatMap(([file, text]) =>
    testRuns(text).map((run) => ({ file, run })),
  );
  expect(runs.length).toBeGreaterThanOrEqual(5);
  expect(runs.filter((r) => !r.run.includes("--no-env-file"))).toEqual([]);
});

test("the test script's flags keep a planted .env value out of the suite", () => {
  const dir = tempDir("env-file");
  writeFileSync(join(dir, ".env"), "OB_PLANTED_ENV=from-dotenv\n");
  writeFileSync(
    join(dir, "planted.test.ts"),
    'import { expect, test } from "bun:test";\ntest("unseen", () => expect(process.env.OB_PLANTED_ENV).toBeUndefined());\n',
  );
  const script = (JSON.parse(sources()["package.json"] ?? "{}") as { scripts: { test: string } })
    .scripts.test;
  const flags = script.split(/\s+/).slice(2);
  const run = (args: readonly string[]) =>
    Bun.spawnSync([process.execPath, "test", ...args, "./planted.test.ts"], {
      cwd: dir,
      env: { PATH: "/nonexistent", TMPDIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode;
  expect(flags).toContain("--no-env-file");
  expect(run(flags)).toBe(0);
  expect(run(flags.filter((f) => f !== "--no-env-file"))).not.toBe(0);
});
