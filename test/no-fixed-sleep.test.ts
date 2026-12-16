import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const AST_GREP = join(ROOT, "node_modules", ".bin", "ast-grep");
const RULE = join(ROOT, "no-fixed-sleep.yml");

interface Finding {
  readonly range: { readonly start: { readonly line: number } };
}

function scan(source: string): { code: number; lines: number[] } {
  const dir = tempDir("no-fixed-sleep");
  writeFileSync(join(dir, "sample.test.ts"), source);
  const r = Bun.spawnSync(
    [process.execPath, AST_GREP, "scan", "--rule", RULE, "--json=compact", dir],
    { cwd: dir },
  );
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    lines: findings.map((f) => f.range.start.line + 1).sort((a, b) => a - b),
  };
}

const SLEEPS = [
  'import { setTimeout as sleep } from "node:timers/promises";',
  'import * as timers from "timers/promises";',
  "await new Promise((r) => setTimeout(r, 20));",
  "setTimeout(() => undefined, 5, 1);",
  "setInterval(() => undefined, 10);",
  "await Bun.sleep(5);",
  "Bun.sleepSync(1);",
  'await import("node:timers/promises");',
];

const ALLOWED = [
  "setTimeout(() => undefined, 0);",
  "setTimeout(() => undefined);",
  "setImmediate(() => undefined);",
  "queueMicrotask(() => undefined);",
  "await waitFor(() => true);",
  "await quietPeriod(50);",
  "",
];

test("reports every fixed sleep and accepts a zero delay, a macrotask and the wait helpers", () => {
  const result = scan([...SLEEPS, ...ALLOWED].join("\n"));
  expect(result.lines).toEqual(SLEEPS.map((_s, i) => i + 1));
  expect(result.code).not.toBe(0);
});

test("a file that only waits on conditions passes", () => {
  const result = scan(ALLOWED.join("\n"));
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});

test("the test tree outside the wait helpers has no fixed sleep", () => {
  const files = Bun.spawnSync(
    [process.execPath, AST_GREP, "scan", "--rule", RULE, "--json=compact", "test"],
    { cwd: ROOT },
  );
  const findings = JSON.parse(files.stdout.toString()) as { file: string }[];
  expect([...new Set(findings.map((f) => f.file))]).toEqual(["test/helpers/wait.ts"]);
});
