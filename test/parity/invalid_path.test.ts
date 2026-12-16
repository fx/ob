import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { McpFixture } from "../mcp/helpers.ts";
import { type ParityResult, callMcp, callRestJson, makeParityFixture } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

const LONG = `${"é".repeat(127)}x.md`;

async function everyFileOperation(
  fx: McpFixture,
  path: string,
): Promise<[string, ParityResult & { status?: number }][]> {
  const url = `/v1/vaults/v/files/${encodeURIComponent(path).replaceAll("%2F", "/")}`;
  const json = { "content-type": "application/json" };
  return [
    ["GET", await callRestJson(fx, "GET", url)],
    ["read_file", await callMcp(fx, "read_file", { vault: "v", path })],
    ["PUT", await callRestJson(fx, "PUT", url, { headers: json, body: '{"content":"x"}' })],
    ["write_file", await callMcp(fx, "write_file", { vault: "v", path, content: "x" })],
    [
      "PATCH",
      await callRestJson(fx, "PATCH", url, {
        headers: json,
        body: JSON.stringify({ edits: [{ old: "a", new: "b" }] }),
      }),
    ],
    [
      "patch_file",
      await callMcp(fx, "patch_file", { vault: "v", path, edits: [{ old: "a", new: "b" }] }),
    ],
    [
      ":append",
      await callRestJson(fx, "POST", `${url}:append`, { headers: json, body: '{"content":"x"}' }),
    ],
    ["append_file", await callMcp(fx, "append_file", { vault: "v", path, content: "x" })],
  ];
}

function expectInvalidPath(results: [string, ParityResult & { status?: number }][]): void {
  for (const [name, r] of results) {
    expect({ name, isError: r.isError, code: (r.body as { code?: string }).code }).toEqual({
      name,
      isError: true,
      code: "invalid_path",
    });
    if (r.status !== undefined) expect({ name, status: r.status }).toEqual({ name, status: 400 });
  }
}

test("a folder in place of a file is invalid_path on every file operation, REST and MCP", async () => {
  const fx = await makeParityFixture({ label: "p-ip-folder" });
  cleanup.push(fx.stop);
  mkdirSync(join(fx.vaultRoot, "notes", "dir.md"), { recursive: true });
  expectInvalidPath(await everyFileOperation(fx, "notes/dir.md"));
  expect(readdirSync(join(fx.vaultRoot, "notes"))).toEqual(["dir.md"]);
  expect(readdirSync(join(fx.vaultRoot, "notes", "dir.md"))).toEqual([]);
});

test("a segment over 255 bytes is invalid_path on every file and folder operation, REST and MCP", async () => {
  const fx = await makeParityFixture({ label: "p-ip-long" });
  cleanup.push(fx.stop);
  expectInvalidPath(await everyFileOperation(fx, `notes/${LONG}`));
  const url = `/v1/vaults/v/folders/${encodeURIComponent(LONG)}`;
  expectInvalidPath([
    ["PUT folder", await callRestJson(fx, "PUT", url)],
    ["create_folder", await callMcp(fx, "create_folder", { vault: "v", path: LONG })],
  ]);
});

test("a FIFO at the path is invalid_path for a read, REST and MCP, and does not hang", async () => {
  const fx = await makeParityFixture({ label: "p-ip-fifo" });
  cleanup.push(fx.stop);
  expect(spawnSync("mkfifo", [join(fx.vaultRoot, "pipe.md")]).status).toBe(0);
  expectInvalidPath([
    ["GET", await callRestJson(fx, "GET", "/v1/vaults/v/files/pipe.md")],
    ["read_file", await callMcp(fx, "read_file", { vault: "v", path: "pipe.md" })],
  ]);
});
