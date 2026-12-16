import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";
import {
  type MutationModule,
  checkModule,
  moduleScore,
  readModules,
  runWithScratch,
  unassignedFiles,
  unmatchedTests,
} from "./mutation.ts";

const ROOT = resolve(import.meta.dir, "..");

function mod(mutate: string[], floor = 50): MutationModule {
  return { mutate, tests: [], floor };
}

function report(files: Record<string, string[]>) {
  return {
    files: Object.fromEntries(
      Object.entries(files).map(([f, statuses]) => [
        f,
        { mutants: statuses.map((status) => ({ status })) },
      ]),
    ),
  };
}

function tree(files: string[]): string {
  const root = tempDir("mutation");
  for (const f of files) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), "export {};\n");
  }
  return root;
}

describe("mutation modules", () => {
  test("every source file in this repository belongs to exactly one module with a floor", () => {
    const modules = readModules(join(ROOT, "stryker.config.json"));
    expect(unassignedFiles(ROOT, modules)).toEqual([]);
  });

  test("a source file in no module, or in two, is named", () => {
    const root = tree(["src/a.ts", "src/x/b.ts", "src/y/c.ts"]);
    const modules = {
      top: mod(["src/*.ts"]),
      x: mod(["src/x/**/*.ts"]),
      wide: mod(["src/x/**/*.ts"]),
    };
    expect(unassignedFiles(root, modules)).toEqual([
      "src/x/b.ts: in x, wide",
      "src/y/c.ts: in no module",
    ]);
  });

  test("every module's test paths select at least one test file in this repository", () => {
    const modules = readModules(join(ROOT, "stryker.config.json"));
    expect(unmatchedTests(ROOT, modules)).toEqual([]);
  });

  test("a test path that selects no test file, and a module without test paths, are named", () => {
    const root = tree(["test/server.test.ts", "test/http/a.test.ts", "test/helpers/x.ts"]);
    const modules = {
      core: { ...mod(["src/*.ts"]), tests: ["test/server", "test/frontmatter"] },
      http: { ...mod(["src/http/**/*.ts"]), tests: ["test/http"] },
      helpers: { ...mod(["src/h/**/*.ts"]), tests: ["test/helpers"] },
      none: mod(["src/n/**/*.ts"]),
    };
    expect(unmatchedTests(root, modules)).toEqual([
      "core: test path test/frontmatter selects no test file",
      "helpers: test path test/helpers selects no test file",
      "none: no test paths",
    ]);
  });

  test("a floor outside 0 to 100 is named", () => {
    const root = tree(["src/a.ts"]);
    expect(unassignedFiles(root, { top: mod(["src/*.ts"], 101) })).toEqual(["top: floor 101"]);
  });
});

describe("mutation score", () => {
  test("counts killed and timed-out mutants as detected, and only the module's files", () => {
    const r = report({
      "src/x/a.ts": ["Killed", "Timeout", "Survived", "NoCoverage", "CompileError", "Ignored"],
      "src/y/b.ts": ["Survived", "Survived"],
    });
    expect(moduleScore(r, mod(["src/x/**/*.ts"]))).toEqual({ detected: 2, valid: 4, score: 50 });
  });

  test("leaves out mutants that do not compile, crash the run or are ignored, as Stryker's own score does", () => {
    const r = report({
      "src/x/a.ts": ["Killed", "Survived", "Survived", "CompileError", "RuntimeError", "Ignored"],
    });
    expect(moduleScore(r, mod(["src/x/**/*.ts"]))).toEqual({
      detected: 1,
      valid: 3,
      score: 33.33,
    });
    const errorsOnly = report({ "src/x/a.ts": ["CompileError", "RuntimeError", "Ignored"] });
    expect(moduleScore(errorsOnly, mod(["src/x/**/*.ts"])).valid).toBe(0);
  });

  test("a score below the floor fails; at the floor passes; well above asks for a higher floor", () => {
    const r = report({ "src/x/a.ts": ["Killed", "Killed", "Survived"] });
    expect(checkModule("x", mod(["src/x/**/*.ts"], 67), r)).toEqual({
      ok: false,
      message: "x: score 66.66% (2/3 detected), floor 67%: below its floor",
    });
    expect(checkModule("x", mod(["src/x/**/*.ts"], 66), r)).toEqual({
      ok: true,
      message: "x: score 66.66% (2/3 detected), floor 66%",
    });
    expect(checkModule("x", mod(["src/x/**/*.ts"], 60), r)).toEqual({
      ok: true,
      message: "x: score 66.66% (2/3 detected), floor 60%: raise the floor to 66",
    });
  });

  test("a report without a mutant of the module fails", () => {
    const r = report({ "src/y/b.ts": ["Killed"] });
    expect(checkModule("x", mod(["src/x/**/*.ts"], 0), r)).toEqual({
      ok: false,
      message: "x: the report has no mutant in it",
    });
  });
});

describe("runWithScratch", () => {
  const LEAVE_AND_DIE = [
    'const { chmodSync, mkdirSync, writeFileSync } = require("node:fs");',
    "const scratch = process.env.OB_MUTATION_SCRATCH;",
    'mkdirSync(scratch + "/run-1/fixture/locked", { recursive: true });',
    'writeFileSync(scratch + "/run-1/fixture/planted.test.ts", "x");',
    'chmodSync(scratch + "/run-1/fixture/locked", 0);',
    "writeFileSync(process.env.OUT, scratch);",
    'process.kill(process.pid, "SIGKILL");',
  ].join("\n");

  test("removes the scratch and what a SIGKILLed child left in it", () => {
    const out = join(tempDir("mutation-out"), "scratch");
    const code = runWithScratch([process.execPath, "--no-env-file", "-e", LEAVE_AND_DIE], ROOT, {
      OUT: out,
    });
    const scratch = readFileSync(out, "utf8");
    expect(scratch).not.toBe("");
    expect(code).toBe(1);
    expect(existsSync(scratch)).toBe(false);
  });

  test("hands the child an existing scratch and returns its exit code", () => {
    const out = join(tempDir("mutation-out"), "seen");
    const script = [
      'const { existsSync, writeFileSync } = require("node:fs");',
      "writeFileSync(process.env.OUT, String(existsSync(process.env.OB_MUTATION_SCRATCH)));",
      "process.exit(3);",
    ].join("\n");
    const code = runWithScratch([process.execPath, "--no-env-file", "-e", script], ROOT, {
      OUT: out,
    });
    expect(code).toBe(3);
    expect(readFileSync(out, "utf8")).toBe("true");
  });

  test("the Stryker command makes each run's directory inside the scratch", () => {
    const config = JSON.parse(readFileSync(join(ROOT, "stryker.config.json"), "utf8")) as {
      commandRunner: { command: string };
    };
    expect(config.commandRunner.command).toStartWith(
      'tmp=$(TMPDIR="${OB_MUTATION_SCRATCH:-${TMPDIR:-/tmp}}" mktemp -d) && ',
    );
    expect(config.commandRunner.command).toEndWith('rm -rf "$tmp"; exit $rc');
  });
});
