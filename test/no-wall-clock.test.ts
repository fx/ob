import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { astGrep } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const RULE = join(ROOT, "rules", "no-wall-clock.yml");

interface Finding {
  readonly file: string;
  readonly range: { readonly start: { readonly line: number } };
}

function scan(files: Record<string, string>): { code: number; hits: string[] } {
  const dir = tempDir("no-wall-clock");
  for (const [rel, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), source);
  }
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", ...Object.keys(files)], dir);
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    hits: findings.map((f) => `${f.file}:${f.range.start.line + 1}`).sort(),
  };
}

const SOURCE = [
  "export const a = Date.now();",
  "export const b = deps.now ?? Date.now;",
  "export const c = performance.now();",
  "export const d = new Date(mtimeMs).toISOString();",
  "",
].join("\n");

test("reports Date.now in src/obsidian and accepts the monotonic clock and timestamps", () => {
  const result = scan({ "src/obsidian/child.ts": SOURCE });
  expect(result.hits).toEqual(["src/obsidian/child.ts:1", "src/obsidian/child.ts:2"]);
  expect(result.code).not.toBe(0);
});

test("Date.now outside src/obsidian is not its concern", () => {
  const result = scan({ "src/log.ts": SOURCE, "test/obsidian/child.test.ts": SOURCE });
  expect(result.hits).toEqual([]);
  expect(result.code).toBe(0);
});

test("the supervisor's own sources are clean", () => {
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", "src"], ROOT);
  expect(JSON.parse(r.stdout.toString())).toEqual([]);
  expect(r.exitCode).toBe(0);
});
