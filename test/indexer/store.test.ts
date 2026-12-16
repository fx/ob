import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import {
  clearStoreDir,
  FTS_INDEX_THRESHOLD,
  openVaultStore,
  PIPELINE_VERSION,
  PipelineVersionMismatchError,
  pipelineVersionPath,
  readPipelineVersion,
  reconcileStore,
  StoreDimensionMismatchError,
  type StoreRow,
  VECTOR_INDEX_THRESHOLD,
  writePipelineVersion,
} from "../../src/indexer/store.ts";
import { createLogger } from "../../src/log.ts";
import { tempDir } from "../helpers/tmp.ts";

function tmpDir(label: string): string {
  return tempDir(label);
}

function row(over: Partial<StoreRow> = {}): StoreRow {
  return {
    path: "a.md",
    chunkIndex: 0,
    headingPath: ["H1"],
    text: "hello",
    embedText: "a.md\nH1\n\nhello",
    frontmatter: {},
    links: [],
    tags: [],
    mtimeMs: 1,
    sha256: "x",
    vector: Float32Array.from([1, 0, 0, 0]),
    ...over,
  };
}

const TEST_MODEL = { dim: 4, model: { provider: "transformers", model: "m" } } as const;

type Row = Record<string, unknown>;

function decoratingConnect(decorate: (table: lancedb.Table) => void): typeof lancedb.connect {
  return (async (...args: Parameters<typeof lancedb.connect>) => {
    const db = await lancedb.connect(...args);
    const opened = db as unknown as Record<
      "openTable" | "createEmptyTable",
      (...a: unknown[]) => Promise<lancedb.Table>
    >;
    for (const name of ["openTable", "createEmptyTable"] as const) {
      const orig = opened[name].bind(db);
      opened[name] = async (...a) => {
        const table = await orig(...a);
        decorate(table);
        return table;
      };
    }
    return db;
  }) as typeof lancedb.connect;
}

function rewritingRows(rewrite: (row: Row, index: number) => void): (table: lancedb.Table) => void {
  const wrap = <Q extends { toArray: lancedb.Query["toArray"] }>(q: Q): Q => {
    const toArray = q.toArray.bind(q);
    q.toArray = async (...a) => {
      const rows = (await toArray(...a)) as Row[];
      return rows.map((r, i) => {
        const copy = { ...r };
        rewrite(copy, i);
        return copy;
      });
    };
    return q;
  };
  return (table) => {
    const query = table.query.bind(table);
    const vectorSearch = table.vectorSearch.bind(table);
    const search = table.search.bind(table);
    table.query = () => wrap(query());
    table.vectorSearch = (...a) => wrap(vectorSearch(...a));
    table.search = (...a) => wrap(search(...a));
  };
}

