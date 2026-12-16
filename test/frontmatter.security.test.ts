import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { vaultPath } from "../src/vault/path.ts";
import { makeMcpFixture, waitFor } from "./mcp/helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

const PROBE = "__obFrontmatterSecurityProbe";

test("a ---js note sets nothing when indexed, read as JSON, or read through MCP", async () => {
  const fx = await makeMcpFixture({ label: "fm-security" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const text = `---js\n(globalThis.${PROBE} = "evaluated", {})\n---\n# Evil\n\nexecutable payload\n`;
  writeFileSync(join(fx.vaultRoot, "evil.md"), text);

  expect(await fx.indexer.reindex("v", vaultPath("evil.md"))).toEqual({ indexed: true });
  const hits = await fx.indexer.search("v", "executable payload", { mode: "fts" });
  expect(hits.some((h) => h.path === "evil.md")).toBe(true);
  for (const hit of hits) expect(hit.frontmatter).toEqual({});

  const res = await fx.app.request("/v1/vaults/v/files/evil.md", {
    headers: { accept: "application/json" },
  });
  expect(res.status).toBe(200);
  const rest = (await res.json()) as { content: string; frontmatter: unknown };
  expect(rest.content).toBe(text);
  expect(rest.frontmatter).toEqual({});

  const mcp = await fx.callTool("read_file", { vault: "v", path: "evil.md" });
  expect(mcp.isError).toBeUndefined();
  const parsed = mcp.parsed as { content: string; frontmatter: unknown };
  expect(parsed.content).toBe(text);
  expect(parsed.frontmatter).toEqual({});

  expect(Object.hasOwn(globalThis, PROBE)).toBe(false);
});
