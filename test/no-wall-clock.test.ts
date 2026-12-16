import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AST_GREP = join(ROOT, "node_modules", ".bin", "ast-grep");
const RULE = join(ROOT, "no-wall-clock.yml");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Finding {
  readonly file: string;
  readonly range: { readonly start: { readonly line: number } };
}

function scan(files: Record<string, string>): { code: number; hits: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "no-wall-clock-"));
  dirs.push(dir);
  for (const [rel, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), source);
  }
  const r = Bun.spawnSync(
    [AST_GREP, "scan", "--rule", RULE, "--json=compact", ...Object.keys(files)],
    {
      cwd: dir,
    },
  );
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
  const r = Bun.spawnSync(["bun", "run", "lint:clock"], { cwd: ROOT });
  expect(r.exitCode).toBe(0);
});