describe("openVaultStore", () => {
  test("create + insert + search round-trip", async () => {
    const dir = tmpDir("store-rt");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ path: "a.md", text: "coffee" })]);
    await store.upsert("b.md", [
      row({ path: "b.md", text: "tea", vector: Float32Array.from([0, 1, 0, 0]) }),
    ]);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 5 });
    expect(hits.length).toBe(2);
    expect(hits[0]?.path).toBe("a.md");
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
    expect(await store.documentCount()).toBe(2);
    expect(await store.chunkCount()).toBe(2);
    void store.close();
  });

  test("upsert is delete+insert: replacing a path drops old chunks", async () => {
    const dir = tmpDir("store-replace");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [
      row({ chunkIndex: 0 }),
      row({ chunkIndex: 1, vector: Float32Array.from([0, 1, 0, 0]) }),
    ]);
    expect(await store.chunkCount()).toBe(2);
    await store.upsert("a.md", [row({ chunkIndex: 0, text: "replaced" })]);
    expect(await store.chunkCount()).toBe(1);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 1 });
    expect(hits[0]?.text).toBe("replaced");
    void store.close();
  });

  test("upsert with empty rows array is a no-op delete", async () => {
    const dir = tmpDir("store-empty-upsert");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row()]);
    expect(await store.chunkCount()).toBe(1);
    await store.upsert("a.md", []);
    expect(await store.chunkCount()).toBe(0);
    void store.close();
  });

  test("drop removes rows for a path", async () => {
    const dir = tmpDir("store-drop");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row()]);
    await store.upsert("b.md", [row({ path: "b.md", vector: Float32Array.from([0, 1, 0, 0]) })]);
    expect(await store.chunkCount()).toBe(2);
    await store.drop("a.md");
    expect(await store.chunkCount()).toBe(1);
    void store.close();
  });

  test("search applies pathPrefix filter", async () => {
    const dir = tmpDir("store-pp");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("notes/a.md", [row({ path: "notes/a.md" })]);
    await store.upsert("other/b.md", [
      row({ path: "other/b.md", vector: Float32Array.from([1, 0, 0, 0]) }),
    ]);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), {
      limit: 5,
      filter: { pathPrefix: "notes/" },
    });
    expect(hits.map((h) => h.path)).toEqual(["notes/a.md"]);
    void store.close();
  });

  test("pathPrefix is a literal prefix — `_` and `%` are not LIKE wildcards", async () => {
    const dir = tmpDir("store-prefix-literal");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("notes_2026/a.md", [row({ path: "notes_2026/a.md" })]);
    await store.upsert("notesA2026/b.md", [
      row({ path: "notesA2026/b.md", vector: Float32Array.from([0, 1, 0, 0]) }),
    ]);
    await store.upsert("100%/c.md", [
      row({ path: "100%/c.md", vector: Float32Array.from([0, 0, 1, 0]) }),
    ]);
    const hitsUnderscore = await store.search(Float32Array.from([1, 0, 0, 0]), {
      limit: 5,
      filter: { pathPrefix: "notes_2026/" },
    });
    expect(hitsUnderscore.map((h) => h.path)).toEqual(["notes_2026/a.md"]);
    const hitsPercent = await store.search(Float32Array.from([1, 0, 0, 0]), {
      limit: 5,
      filter: { pathPrefix: "100%/" },
    });
    expect(hitsPercent.map((h) => h.path)).toEqual(["100%/c.md"]);
    void store.close();
  });

  test("indexedPaths returns distinct paths under a literal prefix, never a sibling folder", async () => {
    const dir = tmpDir("store-indexed-paths");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("folder/a.md", [
      row({ path: "folder/a.md" }),
      row({ path: "folder/a.md", chunkIndex: 1 }),
    ]);
    await store.upsert("folder/sub/b.md", [row({ path: "folder/sub/b.md" })]);
    await store.upsert("folder-x/c.md", [row({ path: "folder-x/c.md" })]);
    await store.upsert("folder.md", [row({ path: "folder.md" })]);
    expect(await store.indexedPaths("folder/")).toEqual(["folder/a.md", "folder/sub/b.md"]);
    expect(await store.indexedPaths("nothing/")).toEqual([]);
    expect((await store.indexedPaths("")).length).toBe(4);
    void store.close();
  });

  test("indexedPaths treats SQL wildcard and quote characters literally", async () => {
    const dir = tmpDir("store-indexed-paths-wild");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    for (const p of ["a_b/x.md", "aXb/y.md", "c%d/x.md", "cZZd/y.md", "it's/x.md", "its/y.md"]) {
      await store.upsert(p, [row({ path: p })]);
    }
    expect(await store.indexedPaths("a_b/")).toEqual(["a_b/x.md"]);
    expect(await store.indexedPaths("c%d/")).toEqual(["c%d/x.md"]);
    expect(await store.indexedPaths("it's/")).toEqual(["it's/x.md"]);
    void store.close();
  });

  test("upsert is atomic — search never observes a missing path", async () => {
    const dir = tmpDir("store-upsert-atomic");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ chunkIndex: 0 }), row({ chunkIndex: 1 })]);

    let searches = 0;
    let observedZero = false;
    const stop = { value: false };
    const searcher = (async (): Promise<void> => {
      while (!stop.value) {
        const hits = await store.search(Float32Array.from([1, 0, 0, 0]), {
          limit: 10,
          filter: { pathPrefix: "a.md" },
        });
        if (hits.length === 0) observedZero = true;
        searches++;
      }
    })();

    for (let i = 0; i < 20; i++) {
      await store.upsert("a.md", [
        row({ chunkIndex: 0 }),
        row({ chunkIndex: 1 }),
        row({ chunkIndex: 2 }),
      ]);
      await store.upsert("a.md", [row({ chunkIndex: 0 }), row({ chunkIndex: 1 })]);
    }
    stop.value = true;
    await searcher;
    expect(searches).toBeGreaterThan(0);
    expect(observedZero).toBe(false);
    void store.close();
  }, 15_000);

  test("upsert with smaller new set deletes the trailing chunks", async () => {
    const dir = tmpDir("store-merge-shrink");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const five: StoreRow[] = [];
    for (let i = 0; i < 5; i++) five.push(row({ chunkIndex: i }));
    await store.upsert("a.md", five);
    expect(await store.chunkCount()).toBe(5);
    await store.upsert("a.md", [
      row({ chunkIndex: 0 }),
      row({ chunkIndex: 1 }),
      row({ chunkIndex: 2 }),
    ]);
    expect(await store.chunkCount()).toBe(3);
    void store.close();
  });

  test("fingerprint round-trips mtimeMs and sha256", async () => {
    const dir = tmpDir("store-fp");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ mtimeMs: 12345, sha256: "abc" })]);
    const fp = await store.fingerprint("a.md");
    expect(fp).toEqual({ mtimeMs: 12345, sha256: "abc" });
    expect(await store.fingerprint("missing.md")).toBeUndefined();
    void store.close();
  });

  test("fingerprints() returns one entry per distinct path", async () => {
    const dir = tmpDir("store-fps");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [
      row({ chunkIndex: 0, mtimeMs: 100, sha256: "h0" }),
      row({ chunkIndex: 1, mtimeMs: 100, sha256: "h0" }),
    ]);
    await store.upsert("b.md", [row({ path: "b.md", mtimeMs: 200, sha256: "h1" })]);
    const all = await store.fingerprints();
    expect(all.size).toBe(2);
    expect(all.get("a.md")).toEqual({ mtimeMs: 100, sha256: "h0" });
    expect(all.get("b.md")).toEqual({ mtimeMs: 200, sha256: "h1" });
    void store.close();
  });

  test("search applies tag filter", async () => {
    const dir = tmpDir("store-tag");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ tags: ["alpha"] })]);
    await store.upsert("b.md", [
      row({ path: "b.md", tags: ["beta"], vector: Float32Array.from([0, 1, 0, 0]) }),
    ]);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), {
      limit: 5,
      filter: { tag: "alpha" },
    });
    expect(hits.map((h) => h.path)).toEqual(["a.md"]);
    void store.close();
  });

  test("search applies pathPrefix AND tag filters together", async () => {
    const dir = tmpDir("store-both");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("notes/a.md", [row({ path: "notes/a.md", tags: ["x"] })]);
    await store.upsert("notes/b.md", [
      row({ path: "notes/b.md", tags: ["y"], vector: Float32Array.from([0, 1, 0, 0]) }),
    ]);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), {
      limit: 5,
      filter: { pathPrefix: "notes/", tag: "x" },
    });
    expect(hits.map((h) => h.path)).toEqual(["notes/a.md"]);
    void store.close();
  });

  test("search default limit is 20", async () => {
    const dir = tmpDir("store-limit");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const rows: StoreRow[] = [];
    for (let i = 0; i < 30; i++) {
      rows.push(row({ chunkIndex: i, vector: Float32Array.from([1, i / 100, 0, 0]) }));
    }
    await store.upsert("big.md", rows);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]));
    expect(hits.length).toBe(20);
    void store.close();
  });

  test("frontmatter round-trips through JSON", async () => {
    const dir = tmpDir("store-fm");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ frontmatter: { title: "X", n: 1 } })]);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 1 });
    expect(hits[0]?.frontmatter).toEqual({ title: "X", n: 1 });
    void store.close();
  });

  test("documentCount is distinct over paths even with multiple chunks per file", async () => {
    const dir = tmpDir("store-doc");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ chunkIndex: 0 }), row({ chunkIndex: 1 })]);
    await store.upsert("b.md", [row({ path: "b.md", chunkIndex: 0 })]);
    expect(await store.documentCount()).toBe(2);
    expect(await store.chunkCount()).toBe(3);
    void store.close();
  });

  test("dimension mismatch on open throws with both dims in message", async () => {
    const dir = tmpDir("store-mismatch");
    const s1 = await openVaultStore({ dataDir: dir, slug: "v", dim: 384 });
    void s1.close();
    let err: unknown;
    try {
      await openVaultStore({ dataDir: dir, slug: "v", dim: 1536 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect((err as Error).message).toContain("384");
    expect((err as Error).message).toContain("1536");
    expect((err as StoreDimensionMismatchError).tableDim).toBe(384);
    expect((err as StoreDimensionMismatchError).providerDim).toBe(1536);
  });

  test("re-opening the same dim is fine", async () => {
    const dir = tmpDir("store-reopen");
    const s1 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await s1.upsert("a.md", [row()]);
    void s1.close();
    const s2 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    expect(await s2.chunkCount()).toBe(1);
    void s2.close();
  });

  test("VECTOR_INDEX_THRESHOLD is the documented value", () => {
    expect(VECTOR_INDEX_THRESHOLD).toBe(256);
  });

  test("clearStoreDir removes a tmp lancedb dir", () => {
    const dir = tmpDir("store-clear");
    writeFileSync(join(dir, "table.lance"), "x");
    clearStoreDir(dir);
    expect(existsSync(dir)).toBe(false);
    clearStoreDir(dir);
    expect(existsSync(dir)).toBe(false);
  });

  test("opens an existing store missing a vector field as a corrupt-table mismatch", async () => {
    const dir = tmpDir("store-corrupt");
    const s1 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    void s1.close();
    const connect = decoratingConnect((table) => {
      const schema = table.schema.bind(table);
      table.schema = async () => {
        const real = await schema();
        return Object.assign(Object.create(real), {
          fields: real.fields.filter((f) => f.name !== "vector"),
        });
      };
    });
    let err: unknown;
    try {
      await openVaultStore({ dataDir: dir, slug: "v", dim: 4, connect });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect((err as StoreDimensionMismatchError).tableDim).toBe(0);
    expect((err as StoreDimensionMismatchError).providerDim).toBe(4);
  });
});

describe("tagCounts", () => {
  test("counts distinct documents per tag across multi-chunk documents", async () => {
    const dir = tmpDir("store-tags");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [
      row({ chunkIndex: 0, tags: ["todo"] }),
      row({ chunkIndex: 1, tags: ["todo"] }),
      row({ chunkIndex: 2, tags: [] }),
    ]);
    await store.upsert("work/b.md", [
      row({ path: "work/b.md", chunkIndex: 0, tags: ["todo", "project/alpha"] }),
    ]);
    await store.upsert("c.md", [row({ path: "c.md", tags: ["project", "Project"] })]);
    const counts = await store.tagCounts();
    expect(Object.fromEntries(counts)).toEqual({
      todo: 2,
      "project/alpha": 1,
      project: 1,
      Project: 1,
    });
    void store.close();
  });

  test("a path prefix counts only documents under it", async () => {
    const dir = tmpDir("store-tags-prefix");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ tags: ["todo"] })]);
    await store.upsert("work/b.md", [row({ path: "work/b.md", tags: ["todo", "project/alpha"] })]);
    await store.upsert("c.md", [row({ path: "c.md", tags: ["project"] })]);
    expect(Object.fromEntries(await store.tagCounts("work/"))).toEqual({
      todo: 1,
      "project/alpha": 1,
    });
    expect((await store.tagCounts("")).size).toBe(3);
    expect((await store.tagCounts("nowhere/")).size).toBe(0);
    void store.close();
  });

  test("the prefix is literal — `_`, `%`, and `'` are ordinary characters", async () => {
    const dir = tmpDir("store-tags-literal");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("notes_2026/a.md", [row({ path: "notes_2026/a.md", tags: ["under"] })]);
    await store.upsert("notesA2026/b.md", [row({ path: "notesA2026/b.md", tags: ["letter"] })]);
    await store.upsert("100%/c.md", [row({ path: "100%/c.md", tags: ["percent"] })]);
    await store.upsert("1000/d.md", [row({ path: "1000/d.md", tags: ["digits"] })]);
    await store.upsert("it's/e.md", [row({ path: "it's/e.md", tags: ["quote"] })]);
    expect([...(await store.tagCounts("notes_2026/")).keys()]).toEqual(["under"]);
    expect([...(await store.tagCounts("100%/")).keys()]).toEqual(["percent"]);
    expect([...(await store.tagCounts("it's/")).keys()]).toEqual(["quote"]);
    void store.close();
  });

  test("an empty table has no tags", async () => {
    const dir = tmpDir("store-tags-empty");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    expect((await store.tagCounts()).size).toBe(0);
    expect((await store.tagCounts("x/")).size).toBe(0);
    void store.close();
  });

  test("a dropped document's tags are no longer counted", async () => {
    const dir = tmpDir("store-tags-drop");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row({ tags: ["gone"] })]);
    await store.upsert("b.md", [row({ path: "b.md", tags: ["kept"] })]);
    await store.drop("a.md");
    expect(Object.fromEntries(await store.tagCounts())).toEqual({ kept: 1 });
    void store.close();
  });
});

