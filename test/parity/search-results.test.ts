import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chunkMarkdown } from "../../src/indexer/chunker.ts";
import type { SearchMode } from "../../src/indexer/store.ts";
import { vaultPath } from "../../src/vault/path.ts";
import type { McpFixture } from "../mcp/helpers.ts";
import { callMcp, callRestJson, makeParityFixture, waitFor } from "./helpers.ts";

const NOTE_PATH = "notes/kettle.md";
const NOTE = [
  "---",
  "title: Kettle care",
  "tags: [home]",
  "---",
  "# Kitchen",
  "",
  "## Kettle",
  "",
  "Descaling the kettle monthly #chores/kitchen, see [[vinegar]] and [[notes/water|water]].",
  "",
].join("\n");

let fx: McpFixture;

beforeAll(async () => {
  fx = await makeParityFixture({ label: "p-search-results" });
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  writeFileSync(join(fx.vaultRoot, "tea.md"), "# Tea\n\nSteeping times for green tea.");
  await fx.indexer.reindex("v", vaultPath("tea.md"));
  mkdirSync(join(fx.vaultRoot, "notes"), { recursive: true });
  writeFileSync(join(fx.vaultRoot, NOTE_PATH), NOTE);
  await fx.indexer.reindex("v", vaultPath(NOTE_PATH));
});

afterAll(async () => {
  await fx.stop();
});

interface Hit {
  path: string;
  chunkIndex: number;
  headingPath: string[];
  text: string;
  score: number;
  frontmatter: Record<string, unknown>;
  links: string[];
  tags: string[];
}

async function both(body: { query: string; mode: SearchMode; limit: number }): Promise<Hit[]> {
  const mcp = await callMcp(fx, "search", { vault: "v", ...body });
  const rest = await callRestJson(fx, "POST", "/v1/vaults/v/search", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(mcp.isError).toBe(false);
  expect(rest.status).toBe(200);
  expect(mcp.body).toEqual(rest.body);
  return (rest.body as { hits: Hit[] }).hits;
}

for (const mode of ["hybrid", "vector", "fts"] as const) {
  test(`parity: a ${mode} hit carries every stored field on REST and MCP`, async () => {
    const chunk = chunkMarkdown(NOTE, NOTE_PATH).find((c) => c.text.startsWith("Descaling"));
    if (chunk === undefined) throw new Error("note produced no body chunk");
    expect(chunk.headingPath.length).toBeGreaterThan(1);
    expect(chunk.links.length).toBeGreaterThan(0);
    expect(chunk.tags.length).toBeGreaterThan(0);
    const hits = await both({ query: "descaling kettle monthly", mode, limit: 10 });
    const hit = hits.find((h) => h.path === NOTE_PATH && h.chunkIndex === chunk.index);
    expect(hit).toBeDefined();
    expect(hit).toEqual({
      path: NOTE_PATH,
      chunkIndex: chunk.index,
      headingPath: [...chunk.headingPath],
      text: chunk.text,
      score: hit?.score ?? -1,
      frontmatter: chunk.frontmatter,
      links: [...chunk.links],
      tags: [...chunk.tags],
    });
  });
}

for (const query of ["*", "->", "   ", '"', "🙂"]) {
  test(`parity: ${JSON.stringify(query)} gives fts no hits and hybrid the vector hits`, async () => {
    expect(await both({ query, mode: "fts", limit: 10 })).toEqual([]);
    const vector = await both({ query, mode: "vector", limit: 10 });
    const hybrid = await both({ query, mode: "hybrid", limit: 10 });
    expect(vector.length).toBeGreaterThan(0);
    expect(hybrid.map((h) => h.path).sort()).toEqual(vector.map((h) => h.path).sort());
  });
}
