import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";

const SCRIPT = resolve(import.meta.dir, "check-coverage.ts");

function record(file: string, lines: number, hit: number, fns = 1, fnHit = 1): string {
  const da = Array.from({ length: lines }, (_, i) => `DA:${i + 1},${i < hit ? 1 : 0}`);
  return [
    "TN:",
    `SF:${file}`,
    `FNF:${fns}`,
    `FNH:${fnHit}`,
    ...da,
    `LF:${lines}`,
    `LH:${hit}`,
    "end_of_record",
  ].join("\n");
}

function project(files: Record<string, string>, records: string[]): string {
  const root = tempDir("check-coverage");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  writeFileSync(join(root, "lcov.info"), `${records.join("\n")}\n`);
  return root;
}

function check(root: string): { code: number; stderr: string } {
  const proc = Bun.spawnSync(
    [process.execPath, "--no-env-file", SCRIPT, join(root, "lcov.info"), root],
    {
      env: {},
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return { code: proc.exitCode ?? -1, stderr: proc.stderr.toString() };
}

describe("check-coverage", () => {
  test("a source file no test loads fails the check and is named", () => {
    const root = project(
      {
        "src/loaded.ts": "export const a = 1;\n",
        "src/unloaded.ts": "export function b(): number {\n  return 2;\n}\n",
      },
      [record("src/loaded.ts", 1, 1)],
    );
    const out = check(root);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("src/unloaded.ts: not loaded by any test");
    rmSync(join(root, "src/unloaded.ts"));
    expect(check(root).code).toBe(0);
  });

  for (const ext of ["tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]) {
    test(`an unloaded .${ext} source file fails the check`, () => {
      const root = project(
        {
          "src/loaded.ts": "export const a = 1;\n",
          [`src/unloaded.${ext}`]: "export function b() {\n  return 2;\n}\n",
        },
        [record("src/loaded.ts", 1, 1)],
      );
      const out = check(root);
      expect(out.code).toBe(1);
      expect(out.stderr).toContain(`src/unloaded.${ext}: not loaded by any test`);
    });
  }

  for (const ext of ["tsx", "jsx"]) {
    test(`an unloaded .${ext} file with JSX fails the check and is named`, () => {
      const root = project(
        {
          "src/loaded.ts": "export const a = 1;\n",
          [`src/view.${ext}`]: "export function View() {\n  return <div>hi</div>;\n}\n",
        },
        [record("src/loaded.ts", 1, 1)],
      );
      const out = check(root);
      expect(out.code).toBe(1);
      expect(out.stderr).toBe(`[check-coverage] src/view.${ext}: not loaded by any test\n`);
    });
  }

  test("a .tsx file that holds only types needs no test", () => {
    const root = project(
      {
        "src/loaded.ts": "export const a = 1;\n",
        "src/props.tsx":
          'import type { X } from "./x.ts";\nexport interface Props extends X {\n  readonly children: unknown;\n}\nexport type P = Props;\n',
      },
      [record("src/loaded.ts", 1, 1)],
    );
    expect(check(root)).toEqual({ code: 0, stderr: "" });
  });

  test("an unloaded file that does not transpile fails the check and is named", () => {
    const root = project(
      {
        "src/loaded.ts": "export const a = 1;\n",
        "src/broken.ts": "export function b( {\n",
      },
      [record("src/loaded.ts", 1, 1)],
    );
    const out = check(root);
    expect(out.code).toBe(1);
    expect(out.stderr).toStartWith(
      "[check-coverage] src/broken.ts: not loaded by any test, and it does not transpile:",
    );
  });

  test("declaration files need no test, whatever their module kind", () => {
    const root = project(
      {
        "src/loaded.ts": "export const a = 1;\n",
        "src/a.d.ts": "export declare const a: number;\n",
        "src/b.d.mts": "export declare const b: number;\n",
        "src/c.d.cts": "export declare const c: number;\n",
      },
      [record("src/loaded.ts", 1, 1)],
    );
    expect(check(root)).toEqual({ code: 0, stderr: "" });
  });

  test("only src/ must be loaded: an unloaded file under test/ is not a gap", () => {
    const root = project(
      {
        "src/loaded.ts": "export const a = 1;\n",
        "test/helpers/unused.ts": "export function b(): number {\n  return 2;\n}\n",
      },
      [record("src/loaded.ts", 1, 1)],
    );
    expect(check(root)).toEqual({ code: 0, stderr: "" });
  });

  test("bunfig.toml leaves test/ out of the report the check reads", () => {
    const config = Bun.TOML.parse(
      readFileSync(resolve(import.meta.dir, "..", "bunfig.toml"), "utf8"),
    ) as {
      test: { coveragePathIgnorePatterns: string[] };
    };
    expect(config.test.coveragePathIgnorePatterns).toEqual(["test/**"]);
  });

  test("a file that holds only types needs no test", () => {
    const root = project(
      {
        "src/loaded.ts": "export const a = 1;\n",
        "src/nested/types.ts":
          'import type { X } from "../x.ts";\nexport interface Y extends X {\n  readonly z: number;\n}\nexport type W = Y;\n',
      },
      [record("src/loaded.ts", 1, 1)],
    );
    expect(check(root)).toEqual({ code: 0, stderr: "" });
  });

  test("an uncovered line or function fails the check", () => {
    const lines = project({ "src/a.ts": "export const a = 1;\n" }, [record("src/a.ts", 3, 2)]);
    const linesOut = check(lines);
    expect(linesOut.code).toBe(1);
    expect(linesOut.stderr).toContain("src/a.ts: line coverage 2/3 (uncovered: 3)");
    const fns = project({ "src/a.ts": "export const a = 1;\n" }, [record("src/a.ts", 3, 3, 2, 1)]);
    const fnsOut = check(fns);
    expect(fnsOut.code).toBe(1);
    expect(fnsOut.stderr).toContain("src/a.ts: function coverage 1/2");
  });
});
