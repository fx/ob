import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";
import {
  type MutationModule,
  checkModule,
  moduleScore,
  readModules,
  unassignedFiles,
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
