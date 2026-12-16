import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AST_GREP = join(ROOT, "node_modules", ".bin", "ast-grep");
const RULE = join(ROOT, "no-undefined-cast.yml");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Finding {
  readonly range: { readonly start: { readonly line: number } };
}

function scan(name: string, source: string): { code: number; lines: number[] } {
  const dir = mkdtempSync(join(tmpdir(), "no-undefined-cast-"));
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
  "export const a = undefined as unknown as string;",
  "export const b = { w: undefined as unknown as Promise<void> };",
  "export const c = (undefined as unknown) as Map<string, number>;",
  "export const d = (x: unknown) => x as unknown as number;",
  "export const e = undefined as string | undefined;",
  "export const f: string | undefined = undefined;",
  "",
].join("\n");

for (const name of ["sample.ts", "sample.tsx"]) {
  test(`${name}: reports undefined cast through unknown, accepts other casts`, () => {
    const result = scan(name, SOURCE);
    expect(result.lines).toEqual([1, 2, 3]);
    expect(result.code).not.toBe(0);
  });
}

test("a file without the cast passes", () => {
  const result = scan("clean.ts", SOURCE.split("\n").slice(3).join("\n"));
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});
