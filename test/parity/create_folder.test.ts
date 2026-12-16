import { afterEach, expect, test } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callMcp, callRestJson, makeParityFixture, waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function fixture(label: string) {
  const fx = await makeParityFixture({ label });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  return fx;
}

function withoutTime(body: unknown): unknown {
  const { mtimeMs, ...rest } = body as { mtimeMs: unknown };
  expect(typeof mtimeMs).toBe("number");
  return rest;
}

test("create_folder parity: a new nested folder, then the same folder again", async () => {
  const fx = await fixture("p-mkdir");
  for (const created of [true, false]) {
    const mcp = await callMcp(fx, "create_folder", { vault: "v", path: "m/a/b/" });
    const rest = await callRestJson(fx, "PUT", "/v1/vaults/v/folders/r/a/b/");
    expect(mcp.isError).toBe(false);
    expect(rest.status).toBe(200);
    expect(withoutTime(mcp.body)).toEqual({ path: "m/a/b", created });
    expect(withoutTime(rest.body)).toEqual({ path: "r/a/b", created });
  }
  expect(statSync(join(fx.vaultRoot, "m/a/b")).isDirectory()).toBe(true);
  expect(statSync(join(fx.vaultRoot, "r/a/b")).isDirectory()).toBe(true);
});

test("create_folder parity: the same error code on both adapters", async () => {
  const fx = await fixture("p-mkdir-err");
  writeFileSync(join(fx.vaultRoot, "taken.md"), "x");
  const cases: [Record<string, unknown>, string, string][] = [
    [{ vault: "v", path: "taken.md" }, "/v1/vaults/v/folders/taken.md", "invalid_path"],
    [{ vault: "v", path: "a/../../out" }, "/v1/vaults/v/folders/a%2F..%2F..%2Fout", "invalid_path"],
    [{ vault: "nope", path: "x" }, "/v1/vaults/nope/folders/x", "vault_not_found"],
  ];
  for (const [args, url, code] of cases) {
    const mcp = await callMcp(fx, "create_folder", args);
    const rest = await callRestJson(fx, "PUT", url);
    expect(mcp.isError).toBe(true);
    expect(rest.isError).toBe(true);
    expect([(mcp.body as { code: string }).code, (rest.body as { code: string }).code]).toEqual([
      code,
      code,
    ]);
  }
});
