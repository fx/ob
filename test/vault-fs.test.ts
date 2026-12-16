import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const AST_GREP = join(ROOT, "node_modules", ".bin", "ast-grep");
const RULE = join(ROOT, "vault-fs.yml");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Finding {
  readonly ruleId: string;
  readonly file: string;
}

function scan(files: Record<string, string>): { code: number; findings: Finding[] } {
  const dir = mkdtempSync(join(tmpdir(), "vault-fs-"));
  dirs.push(dir);
  mkdirSync(join(dir, "src", "vault"), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(dir, "src", "vault", name), source);
  }
  const r = Bun.spawnSync(
    [process.execPath, AST_GREP, "scan", "--rule", RULE, "--json=compact", "src/vault"],
    {
      cwd: dir,
    },
  );
  return { code: r.exitCode, findings: JSON.parse(r.stdout.toString()) as Finding[] };
}

const HEAD = 'import { promises as fs } from "node:fs";\n';

const BYPASSES: Record<string, string> = {
  "unguarded-call.ts": `${HEAD}export const f = (p: string) => fs.unlink(p);\n`,
  "guard-names-another-path.ts": `${HEAD}export const f = (g: G, p: string, q: string) => guarded(g, "s", [p], () => fs.unlink(q));\n`,
  "rename-second-path-unnamed.ts": `${HEAD}export const f = (g: G, p: string, q: string) => guarded(g, "s", [p], () => fs.rename(p, q));\n`,
  "staging-names-another-path.ts": `${HEAD}export const f = (s: S, t: string, u: string) => stagingInterior(s, t, () => fs.mkdir(u));\n`,
  "second-call-in-guard.ts": `${HEAD}export const f = (g: G, p: string, q: string) => guarded(g, "s", [p], async () => { await fs.unlink(p); await fs.rmdir(q); });\n`,
  "operation-defined-outside.ts": `${HEAD}export const f = (g: G, p: string) => { const op = () => fs.unlink(p); return guarded(g, "s", [p], op); };\n`,
  "unguarded-handle-write.ts": `${HEAD}export const f = async (h: H, b: Uint8Array) => { await h.writeFile(b); };\n`,
  "aliased-import.ts": `import { promises as fsp } from "node:fs";\nexport const f = (p: string) => fsp.unlink(p);\n`,
  "promises-import.ts": `import { rm } from "node:fs/promises";\nexport const f = (p: string) => rm(p);\n`,
  "namespace-import.ts": `import * as nodefs from "node:fs";\nexport const f = (p: string) => nodefs.promises.unlink(p);\n`,
  "default-import.ts": `import nodefs from "fs";\nexport const f = (p: string) => nodefs.promises.unlink(p);\n`,
  "aliased-binding.ts": `${HEAD}const other = fs;\nexport const f = (p: string) => other.unlink(p);\n`,
  "computed-member.ts": `${HEAD}export const f = (p: string) => fs["unlink"](p);\n`,
  "passed-as-value.ts": `${HEAD}export const f = (ps: string[]) => Promise.all(ps.map(fs.unlink));\n`,
  "synchronous-call.ts": `import { rmSync } from "node:fs";\nexport const f = (p: string) => rmSync(p);\n`,
  "dynamic-import.ts": `export const f = async (p: string) => (await import("node:fs/promises")).unlink(p);\n`,
  "bun-write.ts": "export const f = (p: string, b: Uint8Array) => Bun.write(p, b);\n",
};

