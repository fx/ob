import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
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

const BACKSLASHED = `${"a".repeat(200)}\\${"b".repeat(100)}.md`;

const LONG = `${"é".repeat(127)}x.md`;

type Answer = [string, ParityResult & { status?: number }];

async function everyFileOperation(fx: McpFixture, path: string): Promise<Answer[]> {
  const url = `/v1/vaults/v/files/${encodeURIComponent(path).replaceAll("%2F", "/")}`;
  const json = { "content-type": "application/json" };
  const edits = [{ old: "a", new: "b" }];
  return [
    ["GET", await callRestJson(fx, "GET", url)],
    ["read_file", await callMcp(fx, "read_file", { vault: "v", path })],
    ["PUT", await callRestJson(fx, "PUT", url, { headers: json, body: '{"content":"x"}' })],
    ["write_file", await callMcp(fx, "write_file", { vault: "v", path, content: "x" })],
    [
      "PATCH",
      await callRestJson(fx, "PATCH", url, { headers: json, body: JSON.stringify({ edits }) }),
    ],
    ["patch_file", await callMcp(fx, "patch_file", { vault: "v", path, edits })],
    [
      ":append",
      await callRestJson(fx, "POST", `${url}:append`, { headers: json, body: '{"content":"x"}' }),
    ],
    ["append_file", await callMcp(fx, "append_file", { vault: "v", path, content: "x" })],
  ];
}

function expectInvalidPath(results: Answer[]): void {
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
  const folders = ["dir.md", "folder", "image.png"];
  for (const name of folders) mkdirSync(join(fx.vaultRoot, "notes", name), { recursive: true });
  for (const name of folders) {
    const results = await everyFileOperation(fx, `notes/${name}`);
    expectInvalidPath(results.map(([op, r]) => [`${op} notes/${name}`, r]));
    expect(readdirSync(join(fx.vaultRoot, "notes", name))).toEqual([]);
  }
  expect(readdirSync(join(fx.vaultRoot, "notes")).sort()).toEqual([...folders].sort());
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

test("a backslash does not split a name over 255 bytes: invalid_path on every operation, REST and MCP", async () => {
  const fx = await makeParityFixture({ label: "p-ip-backslash" });
  cleanup.push(fx.stop);
  writeFileSync(join(fx.vaultRoot, "src.md"), "# Src");
  const enc = encodeURIComponent(BACKSLASHED);
  const json = { "content-type": "application/json" };
  const post = (url: string, body: unknown) =>
    callRestJson(fx, "POST", url, { headers: json, body: JSON.stringify(body) });
  expectInvalidPath(await everyFileOperation(fx, BACKSLASHED));
  expectInvalidPath([
    ["PUT folder", await callRestJson(fx, "PUT", `/v1/vaults/v/folders/${enc}`)],
    ["create_folder", await callMcp(fx, "create_folder", { vault: "v", path: BACKSLASHED })],
    ["DELETE", await callRestJson(fx, "DELETE", `/v1/vaults/v/paths/${enc}`)],
    ["delete", await callMcp(fx, "delete", { vault: "v", path: BACKSLASHED })],
    [":move to", await post("/v1/vaults/v/paths/src.md:move", { destination: BACKSLASHED })],
    [
      "move to",
      await callMcp(fx, "move", { vault: "v", path: "src.md", destination: BACKSLASHED }),
    ],
    [":copy to", await post("/v1/vaults/v/paths/src.md:copy", { destination: BACKSLASHED })],
    [
      "copy to",
      await callMcp(fx, "copy", { vault: "v", path: "src.md", destination: BACKSLASHED }),
    ],
    [":move from", await post(`/v1/vaults/v/paths/${enc}:move`, { destination: "dst.md" })],
    [
      "move from",
      await callMcp(fx, "move", { vault: "v", path: BACKSLASHED, destination: "dst.md" }),
    ],
    [":copy from", await post(`/v1/vaults/v/paths/${enc}:copy`, { destination: "dst.md" })],
    [
      "copy from",
      await callMcp(fx, "copy", { vault: "v", path: BACKSLASHED, destination: "dst.md" }),
    ],
  ]);
  expect(
    readdirSync(fx.vaultRoot)
      .filter((n) => !n.startsWith("."))
      .sort(),
  ).toEqual(["src.md"]);
});

test("a FIFO at the path is invalid_path for a read, a write, a patch, an append and a delete, REST and MCP, and does not hang", async () => {
  const fx = await makeParityFixture({ label: "p-ip-fifo" });
  cleanup.push(fx.stop);
  for (const name of ["pipe.md", "pipe.png"]) {
    expect(spawnSync("mkfifo", [join(fx.vaultRoot, name)]).status).toBe(0);
    const results: Answer[] = [
      ...(await everyFileOperation(fx, name)),
      ["DELETE", await callRestJson(fx, "DELETE", `/v1/vaults/v/paths/${name}`)],
      ["delete", await callMcp(fx, "delete", { vault: "v", path: name })],
    ];
    expect(results).toHaveLength(10);
    expectInvalidPath(results.map(([op, r]) => [`${op} ${name}`, r]));
    expect(lstatSync(join(fx.vaultRoot, name)).isFIFO()).toBe(true);
  }
});
