import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AST_GREP_BIN, astGrep, astGrepLauncher } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

test("a JavaScript shim runs through the test's own Bun, without .env", async () => {
  const dir = tempDir("ast-grep-shim");
  const shim = join(dir, "ast-grep");
  writeFileSync(join(dir, ".env"), "OB_PLANTED_ENV=from-dotenv\n");
  writeFileSync(shim, "#!/usr/bin/env node\nconsole.log(String(process.env.OB_PLANTED_ENV));\n");
  expect(astGrepLauncher(shim)).toEqual([process.execPath, "--no-env-file", shim]);
  const run = async (cmd: string[]): Promise<string> => {
    const proc = Bun.spawn(cmd, {
      cwd: dir,
      env: { PATH: "/nonexistent", HOME: dir, TMPDIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return out.trim();
  };
  expect(await Promise.all([run(astGrepLauncher(shim)), run([process.execPath, shim])])).toEqual([
    "undefined",
    "from-dotenv",
  ]);
}, 30_000);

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
