import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AST_GREP = join(ROOT, "node_modules", ".bin", "ast-grep");
const RULE = join(ROOT, "fetch-signal.yml");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Finding {
  readonly range: { readonly start: { readonly line: number } };
}

function scanDir(dir: string): { code: number; lines: number[] } {
  const r = Bun.spawnSync([AST_GREP, "scan", "--rule", RULE, "--json=compact", dir], {
    cwd: dir,
  });
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    lines: findings.map((f) => f.range.start.line + 1).sort((a, b) => a - b),
  };
}

function scan(source: string): { code: number; lines: number[] } {
  const dir = mkdtempSync(join(tmpdir(), "fetch-signal-"));
  dirs.push(dir);
  writeFileSync(join(dir, "sample.ts"), source);
  return scanDir(dir);
}

test("reports a fetch without a signal, under any name, and accepts one with a signal", () => {
  const result = scan(
    [
      "export const a = (u: string) => fetch(u);",
      'export const b = (u: string) => fetch(u, { method: "POST" });',
      "export const c = (u: string, signal: AbortSignal) => fetch(u, { signal });",
      'export const d = (u: string, s: AbortSignal) => fetch(u, { method: "GET", signal: s });',
      "export const e = (fetchImpl: typeof fetch, u: string) => fetchImpl(u, {});",
      "export const f = (u: string, init: RequestInit) => globalThis.fetch(u, init);",
      "export const g = (deps: { fetch: typeof fetch }, u: string, s: AbortSignal) => deps.fetch(u, { signal: s });",
      "export const h = (o: { prefetch(): void }) => o.prefetch();",
      "export const i = (getDeps: () => { fetch: typeof fetch }, u: string) => getDeps().fetch(u, {});",
      "export const j = (getDeps: () => { fetch: typeof fetch }, u: string, signal: AbortSignal) => getDeps().fetch(u, { signal });",
      "export const k = (deps: { fetch: typeof fetch } | undefined, u: string) => deps?.fetch(u, {});",
      "export const l = (deps: { fetch: typeof fetch } | undefined, u: string, s: AbortSignal) => deps?.fetch(u, { signal: s });",
      "export const m = (deps: { fetchImpl?: typeof fetch }, u: string) => deps.fetchImpl?.(u);",
      "export const n = (deps: { fetchImpl?: typeof fetch }, u: string, signal: AbortSignal) => deps.fetchImpl?.(u, { signal });",
      'export const o = (u: string) => globalThis["fetch"](u, {});',
      'export const p = (u: string, signal: AbortSignal) => globalThis["fetch"](u, { signal });',
      "export const q = (deps: { fetch: typeof fetch }[], u: string) => deps[0]?.fetch(u);",
      "",
    ].join("\n"),
  );
  expect(result.lines).toEqual([1, 2, 5, 6, 9, 11, 13, 15, 17]);
  expect(result.code).not.toBe(0);
});

test("every fetch in src/ passes a signal", () => {
  const result = scanDir(join(ROOT, "src"));
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});
