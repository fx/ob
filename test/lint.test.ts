import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const MODULES = join(ROOT, "node_modules");
const BIOME = join(MODULES, "@biomejs", "biome", "bin", "biome");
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

function biome(source: string): { code: number; out: string } {
  const dir = project("lint-biome", {
    "biome.json": readFileSync(join(ROOT, "biome.json"), "utf8"),
    "package.json": readFileSync(join(ROOT, "package.json"), "utf8"),
    "src/vault/move.ts": source,
  });
  return run([BIOME, "lint", "--vcs-enabled=false", "--colors=off", "src"], dir);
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