describe("auto-build vector index", () => {
  test("creating ≥ 256 rows triggers createIndex; reopening sees it as built", async () => {
    const dir = tmpDir("store-idx");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const rows: StoreRow[] = [];
    for (let i = 0; i < 300; i++) {
      rows.push(
        row({
          chunkIndex: i,
          vector: Float32Array.from([Math.cos(i), Math.sin(i), 0, 0]),
        }),
      );
    }
    await store.upsert("big.md", rows);
    expect(await store.chunkCount()).toBe(300);
    await store.upsert("big2.md", [
      row({ path: "big2.md", chunkIndex: 0, vector: Float32Array.from([1, 0, 0, 0]) }),
    ]);
    expect(await store.chunkCount()).toBe(301);
    void store.close();

    const store2 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    expect(await store2.chunkCount()).toBe(301);
    void store2.close();
  }, 60_000);
});

describe("embed_text column (change 0007)", () => {
  test("rowToInsert persists embedText and mergeInsert preserves it", async () => {
    const dir = tmpDir("store-embed-text");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const stored: StoreRow = row({
      path: "notes/alice.md",
      text: "Strong cross-team adoption",
      embedText: "notes/alice.md\nReviews > 2026\n\nStrong cross-team adoption",
      headingPath: ["Reviews", "2026"],
    });
    await store.upsert("notes/alice.md", [stored]);
    await store.upsert("notes/alice.md", [stored]);
    expect(await store.chunkCount()).toBe(1);
    void store.close();
    const lance = await import("@lancedb/lancedb");
    const db = await lance.connect(`${dir}/lancedb`);
    const table = await db.openTable("v");
    const rows = (await table.query().toArray()) as Record<string, unknown>[];
    expect(rows.length).toBe(1);
    expect(rows[0]?.embed_text).toBe(
      "notes/alice.md\nReviews > 2026\n\nStrong cross-team adoption",
    );
    expect(rows[0]?.text).toBe("Strong cross-team adoption");
  });

  test("schema declares embed_text as a non-null Utf8 column", async () => {
    const dir = tmpDir("store-embed-schema");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    void store.close();
    const lance = await import("@lancedb/lancedb");
    const db = await lance.connect(`${dir}/lancedb`);
    const table = await db.openTable("v");
    const sch = await table.schema();
    const field = sch.fields.find((f) => f.name === "embed_text");
    expect(field).toBeDefined();
    expect(field?.nullable).toBe(false);
    expect(String(field?.type)).toContain("Utf8");
  });
});

