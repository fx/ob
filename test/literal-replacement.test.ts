import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AST_GREP = join(ROOT, "node_modules", ".bin", "ast-grep");
const RULE = join(ROOT, "literal-replacement.yml");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Finding {
  readonly ruleId: string;
  readonly range: { readonly start: { readonly line: number } };
}

function scan(name: string, source: string): { code: number; lines: number[] } {
  const dir = mkdtempSync(join(tmpdir(), "literal-replacement-"));
  dirs.push(dir);
  writeFileSync(join(dir, name), source);
  const r = Bun.spawnSync(
    [process.execPath, AST_GREP, "scan", "--rule", RULE, "--json=compact", dir],
    {
      cwd: dir,
    },
  );
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    lines: findings.map((f) => f.range.start.line + 1).sort((a, b) => a - b),
  };
}

const SOURCE = [
  "export const a = (s: string, x: string, y: string) => s.replace(x, y);",
  "export const b = (s: string, x: string, y: string) => s.replaceAll(x, `<${y}>`);",
  'export const c = (s: string, x: string) => s.replace(x, "literal");',
  "export const d = (s: string, x: string, y: string) => s.replaceAll(x, () => y);",
  "export const e = (s: string, x: string) => s.replace(x, 'single');",
  "export const f = (s: string, x: string, y: string) => s.replace(x, function () { return y; });",
  "",
].join("\n");

for (const name of ["sample.ts", "sample.tsx", "sample.js"]) {
  test(`${name}: reports a variable and a template literal, accepts a string literal and a function`, () => {
    const source = name.endsWith(".js") ? SOURCE.replace(/: string/g, "") : SOURCE;
    const result = scan(name, source);
    expect(result.lines).toEqual([1, 2]);
    expect(result.code).not.toBe(0);
  });
}

test("a file with only string literal and function replacements passes", () => {
  const result = scan(
    "clean.ts",
    [
      'export const c = (s: string, x: string) => s.replace(x, "literal");',
      "export const d = (s: string, x: string, y: string) => s.replaceAll(x, () => y);",
      "",
    ].join("\n"),
  );
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});
