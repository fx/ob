import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listPaths } from "../../src/vault/paths.ts";
import { makeVaultFixture } from "../vault/helpers.ts";
import { callMcp, callRestJson, makeParityFixture } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const ROOT = process.getuid?.() === 0;

function lockedVault(root: string): void {
  writeFileSync(join(root, "a.md"), "x\n");
  writeFileSync(join(root, "locked.md"), "x\n");
  mkdirSync(join(root, "lockeddir"));
  writeFileSync(join(root, "lockeddir", "x.md"), "x\n");
  writeFileSync(join(root, "z.md"), "x\n");
  chmodSync(join(root, "locked.md"), 0o000);
  chmodSync(join(root, "lockeddir"), 0o000);
  cleanup.push(() => {
    chmodSync(join(root, "lockeddir"), 0o755);
    chmodSync(join(root, "locked.md"), 0o644);
  });
}

test.skipIf(ROOT)("a listing skips what it cannot read and logs each entry", async () => {
  const fx = makeVaultFixture();
  lockedVault(fx.root);
  const page = await listPaths(fx.deps, fx.slug);
  expect(page.items.map((i) => i.path)).toEqual(["a.md", "z.md"]);
  expect(fx.logCalls.warn.map((c) => [c.fields?.vault, c.fields?.path])).toEqual([
    ["v", "locked.md"],
    ["v", "lockeddir"],
  ]);
});

test.skipIf(ROOT)(
  "listing, grep and resources/list return everything else, REST and MCP alike",
  async () => {
    const fx = await makeParityFixture({ label: "p-unreadable" });
    cleanup.push(fx.stop);
    lockedVault(fx.vaultRoot);

    const rest = await callRestJson(fx, "GET", "/v1/vaults/v/paths");
    const mcp = await callMcp(fx, "list", { vault: "v" });
    expect(rest.status).toBe(200);
    expect(mcp).toEqual({ isError: false, body: rest.body });
    expect((rest.body as { items: { path: string }[] }).items.map((i) => i.path)).toEqual([
      "a.md",
      "z.md",
    ]);

    const grepRest = await callRestJson(fx, "POST", "/v1/vaults/v/grep", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pattern: "x" }),
    });
    const grepMcp = await callMcp(fx, "grep", { vault: "v", pattern: "x" });
    expect(grepRest.status).toBe(200);
    expect(grepMcp).toEqual({ isError: false, body: grepRest.body });
    expect(grepRest.body).toMatchObject({ filesScanned: 2, filesSkipped: 1 });

    const listed = await fx.resources.list(undefined);
    expect(listed.resources.map((r) => r.name)).toEqual(["a.md", "z.md"]);
  },
);

test.skipIf(ROOT)(
  "a move in a vault with an unreadable folder fails before it publishes",
  async () => {
    const fx = await makeParityFixture({ label: "p-unreadable-move" });
    cleanup.push(fx.stop);
    lockedVault(fx.vaultRoot);

    const rest = await callRestJson(fx, "POST", "/v1/vaults/v/paths/a.md:move", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ destination: "b.md" }),
    });
    const mcp = await callMcp(fx, "move", { vault: "v", path: "a.md", destination: "c.md" });
    expect(rest.status).toBe(500);
    expect((rest.body as { code: string }).code).toBe("internal");
    expect(mcp.isError).toBe(true);
    expect((mcp.body as { code: string }).code).toBe("internal");
    expect(existsSync(join(fx.vaultRoot, "a.md"))).toBe(true);
    expect(existsSync(join(fx.vaultRoot, "b.md"))).toBe(false);
    expect(existsSync(join(fx.vaultRoot, "c.md"))).toBe(false);
  },
);