describe("pipeline-version sidecar", () => {
  test("PIPELINE_VERSION is the documented value (3)", () => {
    expect(PIPELINE_VERSION).toBe(3);
  });

  test("read returns undefined when sidecar missing; write creates it", () => {
    const dir = tmpDir("pv-rw");
    expect(readPipelineVersion(dir)).toBeUndefined();
    writePipelineVersion(dir, 7);
    expect(existsSync(pipelineVersionPath(dir))).toBe(true);
    expect(readPipelineVersion(dir)).toBe(7);
  });

  test("read returns undefined for malformed contents", () => {
    const dir = tmpDir("pv-bad");
    writePipelineVersion(dir, 1);
    writeFileSync(pipelineVersionPath(dir), "not-an-int\n", "utf8");
    expect(readPipelineVersion(dir)).toBeUndefined();
  });

  test("read returns undefined for non-canonical integer (e.g. '1abc')", () => {
    const dir = tmpDir("pv-non-canon");
    writePipelineVersion(dir, 1);
    writeFileSync(pipelineVersionPath(dir), "1abc\n", "utf8");
    expect(readPipelineVersion(dir)).toBeUndefined();
  });

  test("reconcile: missing sidecar bumps to current version (no tables to drop)", async () => {
    const dir = tmpDir("pv-fresh");
    await reconcileStore({
      dataDir: dir,
      ...TEST_MODEL,
      slugs: ["v"],
      logger: createLogger({ level: "error", write: () => undefined }),
    });
    expect(readPipelineVersion(dir)).toBe(PIPELINE_VERSION);
  });

  test("reconcile: equal version is a no-op", async () => {
    const dir = tmpDir("pv-equal");
    writePipelineVersion(dir, PIPELINE_VERSION);
    const before = readFileSync(pipelineVersionPath(dir), "utf8");
    await reconcileStore({ dataDir: dir, ...TEST_MODEL, slugs: ["v"] });
    const after = readFileSync(pipelineVersionPath(dir), "utf8");
    expect(after).toBe(before);
  });

  test("reconcile: older version drops every per-vault table and bumps", async () => {
    const dir = tmpDir("pv-old-to-new");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row()]);
    expect(await store.chunkCount()).toBe(1);
    void store.close();
    writePipelineVersion(dir, 1);

    const logged: string[] = [];
    const log = createLogger({
      level: "info",
      write: (msg) => {
        logged.push(msg);
      },
    });
    await reconcileStore({ dataDir: dir, ...TEST_MODEL, slugs: ["v"], logger: log });
    expect(readPipelineVersion(dir)).toBe(PIPELINE_VERSION);
    expect(logged.some((m) => m.includes("rebuilding vault v"))).toBe(true);
    const store2 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    expect(await store2.chunkCount()).toBe(0);
    void store2.close();
  });

  test("reconcile: newer version exits non-zero (PipelineVersionMismatchError)", async () => {
    const dir = tmpDir("pv-new-to-old");
    writePipelineVersion(dir, PIPELINE_VERSION + 5);
    let err: unknown;
    try {
      await reconcileStore({ dataDir: dir, ...TEST_MODEL, slugs: ["v"] });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PipelineVersionMismatchError);
    const msg = (err as Error).message;
    expect(msg).toContain(`data_dir=${PIPELINE_VERSION + 5}`);
    expect(msg).toContain(`binary=${PIPELINE_VERSION}`);
    expect((err as PipelineVersionMismatchError).dataVersion).toBe(PIPELINE_VERSION + 5);
    expect((err as PipelineVersionMismatchError).binaryVersion).toBe(PIPELINE_VERSION);
  });

  test("reconcile: older sidecar but empty lancedb dir still bumps cleanly", async () => {
    const dir = tmpDir("pv-no-tables");
    writePipelineVersion(dir, 1);
    await reconcileStore({ dataDir: dir, ...TEST_MODEL, slugs: ["v", "w"] });
    expect(readPipelineVersion(dir)).toBe(PIPELINE_VERSION);
  });

  test("reconcile: configured slug not present in lancedb is silently skipped", async () => {
    const dir = tmpDir("pv-missing-slug");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("a.md", [row()]);
    void store.close();
    writePipelineVersion(dir, 1);
    await reconcileStore({ dataDir: dir, ...TEST_MODEL, slugs: ["v", "missing"] });
    expect(readPipelineVersion(dir)).toBe(PIPELINE_VERSION);
  });
});

describe("FTS index auto-build (change 0008)", () => {
  test("FTS_INDEX_THRESHOLD is the documented value", () => {
    expect(FTS_INDEX_THRESHOLD).toBe(256);
  });

  test("below threshold: no FTS index on embed_text is created", async () => {
    const dir = tmpDir("store-fts-below");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const rows: StoreRow[] = [];
    for (let i = 0; i < 10; i++) {
      rows.push(
        row({
          chunkIndex: i,
          embedText: `path/${i}.md\n\nbody ${i}`,
          vector: Float32Array.from([Math.cos(i), Math.sin(i), 0, 0]),
        }),
      );
    }
    await store.upsert("small.md", rows);
    void store.close();
    const lance = await import("@lancedb/lancedb");
    const db = await lance.connect(`${dir}/lancedb`);
    const table = await db.openTable("v");
    const indices = await table.listIndices();
    expect(indices.some((i) => i.columns.includes("embed_text"))).toBe(false);
  });

  test("at threshold: FTS index on embed_text is created and persists across reopen", async () => {
    const dir = tmpDir("store-fts-at");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const rows: StoreRow[] = [];
    for (let i = 0; i < FTS_INDEX_THRESHOLD; i++) {
      rows.push(
        row({
          chunkIndex: i,
          embedText: `path/${i}.md\nReviews\n\nAlice phrase token-${i}`,
          vector: Float32Array.from([Math.cos(i), Math.sin(i), 0, 0]),
        }),
      );
    }
    await store.upsert("big.md", rows);
    void store.close();
    const lance = await import("@lancedb/lancedb");
    const db = await lance.connect(`${dir}/lancedb`);
    const table = await db.openTable("v");
    const indices = await table.listIndices();
    expect(indices.some((i) => i.columns.includes("embed_text"))).toBe(true);
  }, 60_000);

  test("FTS index is rebuilt after a pipeline-version drop", async () => {
    const dir = tmpDir("store-fts-rebuild");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const rows: StoreRow[] = [];
    for (let i = 0; i < FTS_INDEX_THRESHOLD; i++) {
      rows.push(
        row({
          chunkIndex: i,
          embedText: `before/${i}.md\n\nseed token-${i}`,
          vector: Float32Array.from([Math.cos(i), Math.sin(i), 0, 0]),
        }),
      );
    }
    await store.upsert("seed.md", rows);
    void store.close();

    writePipelineVersion(dir, 1);
    await reconcileStore({
      dataDir: dir,
      ...TEST_MODEL,
      slugs: ["v"],
      logger: createLogger({ level: "error", write: () => undefined }),
    });

    const store2 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    expect(await store2.chunkCount()).toBe(0);
    const refill: StoreRow[] = [];
    for (let i = 0; i < FTS_INDEX_THRESHOLD; i++) {
      refill.push(
        row({
          chunkIndex: i,
          embedText: `after/${i}.md\n\nrebuild token-${i}`,
          vector: Float32Array.from([Math.cos(i + 1), Math.sin(i + 1), 0, 0]),
        }),
      );
    }
    await store2.upsert("seed.md", refill);
    void store2.close();

    const lance = await import("@lancedb/lancedb");
    const db = await lance.connect(`${dir}/lancedb`);
    const table = await db.openTable("v");
    const indices = await table.listIndices();
    expect(indices.some((i) => i.columns.includes("embed_text"))).toBe(true);
  }, 90_000);

  test("concurrent threshold-crossing upserts only call createIndex(embed_text) once", async () => {
    const dir = tmpDir("store-fts-race");
    const lance = await import("@lancedb/lancedb");
    let embedTextCalls = 0;
    let vectorCalls = 0;
    const realConnect = lance.connect;
    type LanceConnection = Awaited<ReturnType<typeof realConnect>>;
    type LanceTable = Awaited<ReturnType<LanceConnection["openTable"]>>;
    type LanceSchema = Parameters<LanceConnection["createEmptyTable"]>[1];
    const decorate = (table: LanceTable): LanceTable => {
      const orig = table.createIndex.bind(table);
      table.createIndex = async (...args: Parameters<LanceTable["createIndex"]>) => {
        const [column] = args;
        if (column === "embed_text") embedTextCalls++;
        if (column === "vector") vectorCalls++;
        return orig(...args);
      };
      return table;
    };
    const wrappedConnect = (async (uri: string) => {
      const db = await realConnect(uri);
      const origCreate = db.createEmptyTable.bind(db);
      const origOpen = db.openTable.bind(db);
      db.createEmptyTable = async (name: string, schema: LanceSchema) =>
        decorate(await origCreate(name, schema));
      db.openTable = async (...args: Parameters<LanceConnection["openTable"]>) =>
        decorate(await origOpen(...args));
      return db;
    }) as typeof realConnect;

    const store = await openVaultStore({
      dataDir: dir,
      slug: "v",
      dim: 4,
      connect: wrappedConnect,
    });
    const half = FTS_INDEX_THRESHOLD;
    const batchA: StoreRow[] = [];
    const batchB: StoreRow[] = [];
    for (let i = 0; i < half; i++) {
      batchA.push(
        row({
          chunkIndex: i,
          embedText: `a/${i}.md\n\ntoken a-${i}`,
          vector: Float32Array.from([Math.cos(i), Math.sin(i), 0, 0]),
        }),
      );
      batchB.push(
        row({
          chunkIndex: i,
          embedText: `b/${i}.md\n\ntoken b-${i}`,
          vector: Float32Array.from([Math.cos(i + 0.5), Math.sin(i + 0.5), 0, 0]),
        }),
      );
    }
    await Promise.all([store.upsert("a.md", batchA), store.upsert("b.md", batchB)]);
    expect(embedTextCalls).toBe(1);
    expect(vectorCalls).toBe(1);
    void store.close();
  }, 90_000);
});

