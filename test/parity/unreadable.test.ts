import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../../src/log.ts";
import type { PathOpHooks } from "../../src/vault/files.ts";
import { listPaths } from "../../src/vault/paths.ts";
import { makeVaultFixture, permissionDenied } from "../vault/helpers.ts";
import { callMcp, callRestJson, makeParityFixture } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function lockedVault(root: string): void {
  writeFileSync(join(root, "a.md"), "x\n");
  writeFileSync(join(root, "locked.md"), "x\n");
  mkdirSync(join(root, "lockeddir"));
  writeFileSync(join(root, "lockeddir", "x.md"), "x\n");
  writeFileSync(join(root, "z.md"), "x\n");
}

const LOCKED: PathOpHooks = {
  beforeListRead: async (p) => {
    if (p === "locked.md") throw permissionDenied(p);
  },
  beforeReadDir: async (p) => {
    if (p === "lockeddir") throw permissionDenied(p, "scandir");
  },
};

function warnings(): { logger: Logger; paths: unknown[] } {
  const paths: unknown[] = [];
  const noop = (): void => {};
  const logger: Logger = {
    trace: noop,
    debug: noop,
    info: noop,
    error: noop,
    warn: (_msg, fields) => {
      paths.push(fields?.path);
    },
  };
  return { logger, paths };
}

test("a listing skips what it cannot read and logs each entry", async () => {
  const fx = makeVaultFixture();
  lockedVault(fx.root);
  const deps = { ...fx.deps, hooks: LOCKED };
  const page = await listPaths(deps, fx.slug);
  expect(page.items.map((i) => i.path)).toEqual(["a.md", "z.md"]);
  expect(fx.logCalls.warn.map((c) => [c.fields?.vault, c.fields?.path])).toEqual([
    ["v", "locked.md"],
    ["v", "lockeddir"],
  ]);
});

test("listing and resources/list return everything else, REST and MCP alike", async () => {
  const log = warnings();
  const fx = await makeParityFixture({ label: "p-unreadable", logger: log.logger, hooks: LOCKED });
  cleanup.push(fx.stop);
  lockedVault(fx.vaultRoot);

  for (const [query, args] of [
    ["", {}],
    ["?recursive=false", { recursive: false }],
    ["?limit=2", { limit: 2 }],
  ] as const) {
    log.paths.length = 0;
    const rest = await callRestJson(fx, "GET", `/v1/vaults/v/paths${query}`);
    const mcp = await callMcp(fx, "list", { vault: "v", ...args });
    expect(rest.status).toBe(200);
    expect(mcp).toEqual({ isError: false, body: rest.body });
    expect(rest.body).toEqual({
      items: [expect.objectContaining({ path: "a.md" }), expect.objectContaining({ path: "z.md" })],
      nextCursor: null,
    });
    expect(log.paths).toEqual(["locked.md", "lockeddir", "locked.md", "lockeddir"]);
  }

  const listed = await fx.resources.list(undefined);
  expect(listed).toEqual({
    resources: [
      expect.objectContaining({ name: "a.md" }),
      expect.objectContaining({ name: "z.md" }),
    ],
  });
});

test("a move in a vault with an unreadable folder fails before it publishes", async () => {
  const fx = await makeParityFixture({ label: "p-unreadable-move", hooks: LOCKED });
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
});
