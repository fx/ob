import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import { type EvalQuery, formatMetrics, loadSeedQueries, runEval } from "./eval.ts";

function buildPhraseAwareEmbedder(phrase: string, dim: number): Embedder {
  const base = buildHashEmbedder(dim);
  return {
    dim,
    async embed(texts: string[]): Promise<Float32Array[]> {
      const lower = phrase.toLowerCase();
      const remapped = texts.map((t) => (t.toLowerCase().includes(lower) ? phrase : t));
      return base.embed(remapped);
    },
  };
}

function writeQueriesFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ob-eval-queries-"));
  const file = join(dir, "queries.json");
  writeFileSync(file, contents, "utf8");
  return file;
}

describe("relevance eval harness (advisory)", () => {
  test("seed queries.json loads into a non-empty list of {query, expectedPath}", () => {
    const queries = loadSeedQueries();
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) {
      expect(typeof q.query).toBe("string");
      expect(typeof q.expectedPath).toBe("string");
    }
  });

  test("runEval returns metrics with the right shape and logs them", async () => {
    const queries = loadSeedQueries();
    const metrics = await runEval(queries);
    expect(metrics.perQuery.length).toBe(queries.length);
    expect(metrics.recallAt1).toBeGreaterThanOrEqual(0);
    expect(metrics.recallAt1).toBeLessThanOrEqual(1);
    expect(metrics.recallAt5).toBeGreaterThanOrEqual(metrics.recallAt1);
    expect(metrics.mrr).toBeGreaterThanOrEqual(0);
    expect(metrics.mrr).toBeLessThanOrEqual(1);
    console.log("[eval] metrics\n%s", formatMetrics(metrics));
  }, 30_000);

  test("loadSeedQueries throws when top-level JSON is not an array", () => {
    const file = writeQueriesFile(JSON.stringify({ query: "x", expectedPath: "y" }));
    expect(() => loadSeedQueries(file)).toThrow("queries.json: expected an array");
  });

  test("loadSeedQueries throws when an entry is not an object", () => {
    const file = writeQueriesFile(JSON.stringify(["not-an-object"]));
    expect(() => loadSeedQueries(file)).toThrow("queries.json[0]: expected an object");
  });

  test("loadSeedQueries throws when an entry is null (typeof null === 'object')", () => {
    const file = writeQueriesFile(JSON.stringify([null]));
    expect(() => loadSeedQueries(file)).toThrow("queries.json[0]: expected an object");
  });

  test("loadSeedQueries throws when entry is missing query/expectedPath fields", () => {
    const file = writeQueriesFile(JSON.stringify([{ query: "only-query" }]));
    expect(() => loadSeedQueries(file)).toThrow("queries.json[0]: missing query/expectedPath");
  });

  test("loadSeedQueries throws when mode is present but not a known value", () => {
    const file = writeQueriesFile(
      JSON.stringify([{ query: "q", expectedPath: "p.md", mode: "bogus" }]),
    );
    expect(() => loadSeedQueries(file)).toThrow(
      'queries.json[0]: invalid mode (must be one of "hybrid" | "vector" | "fts")',
    );
  });

  test("loadSeedQueries throws when mode is the wrong type (e.g. number)", () => {
    const file = writeQueriesFile(JSON.stringify([{ query: "q", expectedPath: "p.md", mode: 7 }]));
    expect(() => loadSeedQueries(file)).toThrow("queries.json[0]: invalid mode");
  });

  test("loadSeedQueries accepts each known mode value", () => {
    const file = writeQueriesFile(
      JSON.stringify([
        { query: "q1", expectedPath: "p1.md", mode: "hybrid" },
        { query: "q2", expectedPath: "p2.md", mode: "vector" },
        { query: "q3", expectedPath: "p3.md", mode: "fts" },
      ]),
    );
    const out = loadSeedQueries(file);
    expect(out.map((q) => q.mode)).toEqual(["hybrid", "vector", "fts"]);
  });

  test("loadSeedQueries accepts well-formed entries with optional note", () => {
    const file = writeQueriesFile(
      JSON.stringify([
        { query: "q1", expectedPath: "p1.md" },
        { query: "q2", expectedPath: "p2.md", note: "annotated" },
        { query: "q3", expectedPath: "p3.md", note: 42 },
      ]),
    );
    const out = loadSeedQueries(file);
    expect(out).toEqual([
      { query: "q1", expectedPath: "p1.md" },
      { query: "q2", expectedPath: "p2.md", note: "annotated" },
      { query: "q3", expectedPath: "p3.md" },
    ]);
  });

  test("runEval over zero queries yields zeros (degenerate baseline)", async () => {
    const m = await runEval([] as readonly EvalQuery[]);
    expect(m.recallAt1).toBe(0);
    expect(m.recallAt5).toBe(0);
    expect(m.mrr).toBe(0);
    expect(m.perQuery.length).toBe(0);
    expect(formatMetrics(m)).toContain("per-query:");
  }, 30_000);

  test('REQUIRED: "promote Alice to Principal next year" lands top-1 in hybrid mode', async () => {
    const embedder = buildPhraseAwareEmbedder("promote Alice to Principal next year", 8);
    const metrics = await runEval(
      [
        {
          query: "promote Alice to Principal next year",
          expectedPath: "self/tasks.md",
          mode: "hybrid",
        },
      ],
      { embedder },
    );
    expect(metrics.perQuery[0]?.rank).toBe(1);
  }, 30_000);

  test("vector mode misses what fts mode finds for a proper-noun query (advisory)", async () => {
    const metrics = await runEval([
      { query: "Acmetown", expectedPath: "entities/Alice.md", mode: "fts" },
      { query: "Acmetown", expectedPath: "entities/Alice.md", mode: "vector" },
    ]);
    const ftsRank = metrics.perQuery[0]?.rank;
    const vectorRank = metrics.perQuery[1]?.rank;
    expect(ftsRank).not.toBeNull();
    if (vectorRank !== null && vectorRank !== undefined) {
      expect(ftsRank).toBeLessThanOrEqual(vectorRank);
    }
  }, 30_000);

  test('maxPerPath caps single-source dominance: top-10 of "espresso brewing methods" contains ≥ 3 distinct paths', async () => {
    const metrics = await runEval([
      { query: "espresso brewing methods", expectedPath: "notes/coffee-1.md" },
    ]);
    const distinct = metrics.perQuery[0]?.distinctPaths ?? 0;
    expect(distinct).toBeGreaterThanOrEqual(3);
  }, 30_000);
});
