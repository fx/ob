import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AST_GREP_BIN, astGrep, astGrepLauncher } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

test("a JavaScript shim runs through the test's own Bun", () => {
  const shim = join(tempDir("ast-grep-shim"), "ast-grep");
  writeFileSync(shim, "#!/usr/bin/env node\nconsole.log('shim');\n");
  expect(astGrepLauncher(shim)).toEqual([process.execPath, shim]);
});

test("a native executable runs directly", () => {
  const native = join(tempDir("ast-grep-native"), "ast-grep");
  writeFileSync(native, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));
  expect(astGrepLauncher(native)).toEqual([native]);
});

test("the installed ast-grep runs without PATH", () => {
  expect(astGrepLauncher().at(-1)).toBe(AST_GREP_BIN);
  const r = astGrep(["--version"], tempDir("ast-grep-version"));
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("ast-grep");
});