const LATER_CALLS: Record<string, string> = {
  "unguarded-call": `${HEAD}export const f = (g: G, p: string) => guarded(g, "s", [p], async () => { await fs.unlink(p); await fs.writeFile(p, "x"); });\n`,
  "unguarded-call-after-hook": `${HEAD}export const f = (g: G, p: string, h: () => Promise<void>) => guarded(g, "s", [p], async () => { await h(); return fs.open(p, "r"); });\n`,
  "unguarded-call-nested": `${HEAD}export const f = (g: G, p: string) => guarded(g, "s", [p], () => Promise.resolve().then(() => fs.unlink(p)));\n`,
  "unguarded-call-function-body": `${HEAD}export const f = (g: G, p: string) => guarded(g, "s", [p], async function () { return fs.unlink(p); });\n`,
  "unguarded-call-staging": `${HEAD}export const f = (s: S, t: string) => stagingInterior(s, t, async () => { await fs.mkdir(t); await fs.writeFile(t, "x"); });\n`,
  "unguarded-second-path": `${HEAD}export const f = (g: G, p: string, q: string) => guarded(g, "s", [p, q], async () => { await fs.unlink(q); await fs.rename(p, q); });\n`,
  "unguarded-handle-write": `${HEAD}export const f = (g: G, t: string, h: H, b: Uint8Array) => guarded(g, "s", [t], async () => { await h.truncate(0); await h.writeFile(b); });\n`,
  "unguarded-handle-write-staging": `${HEAD}export const f = (s: S, t: string, h: H, b: Uint8Array) => stagingInterior(s, t, async () => { await h.truncate(0); await h.writeFile(b); });\n`,
  "unguarded-call-await-arg": `${HEAD}export const f = (g: G, p: string, b: () => Promise<string>) => guarded(g, "s", [p], async () => fs.writeFile(p, await b()));\n`,
  "unguarded-call-staging-await-arg": `${HEAD}export const f = (s: S, t: string, b: () => Promise<string>) => stagingInterior(s, t, async () => fs.writeFile(t, await b()));\n`,
  "unguarded-second-path-await-arg": `${HEAD}export const f = (g: G, p: string, q: string, m: () => Promise<number>) => guarded(g, "s", [p, q], async () => fs.copyFile(p, q, await m()));\n`,
  "unguarded-handle-write-await-arg": `${HEAD}export const f = (g: G, t: string, h: H, b: () => Promise<Uint8Array>) => guarded(g, "s", [t], async () => h.writeFile(await b()));\n`,
  "unguarded-handle-write-staging-await-arg": `${HEAD}export const f = (s: S, t: string, h: H, b: () => Promise<Uint8Array>) => stagingInterior(s, t, async () => h.writeFile(await b()));\n`,
};

const CORRECT = `${HEAD}import type { Stats } from "node:fs";
export const f = (g: G, p: string, q: string): Promise<void> =>
  guarded(g, "s", [p, q], () => fs.rename(p, q));
export const s = (st: S, t: string): Promise<string | undefined> =>
  stagingInterior(st, t, () => fs.mkdir(t));
export const w = (g: G, t: string, h: H, b: Uint8Array): Promise<void> =>
  guarded(g, "s", [t], () => h.writeFile(b));
export const r = (p: string): Promise<Stats> => fs.lstat(p);
`;

test("every recorded bypass fails the rule", () => {
  expect(Object.keys(BYPASSES)).toHaveLength(17);
  const { code, findings } = scan(BYPASSES);
  expect(code).not.toBe(0);
  const flagged = new Set(findings.map((f) => f.file.split("/").pop()));
  expect([...flagged].sort()).toEqual(Object.keys(BYPASSES).sort());
});

test("a call after another step inside a guarded operation fails the rule it falls under", () => {
  const files = Object.fromEntries(
    Object.entries(LATER_CALLS).map(([name, source]) => [`${name}.ts`, source]),
  );
  const { code, findings } = scan(files);
  expect(code).not.toBe(0);
  for (const name of Object.keys(LATER_CALLS)) {
    const rule = `vault-fs-${name.replace(/-(after-hook|nested|function-body|staging|await-arg|staging-await-arg)$/, "")}`;
    const hits = findings.filter((f) => f.file.endsWith(`/${name}.ts`)).map((f) => f.ruleId);
    expect({ name, flagged: hits.includes(rule) }).toEqual({ name, flagged: true });
  }
});

test("a guarded call on the paths it names passes", () => {
  const { code, findings } = scan({ "correct.ts": CORRECT });
  expect(findings).toEqual([]);
  expect(code).toBe(0);
});

test("src/vault passes the rule", () => {
  const r = Bun.spawnSync(
    [process.execPath, AST_GREP, "scan", "--rule", RULE, "--json=compact", "src/vault"],
    {
      cwd: ROOT,
    },
  );
  expect(JSON.parse(r.stdout.toString())).toEqual([]);
  expect(r.exitCode).toBe(0);
});