describe("searchHybrid (change 0008)", () => {
  async function seed(label: string): ReturnType<typeof openVaultStore> {
    const dir = tmpDir(label);
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("alice.md", [
      row({
        path: "alice.md",
        chunkIndex: 0,
        text: "Promote Alice to Principal next year",
        embedText: "alice.md\nWork\n\nPromote Alice to Principal next year",
        vector: Float32Array.from([1, 0, 0, 0]),
      }),
    ]);
    await store.upsert("coffee.md", [
      row({
        path: "coffee.md",
        chunkIndex: 0,
        text: "espresso brewing methods",
        embedText: "coffee.md\nGuide\n\nespresso brewing methods",
        vector: Float32Array.from([0, 1, 0, 0]),
      }),
    ]);
    await store.upsert("habits.md", [
      row({
        path: "habits.md",
        chunkIndex: 0,
        text: "morning routine deep work",
        embedText: "habits.md\nDaily\n\nmorning routine deep work",
        vector: Float32Array.from([0, 0, 1, 0]),
      }),
    ]);
    return store;
  }

  test("vector mode returns hits ranked by vector similarity, with score in (0, 1]", async () => {
    const store = await seed("hybrid-vec");
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "irrelevant", {
      mode: "vector",
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.path).toBe("alice.md");
    for (const h of hits) {
      expect(h.score).toBeGreaterThan(0);
      expect(h.score).toBeLessThanOrEqual(1);
    }
    expect(hits[0]?.score).toBe(1);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i]?.score).toBeLessThanOrEqual(hits[i - 1]?.score ?? 1);
    }
    void store.close();
  });

  test("vector mode: top-hit score is NOT forced to 1 when no candidate matches the query exactly", async () => {
    const store = await seed("hybrid-vec-weak");
    const hits = await store.searchHybrid(Float32Array.from([0.5, 0.5, 0.5, 0.5]), "irrelevant", {
      mode: "vector",
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.score).toBeGreaterThan(0);
    expect(hits[0]?.score).toBeLessThan(1);
    void store.close();
  });

  test("fts mode returns lexical hits for a token only present in one document", async () => {
    const store = await seed("hybrid-fts");
    const hits = await store.searchHybrid(Float32Array.from([0, 0, 0, 1]), "Alice Principal", {
      mode: "fts",
      limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.path).toBe("alice.md");
    expect(hits[0]?.score).toBeGreaterThan(0);
    expect(hits[0]?.score).toBeLessThanOrEqual(1);
    void store.close();
  });

  test("hybrid mode fuses vector + FTS arms via RRF (top-1 wins on combined signal)", async () => {
    const store = await seed("hybrid-fuse");
    const hits = await store.searchHybrid(
      Float32Array.from([1, 0, 0, 0]),
      "Promote Alice to Principal",
      { mode: "hybrid", limit: 5 },
    );
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.path).toBe("alice.md");
    expect(hits[0]?.score).toBe(1);
    for (const h of hits) {
      expect(h.score).toBeGreaterThan(0);
      expect(h.score).toBeLessThanOrEqual(1);
    }
    void store.close();
  });

  test("hybrid mode: threshold filtering is absolute, not query-relative", async () => {
    const store = await seed("hybrid-threshold-absolute");
    const hits = await store.searchHybrid(
      Float32Array.from([0.5, 0.5, 0.5, 0.5]),
      "zzz_no_lexical_match_token",
      { mode: "hybrid", limit: 5 },
    );
    for (const h of hits) {
      expect(h.score).toBeLessThanOrEqual(0.5);
    }
    if (hits.length > 0) {
      expect(hits[0]?.score).toBeLessThan(1);
    }
    void store.close();
  });

  test("vector mode purity: zero FTS calls (and hybrid mode does call FTS)", async () => {
    const store = await seed("hybrid-purity");
    let vectorCalls = 0;
    let ftsCalls = 0;
    await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "anything", {
      mode: "vector",
      limit: 5,
      hooks: {
        onVectorSearch: () => {
          vectorCalls++;
        },
        onFtsSearch: () => {
          ftsCalls++;
        },
      },
    });
    expect(vectorCalls).toBe(1);
    expect(ftsCalls).toBe(0);

    vectorCalls = 0;
    ftsCalls = 0;
    await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "Alice", {
      mode: "fts",
      limit: 5,
      hooks: {
        onVectorSearch: () => {
          vectorCalls++;
        },
        onFtsSearch: () => {
          ftsCalls++;
        },
      },
    });
    expect(vectorCalls).toBe(0);
    expect(ftsCalls).toBe(1);

    vectorCalls = 0;
    ftsCalls = 0;
    await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "Alice", {
      mode: "hybrid",
      limit: 5,
      hooks: {
        onVectorSearch: () => {
          vectorCalls++;
        },
        onFtsSearch: () => {
          ftsCalls++;
        },
      },
    });
    expect(vectorCalls).toBe(1);
    expect(ftsCalls).toBe(1);
    void store.close();
  });

  test("hybrid honours pathPrefix filter (push-down to LanceDB)", async () => {
    const store = await seed("hybrid-filter");
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "morning", {
      mode: "hybrid",
      limit: 5,
      filter: { pathPrefix: "habits" },
    });
    for (const h of hits) {
      expect(h.path.startsWith("habits")).toBe(true);
    }
    void store.close();
  });

  test("default limit is 20 when omitted", async () => {
    const store = await seed("hybrid-default-limit");
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "Alice");
    expect(hits.length).toBeLessThanOrEqual(20);
    void store.close();
  });

  test("empty FTS terms still return empty results without error in fts mode", async () => {
    const store = await seed("hybrid-empty-fts");
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "zzz_nonexistent_term", {
      mode: "fts",
      limit: 5,
    });
    expect(hits).toEqual([]);
    void store.close();
  });

  test("custom rrfK and perArmCandidates are accepted", async () => {
    const store = await seed("hybrid-knobs");
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "Alice", {
      mode: "hybrid",
      limit: 5,
      rrfK: 30,
      perArmCandidates: 100,
    });
    expect(hits.length).toBeGreaterThan(0);
    void store.close();
  });

  test("hybrid ranks by relevance, not physical storage order (flaky-eval regression)", async () => {
    const dir = tmpDir("hybrid-storage-order");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    await store.upsert("d1.md", [
      row({
        path: "d1.md",
        headingPath: [],
        text: "principal mention",
        embedText: "d1.md\n\nprincipal mention",
        vector: Float32Array.from([1, 0.5, 0, 0]),
      }),
    ]);
    await store.upsert("d2.md", [
      row({
        path: "d2.md",
        headingPath: [],
        text: "principal mention",
        embedText: "d2.md\n\nprincipal mention",
        vector: Float32Array.from([0, 1, 0, 0]),
      }),
    ]);
    for (let i = 0; i < 4; i++) {
      await store.upsert(`f${i}.md`, [
        row({
          path: `f${i}.md`,
          headingPath: [],
          text: `filler ${i} words`,
          embedText: `f${i}.md\n\nfiller ${i} words`,
          vector: Float32Array.from([0, 0, i < 2 ? 1 : 0, i < 2 ? 0 : 1]),
        }),
      ]);
    }
    await store.upsert("best.md", [
      row({
        path: "best.md",
        headingPath: [],
        text: "principal principal principal principal principal",
        embedText: "best.md\n\nprincipal principal principal principal principal",
        vector: Float32Array.from([1, 0, 0, 0]),
      }),
    ]);

    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "principal", {
      mode: "hybrid",
      limit: 10,
    });
    expect(hits[0]?.path).toBe("best.md");
    expect(hits[0]?.score).toBe(1);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i]?.score).toBeLessThanOrEqual(hits[i - 1]?.score ?? 1);
    }
    const again = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "principal", {
      mode: "hybrid",
      limit: 10,
    });
    expect(again.map((h) => h.path)).toEqual(hits.map((h) => h.path));
    void store.close();
  });
});

