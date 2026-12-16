import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { astGrep } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const RULE = join(ROOT, "rules", "no-raw-tempdir.yml");

function scan(source: string, file = "test/sample.test.ts"): { code: number; lines: number[] } {
  const dir = tempDir("no-raw-tempdir");
  mkdirSync(join(dir, "test", "helpers"), { recursive: true });
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, file), source);
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", "test", "src"], dir);
  const findings = JSON.parse(r.stdout.toString()) as {
    range: { start: { line: number } };
  }[];
  return {
    code: r.exitCode,
    lines: [...new Set(findings.map((f) => f.range.start.line + 1))].sort((a, b) => a - b),
  };
}

const RAW = [
  'import { mkdtempSync } from "node:fs";',
  'import { mkdtemp as make } from "node:fs/promises";',
  'const a = mkdtempSync(join(tmpdir(), "x-"));',
  'const b = await fs.mkdtemp(join(tmpdir(), "x-"));',
  'const c = fs["mkdtempSync"]("x-");',
  "const { mkdtempSync: m } = fs;",
];

const ALLOWED = ['const d = tempDir("x");', 'const e = tempDir("y", d);', ""];

test("reports every direct temporary directory and accepts tempDir", () => {
  const result = scan([...RAW, ...ALLOWED].join("\n"));
  expect(result.lines).toEqual(RAW.map((_s, i) => i + 1));
  expect(result.code).not.toBe(0);
});

test("the test tree outside the temp helper makes no directory of its own", () => {
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", "test"], ROOT);
  expect(JSON.parse(r.stdout.toString())).toEqual([]);
  expect(r.exitCode).toBe(0);
});

test("the helper itself and code outside test/ are not its concern", () => {
  expect(scan('const d = mkdtempSync("x-");', "test/helpers/tmp.ts")).toEqual({
    code: 0,
    lines: [],
  });
  expect(scan('const d = mkdtempSync("x-");', "src/sample.ts")).toEqual({ code: 0, lines: [] });
  expect(scan('const d = mkdtempSync("x-");', "test/helpers/other.ts")).toEqual({
    code: 1,
    lines: [1],
  });
});
