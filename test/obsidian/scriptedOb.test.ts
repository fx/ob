import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createScriptedOb, obWrapper } from "../helpers/scriptedOb.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function quotedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-it's-"));
  roots.push(root);
  return root;
}

describe("scripted ob wrapper", () => {
  test("runs from a plan directory and a script path that contain apostrophes", async () => {
    const root = quotedRoot();
    const scriptDir = join(root, "o'brien");
    const planDir = join(root, "plan's");
    mkdirSync(scriptDir);
    mkdirSync(planDir);
    const script = join(scriptDir, "scripted-ob.sh");
    copyFileSync(resolve(import.meta.dir, "../helpers/scripted-ob.sh"), script);
    writeFileSync(join(planDir, "plan.sync-status"), "args-out\nexit=3\n");
    const bin = join(root, "ob");
    writeFileSync(bin, obWrapper(planDir, script), { mode: 0o755 });
    const proc = Bun.spawn([bin, "sync-status", "--path", "/v/a b", "it's"], { stdout: "pipe" });
    expect(await proc.exited).toBe(3);
    expect((await new Response(proc.stdout).text()).trim()).toBe("sync-status --path /v/a b it's");
  });

  test("createScriptedOb works under a parent directory with an apostrophe", async () => {
    const ob = createScriptedOb(quotedRoot());
    try {
      ob.plan("sync-status", null, ["exit=4"]);
      const proc = Bun.spawn([ob.bin, "sync-status", "--path", "/v/x"]);
      expect(await proc.exited).toBe(4);
      expect(ob.invocations().map((i) => i.command)).toEqual(["sync-status"]);
    } finally {
      ob.cleanup();
    }
  });
});