describe("search hits carry every stored field", () => {
  const full = row({
    path: "notes/full.md",
    chunkIndex: 3,
    headingPath: ["Top", "Sub"],
    text: "kettle descaling routine",
    embedText: "notes/full.md\nTop > Sub\n\nkettle descaling routine",
    frontmatter: { title: "Full", n: 2, nested: { list: [1, "x"] } },
    links: ["other.md", "folder/target"],
    tags: ["home", "chores/kitchen"],
  });
  const expected = {
    path: full.path,
    chunkIndex: full.chunkIndex,
    headingPath: ["Top", "Sub"],
    text: full.text,
    frontmatter: full.frontmatter,
    links: ["other.md", "folder/target"],
    tags: ["home", "chores/kitchen"],
  };

  async function seeded(label: string) {
    const store = await openVaultStore({ dataDir: tmpDir(label), slug: "v", dim: 4 });
    await store.upsert(full.path, [full]);
    await store.upsert("other.md", [
      row({ path: "other.md", text: "unrelated", vector: Float32Array.from([0, 1, 0, 0]) }),
    ]);
    return store;
  }

  for (const mode of ["hybrid", "vector", "fts"] as const) {
    test(`${mode} mode returns the stored row unchanged`, async () => {
      const store = await seeded(`store-full-${mode}`);
      const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "kettle descaling", {
        mode,
        limit: 5,
      });
      const hit = hits.find((h) => h.path === full.path);
      expect(hit).toBeDefined();
      const { score, ...fields } = hit as NonNullable<typeof hit>;
      expect(score).toBeGreaterThan(0);
      expect(fields).toEqual(expected);
      expect(Array.isArray(fields.headingPath)).toBe(true);
      expect(Array.isArray(fields.links)).toBe(true);
      expect(Array.isArray(fields.tags)).toBe(true);
      void store.close();
    });
  }

  test("plain vector search returns the stored row unchanged", async () => {
    const store = await seeded("store-full-plain");
    const [hit] = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 1 });
    const { score, ...fields } = hit as NonNullable<typeof hit>;
    expect(score).toBe(1);
    expect(fields).toEqual(expected);
    void store.close();
  });

  test("a vector arm without a query vector rejects", async () => {
    const store = await seeded("store-full-novec");
    for (const mode of ["hybrid", "vector"] as const) {
      await expect(store.searchHybrid(null, "kettle", { mode })).rejects.toThrow(
        `${mode} search needs a query vector`,
      );
    }
    const hits = await store.searchHybrid(null, "kettle", { mode: "fts" });
    expect(hits.map((h) => h.path)).toEqual([full.path]);
    void store.close();
  });
});

