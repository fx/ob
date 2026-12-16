import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const AST_GREP_BIN = join(import.meta.dir, "..", "..", "node_modules", ".bin", "ast-grep");

export function astGrepLauncher(bin: string = AST_GREP_BIN): string[] {
  const head = new Uint8Array(2);
  const fd = openSync(bin, "r");
  try {
    readSync(fd, head, 0, 2, 0);
  } finally {
    closeSync(fd);
  }
  return head[0] === 0x23 && head[1] === 0x21 ? [process.execPath, "--no-env-file", bin] : [bin];
}

export function astGrep(args: readonly string[], cwd: string) {
  return Bun.spawnSync([...astGrepLauncher(), ...args], { cwd, stdout: "pipe", stderr: "pipe" });
}
