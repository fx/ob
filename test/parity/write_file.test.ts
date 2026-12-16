import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { callMcp, callRestJson, makeParityFixture, waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

test("write_file Markdown parity (indexed=true on both)", async () => {
  const fx = await makeParityFixture({ label: "p-wf-md" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const mcp = await callMcp(fx, "write_file", {
    vault: "v",
    path: "via-mcp.md",
    content: "# from mcp",
  });
  const rest = await callRestJson(fx, "PUT", "/v1/vaults/v/files/via-rest.md", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "# from rest" }),
  });
  expect(mcp.isError).toBe(false);
  expect(rest.isError).toBe(false);
  expect((mcp.body as { indexed: boolean; created: boolean }).indexed).toBe(true);
  expect((mcp.body as { indexed: boolean; created: boolean }).created).toBe(true);
  expect((rest.body as { indexed: boolean; created: boolean }).indexed).toBe(true);
  const mcpKeys = Object.keys(mcp.body as object).sort();
  const restKeys = Object.keys(rest.body as object).sort();
  expect(mcpKeys).toEqual(restKeys);
});

test("write_file binary parity (no indexer call from either)", async () => {
  const fx = await makeParityFixture({ label: "p-wf-bin" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const mcp = await callMcp(fx, "write_file", {
    vault: "v",
    path: "mcp.bin",
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
    contentType: "application/octet-stream",
  });
  const rest = await callRestJson(fx, "PUT", "/v1/vaults/v/files/rest.bin", {
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });
  expect((mcp.body as { indexed: boolean }).indexed).toBe(false);
  expect((rest.body as { indexed: boolean }).indexed).toBe(false);
  expect(readFileSync(join(fx.vaultRoot, "mcp.bin"))).toEqual(Buffer.from(bytes));
  expect(readFileSync(join(fx.vaultRoot, "rest.bin"))).toEqual(Buffer.from(bytes));
});

test("write_file frontmatter on a non-Markdown path parity (unsupported_media_type)", async () => {
  const fx = await makeParityFixture({ label: "p-wf-fm-txt" });
  cleanup.push(fx.stop);
  const mcp = await callMcp(fx, "write_file", {
    vault: "v",
    path: "mcp.txt",
    content: "body",
    frontmatter: { title: "hi" },
  });
  const rest = await callRestJson(fx, "PUT", "/v1/vaults/v/files/rest.txt", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "body", frontmatter: { title: "hi" } }),
  });
  expect(mcp.isError).toBe(true);
  expect(rest.status).toBe(415);
  expect((mcp.body as { code: string }).code).toBe("unsupported_media_type");
  expect((rest.body as { code: string }).code).toBe("unsupported_media_type");
  expect(existsSync(join(fx.vaultRoot, "mcp.txt"))).toBe(false);
  expect(existsSync(join(fx.vaultRoot, "rest.txt"))).toBe(false);
});

test("write_file binary base64 with frontmatter on a non-Markdown path parity", async () => {
  const fx = await makeParityFixture({ label: "p-wf-fm-bin" });
  cleanup.push(fx.stop);
  const mcp = await callMcp(fx, "write_file", {
    vault: "v",
    path: "notes.txt",
    content: Buffer.from([0x23, 0xe9, 0xff, 0x00]).toString("base64"),
    encoding: "base64",
    frontmatter: { title: "hi" },
  });
  const rest = await callRestJson(fx, "PUT", "/v1/vaults/v/files/notes.txt", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "#\u00e9", frontmatter: { title: "hi" } }),
  });
  expect(rest.status).toBe(415);
  expect((mcp.body as { code: string }).code).toBe("unsupported_media_type");
  expect((rest.body as { code: string }).code).toBe("unsupported_media_type");
  expect(existsSync(join(fx.vaultRoot, "notes.txt"))).toBe(false);
});

test("write_file malformed content with frontmatter on a non-Markdown path parity", async () => {
  const fx = await makeParityFixture({ label: "p-wf-fm-bad" });
  cleanup.push(fx.stop);
  const mcp = await callMcp(fx, "write_file", {
    vault: "v",
    path: "notes.txt",
    content: "not base64!",
    encoding: "base64",
    frontmatter: { title: "hi" },
  });
  const rest = await callRestJson(fx, "PUT", "/v1/vaults/v/files/notes.txt", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: 5, frontmatter: { title: "hi" } }),
  });
  expect((mcp.body as { code: string }).code).toBe("invalid_input");
  expect((rest.body as { code: string }).code).toBe("invalid_input");
  expect(existsSync(join(fx.vaultRoot, "notes.txt"))).toBe(false);
});

test("write_file frontmatter to an unknown vault parity (vault_not_found)", async () => {
  const fx = await makeParityFixture({ label: "p-wf-fm-novault" });
  cleanup.push(fx.stop);
  const mcp = await callMcp(fx, "write_file", {
    vault: "nope",
    path: "notes.txt",
    content: Buffer.from([0x23, 0xe9]).toString("base64"),
    encoding: "base64",
    frontmatter: { title: "hi" },
  });
  const rest = await callRestJson(fx, "PUT", "/v1/vaults/nope/files/notes.txt", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "x", frontmatter: { title: "hi" } }),
  });
  expect((mcp.body as { code: string }).code).toBe("vault_not_found");
  expect((rest.body as { code: string }).code).toBe("vault_not_found");
});