describe("queries without a word", () => {
  const WORDLESS = ["*", "->", "", "   ", '"', "🙂", "( ~ +"];
  const sizes = [
    { label: "below", rows: 3 },
    { label: "above", rows: FTS_INDEX_THRESHOLD + 4 },
  ] as const;
  const stores = new Map<string, ReturnType<typeof openVaultStore>>();
  afterAll(async () => {
    for (const s of stores.values()) void (await s).close();
  });

  function storeFor(label: string, rows: number): ReturnType<typeof openVaultStore> {
    const existing = stores.get(label);
    if (existing !== undefined) return existing;
    const made = (async () => {
      const store = await openVaultStore({
        dataDir: tmpDir(`store-words-${label}`),
        slug: "v",
        dim: 4,
      });
      const filler: StoreRow[] = [];
      for (let i = 0; i < rows - 2; i++) {
        filler.push(
          row({
            path: "filler.md",
            chunkIndex: i,
            text: `filler ${i}`,
            embedText: `filler.md\n\nfiller words ${i}`,
            vector: Float32Array.from([0, 0, 1, i / rows]),
          }),
        );
      }
      await store.upsert("filler.md", filler);
      await store.upsert("coffee.md", [
        row({
          path: "coffee.md",
          text: "coffee beans",
          embedText: "coffee.md\n\ncoffee beans",
          vector: Float32Array.from([1, 0, 0, 0]),
        }),
      ]);
      await store.upsert("tokyo.md", [
        row({
          path: "tokyo.md",
          text: "東京 タワー",
          embedText: "tokyo.md\n\n東京 タワー",
          vector: Float32Array.from([0, 1, 0, 0]),
        }),
      ]);
      expect(await store.chunkCount()).toBe(rows);
      return store;
    })();
    stores.set(label, made);
    return made;
  }

  const vec = Float32Array.from([1, 0, 0, 0]);

  for (const { label, rows } of sizes) {
    for (const query of WORDLESS) {
      test(`${label} ${FTS_INDEX_THRESHOLD} rows: ${JSON.stringify(query)} gives fts nothing and hybrid the vector arm`, async () => {
        const store = await storeFor(label, rows);
        expect(await store.searchHybrid(vec, query, { mode: "fts", limit: 5 })).toEqual([]);
        const vector = await store.searchHybrid(vec, query, { mode: "vector", limit: 5 });
        const hybrid = await store.searchHybrid(vec, query, { mode: "hybrid", limit: 5 });
        expect(vector.length).toBeGreaterThan(0);
        expect(vector[0]?.path).toBe("coffee.md");
        expect(hybrid.map((h) => `${h.path}#${h.chunkIndex}`)).toEqual(
          vector.map((h) => `${h.path}#${h.chunkIndex}`),
        );
      }, 120_000);
    }

    for (const [query, path] of [
      ["東京", "tokyo.md"],
      ['"coffee', "coffee.md"],
      ['coffee"', "coffee.md"],
    ] as const) {
      test(`${label} ${FTS_INDEX_THRESHOLD} rows: ${JSON.stringify(query)} is searched in every mode`, async () => {
        const store = await storeFor(label, rows);
        const fts = await store.searchHybrid(vec, query, { mode: "fts", limit: 5 });
        expect(fts.map((h) => h.path)).toContain(path);
        const hybrid = await store.searchHybrid(vec, query, { mode: "hybrid", limit: 5 });
        expect(hybrid.map((h) => h.path)).toContain(path);
        const vector = await store.searchHybrid(vec, query, { mode: "vector", limit: 5 });
        expect(vector[0]?.path).toBe("coffee.md");
      }, 120_000);
    }
  }
});

describe("defensive handling of rows read back from LanceDB", () => {
  async function openRewriting(label: string, rewrite: (row: Row, index: number) => void) {
    return openVaultStore({
      dataDir: tmpDir(label),
      slug: "v",
      dim: 4,
      connect: decoratingConnect(rewritingRows(rewrite)),
    });
  }

  test("unparseable frontmatter JSON maps to an empty object", async () => {
    const store = await openRewriting("store-bad-fm", (r) => {
      if ("frontmatter" in r) r.frontmatter = "{not json";
    });
    await store.upsert("a.md", [row({ frontmatter: { k: "v" } })]);
    const hits = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 5 });
    expect(hits.length).toBe(1);
    expect(hits[0]?.frontmatter).toEqual({});
    void store.close();
  });

  for (const stored of ["[1]", "null", "3", ""]) {
    test(`frontmatter stored as ${JSON.stringify(stored)} maps to an empty object`, async () => {
      const store = await openRewriting("store-nonobject-fm", (r) => {
        if ("frontmatter" in r) r.frontmatter = stored;
      });
      await store.upsert("a.md", [row({ frontmatter: { k: "v" } })]);
      const hits = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 5 });
      expect(hits.map((h) => h.frontmatter)).toEqual([{}]);
      void store.close();
    });
  }

  test("list columns that are missing or not iterable decode as empty lists", async () => {
    const store = await openRewriting("store-bad-lists", (r) => {
      if ("heading_path" in r) r.heading_path = null;
      if ("links" in r) r.links = 7;
      if ("tags" in r) r.tags = undefined;
    });
    await store.upsert("a.md", [row({ links: ["x"], tags: ["t"] })]);
    const [hit] = await store.search(Float32Array.from([1, 0, 0, 0]), { limit: 5 });
    expect(hit?.headingPath).toEqual([]);
    expect(hit?.links).toEqual([]);
    expect(hit?.tags).toEqual([]);
    void store.close();
  });

  test("number and non-numeric row ids are keyed by their string form", async () => {
    const store = await openRewriting("store-rowid", (r, i) => {
      if (typeof r._rowid !== "bigint") return;
      r._rowid = i === 0 ? Number(r._rowid) : `rid-${r._rowid}`;
    });
    await store.upsert("a.md", [row({ path: "a.md" })]);
    await store.upsert("b.md", [row({ path: "b.md", vector: Float32Array.from([0, 1, 0, 0]) })]);
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "hello", {
      mode: "vector",
      limit: 5,
    });
    expect(hits.map((h) => h.path).sort()).toEqual(["a.md", "b.md"]);
    void store.close();
  });

  test("fts mode without a usable _score falls back to a rank-derived score", async () => {
    const store = await openRewriting("store-no-score", (r) => {
      r._score = undefined;
    });
    await store.upsert("a.md", [row({ path: "a.md", embedText: "a.md\n\ncoffee beans" })]);
    const k = 60;
    const hits = await store.searchHybrid(Float32Array.from([1, 0, 0, 0]), "coffee", {
      mode: "fts",
      limit: 5,
      rrfK: k,
    });
    expect(hits.length).toBe(1);
    const rrf = 1 / (k + 1);
    expect(hits[0]?.score).toBeCloseTo(rrf / (1 + rrf), 10);
    void store.close();
  });

  test("a non-numeric mtime_ms yields no fingerprint", async () => {
    const store = await openRewriting("store-bad-mtime", (r) => {
      if ("mtime_ms" in r) r.mtime_ms = null;
    });
    await store.upsert("a.md", [row()]);
    expect(await store.fingerprint("a.md")).toBeUndefined();
    expect((await store.fingerprints()).size).toBe(0);
    void store.close();
  });
});

