import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VaultIndexerStatus } from "../../src/schemas/vaults.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { callMcp, callRestJson, makeParityFixture, waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

test("vault_status parity (success)", async () => {
  const fx = await makeParityFixture({ label: "p-vs" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const mcp = await callMcp(fx, "vault_status", { vault: "v" });
  const rest = await callRestJson(fx, "GET", "/v1/vaults/v");
  expect(mcp.isError).toBe(false);
  expect(rest.status).toBe(200);
  expect(mcp.body).toEqual(rest.body);
});

test("the new sync-status fields reach /readyz, both REST vault routes, and MCP alike", async () => {
  const fx = await makeParityFixture({ label: "p-vs-wd" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");

  const mcp = await callMcp(fx, "vault_status", { vault: "v" });
  const restOne = await callRestJson(fx, "GET", "/v1/vaults/v");
  const restList = await callRestJson(fx, "GET", "/v1/vaults");
  const readyz = await callRestJson(fx, "GET", "/readyz");

  const expected = {
    consecutiveFailures: 2,
    lastSyncActivityAt: 1_700_000_000_000,
    watchdog: {
      state: "tailing",
      logPath: "/cfg/obsidian-headless/sync/v/sync.log",
      thresholdMs: 300_000,
      pollIntervalMs: 30_000,
      stallKills: 0,
    },
  };
  const pick = (sync: unknown): unknown => {
    const s = sync as {
      consecutiveFailures: unknown;
      lastSyncActivityAt: unknown;
      watchdog: unknown;
    };
    return {
      consecutiveFailures: s.consecutiveFailures,
      lastSyncActivityAt: s.lastSyncActivityAt,
      watchdog: s.watchdog,
    };
  };

  expect(pick((mcp.body as { sync: unknown }).sync)).toEqual(expected);
  expect(pick((restOne.body as { sync: unknown }).sync)).toEqual(expected);
  expect(pick((restList.body as { sync: unknown }[])[0]?.sync)).toEqual(expected);
  expect(pick((readyz.body as { vaults: unknown[] }).vaults[0])).toEqual(expected);
});

test("unindexed and watcherError reach /readyz, both REST vault routes, and MCP alike", async () => {
  const fx = await makeParityFixture({ label: "p-vs-unindexed" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const locked = join(fx.vaultRoot, "locked.md");
  writeFileSync(locked, "# locked\n");
  chmodSync(locked, 0o000);
  cleanup.push(async () => chmodSync(locked, 0o644));
  await expect(fx.indexer.reindex("v", vaultPath("locked.md"))).rejects.toBeDefined();

  const mcp = await callMcp(fx, "vault_status", { vault: "v" });
  const restOne = await callRestJson(fx, "GET", "/v1/vaults/v");
  const restList = await callRestJson(fx, "GET", "/v1/vaults");
  const readyz = await callRestJson(fx, "GET", "/readyz");

  const pick = (indexer: unknown): unknown => {
    const s = indexer as { unindexed: unknown; watcherError: unknown };
    return { unindexed: s.unindexed, watcherError: s.watcherError };
  };
  const expected = { unindexed: 1, watcherError: null };
  expect(pick((mcp.body as { indexer: unknown }).indexer)).toEqual(expected);
  expect(pick((restOne.body as { indexer: unknown }).indexer)).toEqual(expected);
  expect(pick((restList.body as { indexer: unknown }[])[0]?.indexer)).toEqual(expected);
  expect(pick((readyz.body as { indexers: unknown[] }).indexers[0])).toEqual(expected);
  expect(VaultIndexerStatus.parse((restOne.body as { indexer: unknown }).indexer)).toBeDefined();
});

test("vault_status parity (vault_not_found)", async () => {
  const fx = await makeParityFixture({ label: "p-vs-404" });
  cleanup.push(fx.stop);
  const mcp = await callMcp(fx, "vault_status", { vault: "ghost" });
  const rest = await callRestJson(fx, "GET", "/v1/vaults/ghost");
  expect(mcp.isError).toBe(true);
  expect(rest.isError).toBe(true);
  expect((mcp.body as { code: string }).code).toBe((rest.body as { code: string }).code);
  expect((mcp.body as { code: string }).code).toBe("vault_not_found");
});
