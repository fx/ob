import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { astGrepLauncher } from "./helpers/astGrep.ts";
import { shellQuote } from "./helpers/scriptedOb.ts";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const MODULES = join(ROOT, "node_modules");
const BIOME = join(MODULES, "@biomejs", "biome", "bin", "biome");
const KNIP = join(MODULES, "knip", "dist", "cli.js");
const OXLINT = join(MODULES, "oxlint", "bin", "oxlint");
const TSGOLINT = join(
  MODULES,
  "@oxlint-tsgolint",
  `${process.platform}-${process.arch}`,
  "tsgolint",
);

function project(name: string, files: Record<string, string>): string {
  const dir = tempDir(name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function run(
  args: readonly string[],
  cwd: string,
  env: Record<string, string> = {},
): { code: number; out: string } {
  const r = Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}` };
}

function rename(awaited: boolean): string {
  return [
    'import { promises as fs } from "node:fs";',
    "",
    "export async function move(from: string, to: string): Promise<void> {",
    `  ${awaited ? "await " : ""}fs.rename(from, to);`,
    "}",
    "",
  ].join("\n");
}

function oxlint(source: string): { code: number; out: string } {
  const dir = project("lint-oxlint", {
    ".oxlintrc.json": readFileSync(join(ROOT, ".oxlintrc.json"), "utf8"),
    "tsconfig.json": JSON.stringify({
      extends: join(ROOT, "tsconfig.json"),
      compilerOptions: { typeRoots: [join(MODULES, "@types")] },
      include: ["src/**/*"],
    }),
    "src/vault/move.ts": source,
  });
  return run([OXLINT, "--type-aware", "--deny-warnings", "--format=unix", "src"], dir, {
    OXLINT_TSGOLINT_PATH: TSGOLINT,
  });
}

function biome(source: string | Record<string, string>): { code: number; out: string } {
  const dir = project("lint-biome", {
    "biome.json": readFileSync(join(ROOT, "biome.json"), "utf8"),
    "package.json": readFileSync(join(ROOT, "package.json"), "utf8"),
    ...(typeof source === "string" ? { "src/vault/move.ts": source } : source),
  });
  return run([BIOME, "lint", "--vcs-enabled=false", "--colors=off", "src"], dir);
}

function knip(test: string): { code: number; out: string } {
  const dir = project("lint-knip", {
    "knip.json": readFileSync(join(ROOT, "knip.json"), "utf8"),
    "package.json": JSON.stringify({ name: "planted", private: true, type: "module" }),
    "src/vault/move.ts": [
      "const rename = (from: string): string => from;",
      "export const move = (from: string): string => rename(from);",
      "export const copy = (from: string): string => from;",
      "export const pick = (from: string): string => copy(from);",
      "",
    ].join("\n"),
    "test/move.test.ts": test,
  });
  return run([KNIP, "--no-progress", "--no-config-hints"], dir);
}

test("a filesystem rename whose await is dropped fails lint and names the line", () => {
  const awaited = oxlint(rename(true));
  expect(awaited.out).not.toContain("no-floating-promises");
  expect(awaited.code).toBe(0);
  const dropped = oxlint(rename(false));
  expect(dropped.out).toContain("src/vault/move.ts:4:3");
  expect(dropped.out).toContain("no-floating-promises");
  expect(dropped.code).not.toBe(0);
});

test("an import of a package the manifest does not declare fails lint and names it", () => {
  const declared = biome('import { z } from "zod";\n\nexport const name = z.string();\n');
  expect(declared.out).not.toContain("noUndeclaredDependencies");
  expect(declared.code).toBe(0);
  const undeclared = biome('import leftPad from "left-pad";\n\nexport const pad = leftPad;\n');
  expect(undeclared.out).toContain("src/vault/move.ts:1:");
  expect(undeclared.out).toContain("noUndeclaredDependencies");
  expect(undeclared.code).not.toBe(0);
});

const SCRIPTS = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  }
).scripts;

function repository(): { dir: string; sh: (script: string) => { code: number; out: string } } {
  const files: Record<string, string> = {
    ".gitignore": "data/\n",
    "sgconfig.yml": readFileSync(join(ROOT, "sgconfig.yml"), "utf8"),
    "src/clean.ts": "export const clean = 1;\n",
  };
  for (const name of readdirSync(join(ROOT, "rules"))) {
    files[`rules/${name}`] = readFileSync(join(ROOT, "rules", name), "utf8");
  }
  const dir = project("lint-tracked", files);
  const bin = tempDir("lint-bin");
  writeFileSync(
    join(bin, "ast-grep"),
    `#!/bin/sh\nexec ${astGrepLauncher().map(shellQuote).join(" ")} "$@"\n`,
  );
  chmodSync(join(bin, "ast-grep"), 0o755);
  const sh = (script: string): { code: number; out: string } => {
    const r = Bun.spawnSync(["/bin/sh", "-c", script], {
      cwd: dir,
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}` };
  };
  expect(sh("git init -q && git add -A").code).toBe(0);
  return { dir, sh };
}

test("a violation in a tracked file under a hidden or an ignored folder fails lint", () => {
  const { dir, sh } = repository();
  const rules = SCRIPTS["lint:rules"] ?? "";
  const comments = SCRIPTS["lint:comments"] ?? "";
  expect(sh(rules).code).toBe(0);
  expect(sh(comments).code).toBe(0);
  mkdirSync(join(dir, ".github", "scripts"), { recursive: true });
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, ".github", "scripts", "check.ts"), "export const a = 1; // note\n");
  writeFileSync(
    join(dir, "data", "kept.ts"),
    'export const r = (s: string, x: string) => s.replace("a", x);\n',
  );
  writeFileSync(join(dir, "data", "cast.ts"), "export const c = undefined as unknown as string;\n");
  expect(sh("git add .github && git add -f data").code).toBe(0);
  const all = sh(rules);
  expect(all.out).toContain(".github/scripts/check.ts");
  expect(all.out).toContain("no-comments-typescript");
  expect(all.out).toContain("data/kept.ts");
  expect(all.out).toContain("literal-replacement-typescript");
  expect(all.out).toContain("data/cast.ts");
  expect(all.out).toContain("no-undefined-cast-typescript");
  expect(all.code).not.toBe(0);
  const banned = sh(comments);
  expect(banned.out).toContain(".github/scripts/check.ts");
  expect(banned.code).not.toBe(0);
});

test("an import cycle fails lint even when every import in it is type-only", () => {
  const chain = biome({
    "src/vault/a.ts":
      'import type { B } from "./b.ts";\n\nexport interface A {\n  readonly b?: B;\n}\n',
    "src/vault/b.ts": "export interface B {\n  readonly n: number;\n}\n",
  });
  expect(chain.out).not.toContain("noImportCycles");
  expect(chain.code).toBe(0);
  const cycle = biome({
    "src/vault/a.ts":
      'import type { B } from "./b.ts";\n\nexport interface A {\n  readonly b?: B;\n}\n',
    "src/vault/b.ts":
      'import type { A } from "./a.ts";\n\nexport interface B {\n  readonly a?: A;\n}\n',
  });
  expect(cycle.out).toContain("src/vault/a.ts:1:");
  expect(cycle.out).toContain("noImportCycles");
  expect(cycle.code).not.toBe(0);
});

test("a core module importing an adapter fails lint, and the adapter importing the core passes", () => {
  const files = {
    "src/http/index.ts":
      'import { moved } from "../vault/move.ts";\n\nexport const mounted = moved;\n',
    "src/mcp/index.ts":
      'import { moved } from "../vault/move.ts";\n\nexport const served = moved;\n',
  };
  const along = biome({ ...files, "src/vault/move.ts": "export const moved = 1;\n" });
  expect(along.out).not.toContain("noRestrictedImports");
  expect(along.code).toBe(0);
  const against = biome({
    ...files,
    "src/vault/move.ts":
      'import { served } from "../mcp/index.ts";\n\nexport const moved = served;\n',
  });
  expect(against.out).toContain("src/vault/move.ts:1:");
  expect(against.out).toContain("never imports an adapter");
  expect(against.code).not.toBe(0);
});

test("a tool input schema built in an MCP tool file fails lint, and the same schema under src/schemas passes", () => {
  const schema =
    'import { z } from "zod";\n\nexport const Input = z.object({ vault: z.string() });\n';
  const shared = biome({ "src/schemas/move.ts": schema });
  expect(shared.out).not.toContain("noRestrictedImports");
  expect(shared.code).toBe(0);
  const inline = biome({ "src/mcp/tools/move.ts": schema });
  expect(inline.out).toContain("src/mcp/tools/move.ts:1:");
  expect(inline.out).toContain("never imports the schema library");
  expect(inline.code).not.toBe(0);
});

function importing(spec: string): string {
  return `import { value } from "${spec}";\n\nexport const moved = value;\n`;
}

test("an adapter imported by its folder, its index or a dotted path fails lint, and a core import passes", () => {
  const core = biome({ "src/vault/move.ts": importing("../schemas/index.ts") });
  expect(core.out).not.toContain("noRestrictedImports");
  expect(core.code).toBe(0);
  for (const spec of ["../mcp", "../mcp/", "../mcp/index", "./../http/routes", "../../src/http"]) {
    const root = biome({ "src/vault/move.ts": importing(spec) });
    expect(root.out).toContain("src/vault/move.ts:1:");
    expect(root.out).toContain("never imports an adapter");
    expect(root.code).not.toBe(0);
  }
  const leaf = biome({ "src/schemas/move.ts": importing("../vault") });
  expect(leaf.out).toContain("import nothing from other src/ folders");
  expect(leaf.code).not.toBe(0);
});

test("a package subpath is restricted like the package", () => {
  const shared = biome({ "src/schemas/move.ts": importing("zod/v4") });
  expect(shared.out).not.toContain("noRestrictedImports");
  expect(shared.code).toBe(0);
  const tool = biome({ "src/mcp/tools/move.ts": importing("zod/v4") });
  expect(tool.out).toContain("src/mcp/tools/move.ts:1:");
  expect(tool.out).toContain("never imports the schema library");
  expect(tool.code).not.toBe(0);
  const yaml = biome({ "src/vault/move.ts": importing("js-yaml/lib/loader.js") });
  expect(yaml.out).toContain("only through src/frontmatter.ts");
  expect(yaml.code).not.toBe(0);
});

test("an import call, import type or module URL that reaches past the static import rules fails lint", () => {
  const { dir, sh } = repository();
  const rules = SCRIPTS["lint:rules"] ?? "";
  writeFileSync(
    join(dir, "src", "clean.ts"),
    [
      'export type Stats = import("node:fs").Stats;',
      'export const worker = new URL("./worker.ts", import.meta.url).href;',
      "",
    ].join("\n"),
  );
  expect(sh(`git add -A && ${rules}`).code).toBe(0);
  writeFileSync(
    join(dir, "src", "clean.ts"),
    [
      'export type Routes = import("./mcp/index.ts").McpRoutes;',
      "export const routes = await import(`./mcp/index.ts`);",
      'export const worker = new URL("./http/index.ts", import.meta.url).href;',
      "",
    ].join("\n"),
  );
  const bypass = sh(`git add -A && ${rules}`);
  expect(bypass.out).toContain("module-specifier-import-call");
  expect(bypass.out).toContain("src/clean.ts:1:");
  expect(bypass.out).toContain("src/clean.ts:2:");
  expect(bypass.out).toContain("module-specifier-url");
  expect(bypass.out).toContain("src/clean.ts:3:");
  expect(bypass.code).not.toBe(0);
});

test("an export nothing imports fails lint and names it, unless its own file uses it", () => {
  const used = knip(
    'import { move, pick } from "../src/vault/move.ts";\n\nexport const all = [move, pick];\n',
  );
  expect(used.out).not.toContain("Unused exports");
  expect(used.code).toBe(0);
  const unused = knip(
    'import { move } from "../src/vault/move.ts";\n\nexport const all = [move];\n',
  );
  expect(unused.out).toContain("Unused exports");
  expect(unused.out).toContain("pick");
  expect(unused.out).not.toContain("copy");
  expect(unused.code).not.toBe(0);
});