function _unused(): void {
  rmSync(join("/tmp", "nonexistent"), { recursive: true, force: true });
}
void _unused;

describe("storedVectors", () => {
  test("returns one path's embed_text and vector, excluding other paths", async () => {
    const store = await openVaultStore({ dataDir: tmpDir("store-vectors"), slug: "v", dim: 4 });
    await store.upsert("a.md", [
      row({
        path: "a.md",
        chunkIndex: 0,
        embedText: "a.md\n\none",
        vector: Float32Array.from([0.1, 0.2, 0.3, 0.4]),
      }),
      row({
        path: "a.md",
        chunkIndex: 1,
        embedText: "a.md\n\ntwo",
        vector: Float32Array.from([1, 2, 3, 4]),
      }),
    ]);
    await store.upsert("b.md", [row({ path: "b.md", embedText: "b.md\n\none" })]);
    const got = await store.storedVectors("a.md");
    expect([...got.keys()].sort()).toEqual(["a.md\n\none", "a.md\n\ntwo"]);
    expect(Array.from(got.get("a.md\n\none") as Float32Array)).toEqual(
      Array.from(Float32Array.from([0.1, 0.2, 0.3, 0.4])),
    );
    expect(got.get("a.md\n\ntwo")).toBeInstanceOf(Float32Array);
    expect((await store.storedVectors("missing.md")).size).toBe(0);
    void store.close();
  });

  test("a path containing a quote is matched literally", async () => {
    const store = await openVaultStore({ dataDir: tmpDir("store-vectors-q"), slug: "v", dim: 4 });
    await store.upsert("it's.md", [row({ path: "it's.md", embedText: "it's.md\n\nx" })]);
    await store.upsert("its.md", [row({ path: "its.md", embedText: "its.md\n\nx" })]);
    expect([...(await store.storedVectors("it's.md")).keys()]).toEqual(["it's.md\n\nx"]);
    void store.close();
  });

  test("rows without a usable vector or embed_text are left out", async () => {
    const store = await openVaultStore({
      dataDir: tmpDir("store-vectors-bad"),
      slug: "v",
      dim: 4,
      connect: decoratingConnect(
        rewritingRows((r, i) => {
          if (!("vector" in r)) return;
          if (i === 0) r.vector = null;
          if (i === 1) r.embed_text = 7;
        }),
      ),
    });
    await store.upsert("a.md", [
      row({ chunkIndex: 0, embedText: "a.md\n\none" }),
      row({ chunkIndex: 1, embedText: "a.md\n\ntwo" }),
      row({ chunkIndex: 2, embedText: "a.md\n\nthree" }),
    ]);
    expect((await store.storedVectors("a.md")).size).toBe(1);
    void store.close();
  });
});

describe("openVaultStore releases what it opened when it fails", () => {
  type Fault = "schema" | "listIndices" | "dimension" | "openTable" | "tableNames" | "closeThrows";

  async function attempt(fault: Fault): Promise<{ error: unknown; closes: string[] }> {
    const dataDir = tmpDir(`open-leak-${fault}`);
    const seed = await openVaultStore({ dataDir, slug: "v", dim: 4 });
    await seed.upsert("a.md", [row()]);
    await seed.close();
    const closes: string[] = [];
    const connect = (async (path: string) => {
      const db = await lancedb.connect(path);
      return {
        tableNames: () =>
          fault === "tableNames" ? Promise.reject(new Error("names unreadable")) : db.tableNames(),
        close: () => {
          closes.push("db");
          db.close();
        },
        createEmptyTable: (...args: Parameters<lancedb.Connection["createEmptyTable"]>) =>
          db.createEmptyTable(...args),
        openTable: async (name: string) => {
          if (fault === "openTable") throw new Error("table unreadable");
          const table = await db.openTable(name);
          return {
            schema: () =>
              fault === "schema" ? Promise.reject(new Error("schema unreadable")) : table.schema(),
            listIndices: () =>
              fault === "listIndices"
                ? Promise.reject(new Error("indices unreadable"))
                : table.listIndices(),
            close: () => {
              closes.push("table");
              table.close();
              if (fault === "closeThrows") throw new Error("close failed");
            },
          };
        },
      };
    }) as unknown as typeof lancedb.connect;
    let error: unknown;
    try {
      await openVaultStore({
        dataDir,
        slug: "v",
        dim: fault === "dimension" || fault === "closeThrows" ? 8 : 4,
        connect,
      });
    } catch (e) {
      error = e;
    }
    return { error, closes };
  }

  for (const fault of ["schema", "listIndices", "dimension", "closeThrows"] as const) {
    test(`a ${fault} failure closes the table and the connection`, async () => {
      const { error, closes } = await attempt(fault);
      expect(error).toBeInstanceOf(Error);
      if (fault === "dimension" || fault === "closeThrows") {
        expect(error).toBeInstanceOf(StoreDimensionMismatchError);
      }
      expect(closes).toEqual(["table", "db"]);
    });
  }

  for (const fault of ["openTable", "tableNames"] as const) {
    test(`a ${fault} failure closes the connection`, async () => {
      const { error, closes } = await attempt(fault);
      expect(error).toBeInstanceOf(Error);
      expect(closes).toEqual(["db"]);
    });
  }

  test("a table close that fails still closes the connection", async () => {
    const dataDir = tmpDir("close-throws");
    const closes: string[] = [];
    const connect = (async (path: string) => {
      const db = await lancedb.connect(path);
      return {
        tableNames: () => db.tableNames(),
        close: () => {
          closes.push("db");
          db.close();
        },
        createEmptyTable: async (...args: Parameters<lancedb.Connection["createEmptyTable"]>) => {
          const table = await db.createEmptyTable(...args);
          return {
            listIndices: () => table.listIndices(),
            close: () => {
              closes.push("table");
              table.close();
              throw new Error("table close failed");
            },
          };
        },
      };
    }) as unknown as typeof lancedb.connect;
    const store = await openVaultStore({ dataDir, slug: "v", dim: 4, connect });
    await store.close();
    expect(closes).toEqual(["table", "db"]);
  });

  test("closing a store twice closes its handles once", async () => {
    const dataDir = tmpDir("close-twice");
    const closes: string[] = [];
    const connect = (async (path: string) => {
      const db = await lancedb.connect(path);
      return {
        tableNames: () => db.tableNames(),
        close: () => {
          closes.push("db");
          db.close();
        },
        createEmptyTable: async (...args: Parameters<lancedb.Connection["createEmptyTable"]>) => {
          const table = await db.createEmptyTable(...args);
          return {
            listIndices: () => table.listIndices(),
            close: () => {
              closes.push("table");
              table.close();
            },
          };
        },
      };
    }) as unknown as typeof lancedb.connect;
    const store = await openVaultStore({ dataDir, slug: "v", dim: 4, connect });
    await store.close();
    await store.close();
    expect(closes).toEqual(["table", "db"]);
  });
});
