import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { astGrep } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const RULE = join(ROOT, "rules", "fetch-signal.yml");

interface Finding {
  readonly range: { readonly start: { readonly line: number } };
}

function scanIn(root: string, path = "src"): { code: number; lines: number[] } {
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", path], root);
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    lines: findings.map((f) => f.range.start.line + 1).sort((a, b) => a - b),
  };
}

function scan(source: string, folder = "src"): { code: number; lines: number[] } {
  const dir = tempDir("fetch-signal");
  mkdirSync(join(dir, folder));
  writeFileSync(join(dir, folder, "sample.ts"), source);
  return scanIn(dir, folder);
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
  const result = scanIn(ROOT);
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});

test("a fetch outside src/ is not its concern", () => {
  expect(scan('export const r = fetch("x");', "test")).toEqual({ code: 0, lines: [] });
  expect(scan('export const r = fetch("x");')).toEqual({ code: 1, lines: [1] });
});
