import { describe, expect, it } from "bun:test";

async function obAvailable(): Promise<boolean> {
  if (process.env.OB_BIN !== undefined && process.env.OB_BIN !== "") return true;
  return Bun.which("ob") !== null;
}

const available = await obAvailable();

describe("ob binary smoke", () => {
  it.skipIf(!available)("`ob --help` exits 0", async () => {
    const bin = process.env.OB_BIN ?? "ob";
    const proc = Bun.spawn([bin, "--help"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const code = await proc.exited;
    expect(code).toBe(0);
  });
});
