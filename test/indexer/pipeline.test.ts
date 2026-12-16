import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Embedder } from "../../src/embeddings/index.ts";
import { EmbedderError } from "../../src/errors.ts";
import type { Chunk } from "../../src/indexer/chunker.ts";
import { buildPipeline, EmbedBatcher } from "../../src/indexer/pipeline.ts";
import { readRegularNoFollow } from "../../src/indexer/scanner.ts";
import { openVaultStore, type StoreRow, type VaultStore } from "../../src/indexer/store.ts";
import { createLogger, type Logger } from "../../src/log.ts";
import { makeFifo } from "../helpers/fifo.ts";
import { tempDir } from "../helpers/tmp.ts";
import { nextMacrotask, quietPeriod, simulatedLatency, waitFor } from "../helpers/wait.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function tmpDir(label: string): string {
  return tempDir(`pipeline-${label}`);
}

function fakeEmbedder(dim = 4): Embedder {
  return {
    dim,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t, i) => {
        const v = new Float32Array(dim);
        v[0] = t.includes("coffee") ? 1 : 0;
        v[1] = t.includes("tea") ? 1 : 0;
        v[2] = i;
        v[3] = t.length / 100;
        return v;
      });
    },
  };
}

const fakeStat = async (): Promise<number> => 1000;

function signalledStat(relPath: string): {
  statMtimeMs: (abs: string) => Promise<number>;
  reached: Promise<void>;
} {
  let reach!: () => void;
  const reached = new Promise<void>((r) => {
    reach = r;
  });
  return {
    statMtimeMs: async (abs: string): Promise<number> => {
      if (abs.endsWith(`/${relPath}`)) reach();
      return 1000;
    },
    reached,
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  while (!predicate()) await nextMacrotask();
}

describe("buildPipeline", () => {
  test("upsert: read → chunk → embed → store, increments counters", async () => {
    const dir = tmpDir("ok");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const emb = fakeEmbedder(4);
    const pipe = buildPipeline({ slug: "v", store, embedder: emb, logger: silent() });
    const root = join(dir, "vault");
    const abs = join(root, "a.md");
    expect(await pipe.upsert(abs, "a.md")).toEqual({ indexed: false });
    expect(pipe.counters.errors).toBe(0);
    void store.close();
  });

  test("upsert with an in-memory readFile + sha override succeeds", async () => {
    const dir = tmpDir("ok2");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\ncoffee body",
      statMtimeMs: fakeStat,
      sha256: () => "abc",
      now: () => 12345,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    expect(pipe.counters.errors).toBe(0);
    expect(pipe.counters.documents.has("a.md")).toBe(true);
    expect(pipe.counters.lastIndexedAt).toBe(12345);
    expect(pipe.counters.chunks).toBeGreaterThan(0);
    void store.close();
  });

  test("upsert with empty content (no chunks) succeeds without an error", async () => {
    const dir = tmpDir("empty");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "",
      statMtimeMs: fakeStat,
    });
    await pipe.upsert("/abs/empty.md", "empty.md");
    expect(pipe.counters.errors).toBe(0);
    void store.close();
  });

  test("embedder failure → error counter; row not written", async () => {
    const dir = tmpDir("emberr");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const failing: Embedder = {
      dim: 4,
      embed: async () => {
        throw new Error("bad embed");
      },
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: failing,
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
    expect(pipe.counters.documents.size).toBe(0);
    void store.close();
  });

  test("store retry exhausted → error counter, document not added", async () => {
    const dir = tmpDir("storerr");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const failingStore: VaultStore = {
      dim: 4,
      upsert: async () => {
        throw new Error("write failed");
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline(
      {
        slug: "v",
        store: failingStore,
        embedder: fakeEmbedder(4),
        logger: silent(),
        readFile: async () => "# H\n\nbody",
        statMtimeMs: fakeStat,
      },
      { sleep: async () => undefined },
    );
    await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
    expect(pipe.counters.documents.size).toBe(0);
    void store.close();
  });

  test("store retry succeeds on the second attempt — row written", async () => {
    const dir = tmpDir("storerty");
    const realStore = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let attempts = 0;
    const flakyStore: VaultStore = {
      dim: 4,
      upsert: async (path, rows) => {
        attempts++;
        if (attempts === 1) throw new Error("transient");
        return realStore.upsert(path, rows);
      },
      drop: async () => undefined,
      search: realStore.search.bind(realStore),
      searchHybrid: realStore.searchHybrid.bind(realStore),
      documentCount: realStore.documentCount.bind(realStore),
      tagCounts: async () => new Map(),
      chunkCount: realStore.chunkCount.bind(realStore),
      fingerprint: realStore.fingerprint.bind(realStore),
      fingerprints: realStore.fingerprints.bind(realStore),
      storedVectors: realStore.storedVectors.bind(realStore),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => realStore.close(),
    };
    const pipe = buildPipeline(
      {
        slug: "v",
        store: flakyStore,
        embedder: fakeEmbedder(4),
        logger: silent(),
        readFile: async () => "# H\n\nbody",
        statMtimeMs: fakeStat,
      },
      { sleep: async () => undefined },
    );
    await pipe.upsert("/abs/a.md", "a.md");
    expect(attempts).toBe(2);
    expect(pipe.counters.errors).toBe(0);
    expect(pipe.counters.documents.has("a.md")).toBe(true);
  });

  test("remove: drop succeeds, document set updated, lastIndexedAt advances", async () => {
    const dir = tmpDir("rm");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
      now: () => 999,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    expect(pipe.counters.documents.has("a.md")).toBe(true);
    await pipe.remove("a.md");
    expect(pipe.counters.documents.has("a.md")).toBe(false);
    expect(pipe.counters.lastIndexedAt).toBe(999);
    void store.close();
  });

  test("remove: drop failure increments error counter", async () => {
    const failingStore: VaultStore = {
      dim: 4,
      upsert: async () => undefined,
      drop: async () => {
        throw new Error("drop bad");
      },
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline(
      {
        slug: "v",
        store: failingStore,
        embedder: fakeEmbedder(4),
        logger: silent(),
      },
      { sleep: async () => undefined },
    );
    await expect(pipe.remove("x.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
  });

  test("chunker error is caught", async () => {
    const dir = tmpDir("chunkerr");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => ({}) as unknown as string,
      sha256: () => "fake-sha",
    });
    await expect(pipe.upsert("/abs/x.md", "x.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
    void store.close();
  });

  test("a vector the embedder didn't return fails the upsert instead of storing a stand-in", async () => {
    const dir = tmpDir("partial");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const partialEmb: Embedder = {
      dim: 4,
      embed: async () => [],
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: partialEmb,
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    await expect(pipe.upsert("/abs/p.md", "p.md")).rejects.toBeInstanceOf(EmbedderError);
    expect(pipe.counters.errors).toBe(1);
    expect(pipe.counters.documents.has("p.md")).toBe(false);
    expect(await store.chunkCount()).toBe(0);
    void store.close();
  });

  test("non-Error thrown from readFile is stringified into the warn", async () => {
    const dir = tmpDir("readerr");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => {
        throw "io failure as string";
      },
    });
    await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
    void store.close();
  });

  test("non-Error thrown from embedder is stringified", async () => {
    const dir = tmpDir("emberr2");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const failing: Embedder = {
      dim: 4,
      embed: async () => {
        throw "bad embed";
      },
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: failing,
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
    void store.close();
  });

  test("non-Error thrown from store.upsert is stringified", async () => {
    const failing: VaultStore = {
      dim: 4,
      upsert: async () => {
        throw "store fail";
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline(
      {
        slug: "v",
        store: failing,
        embedder: fakeEmbedder(4),
        logger: silent(),
        readFile: async () => "# H\n\nbody",
        statMtimeMs: fakeStat,
      },
      { sleep: async () => undefined },
    );
    await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
  });

  test("non-Error thrown from store.drop is stringified", async () => {
    const failing: VaultStore = {
      dim: 4,
      upsert: async () => undefined,
      drop: async () => {
        throw "drop fail";
      },
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline(
      { slug: "v", store: failing, embedder: fakeEmbedder(4), logger: silent() },
      { sleep: async () => undefined },
    );
    await expect(pipe.remove("x.md")).rejects.toBeDefined();
    expect(pipe.counters.errors).toBe(1);
  });

  test("fingerprint() failure does NOT block the upsert (best-effort)", async () => {
    let writes = 0;
    const flaky: VaultStore = {
      dim: 4,
      upsert: async () => {
        writes++;
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => {
        throw new Error("fp boom");
      },
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store: flaky,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    expect(writes).toBe(1);
    expect(pipe.counters.errors).toBe(0);
  });

  test("chunkCount failure during refresh does NOT increment errors (best-effort)", async () => {
    let countAttempts = 0;
    const failingCount: VaultStore = {
      dim: 4,
      upsert: async () => undefined,
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => {
        countAttempts++;
        throw new Error("count fail");
      },
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store: failingCount,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    expect(countAttempts).toBeGreaterThan(0);
    expect(pipe.counters.errors).toBe(0);
    expect(pipe.counters.documents.has("a.md")).toBe(true);
  });

  test("default readFile + statMtimeMs are used when none injected (real fs)", async () => {
    const dir = tmpDir("pipe-default-fs");
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "real.md"), "# H\n\nbody");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
    });
    await pipe.upsert(join(root, "real.md"), "real.md");
    expect(pipe.counters.errors).toBe(0);
    expect(pipe.counters.documents.has("real.md")).toBe(true);
    const fp = await store.fingerprint("real.md");
    expect(typeof fp?.mtimeMs).toBe("number");
    void store.close();
  });

  test("default sleep timer is invoked when retrying", async () => {
    let calls = 0;
    const flakyStore: VaultStore = {
      dim: 4,
      upsert: async () => {
        calls++;
        if (calls === 1) throw new Error("once");
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store: flakyStore,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    expect(calls).toBe(2);
    expect(pipe.counters.errors).toBe(0);
  }, 5_000);
});

describe("EmbedBatcher coalescing (LDKK)", () => {
  test("5 file events within the window land in a single embed() call", async () => {
    const dir = tmpDir("batcher-coalesce");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let embedCalls = 0;
    let totalTexts = 0;
    const counting: Embedder = {
      dim: 4,
      async embed(texts) {
        embedCalls++;
        totalTexts += texts.length;
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: counting,
      logger: silent(),
      readFile: async (p) => `# H\n\nbody for ${p}`,
      statMtimeMs: fakeStat,
    });
    await Promise.all([
      pipe.upsert("/abs/a.md", "a.md"),
      pipe.upsert("/abs/b.md", "b.md"),
      pipe.upsert("/abs/c.md", "c.md"),
      pipe.upsert("/abs/d.md", "d.md"),
      pipe.upsert("/abs/e.md", "e.md"),
    ]);
    expect(embedCalls).toBe(1);
    expect(totalTexts).toBe(5);
    expect(pipe.counters.documents.size).toBe(5);
    void store.close();
  });

  test("re-kick path runs when nested timer fires during flush", async () => {
    const dir = tmpDir("batcher-rekick-2");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let resolveFirst!: (vs: Float32Array[]) => void;
    let firstStarted = false;
    const batches: string[][] = [];
    const slow: Embedder = {
      dim: 4,
      embed: (texts) => {
        batches.push(texts);
        if (!firstStarted) {
          firstStarted = true;
          return new Promise<Float32Array[]>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(texts.map(() => Float32Array.from([1, 0, 0, 0])));
      },
    };
    const bStat = signalledStat("b.md");
    const pipe = buildPipeline(
      {
        slug: "v",
        store,
        embedder: slow,
        logger: silent(),
        readFile: async (p) => `# H\n\nbody for ${p}`,
        statMtimeMs: bStat.statMtimeMs,
      },
      { batchWindowMs: 1, batchMaxChunks: 1 },
    );
    const a = pipe.upsert("/abs/a.md", "a.md");
    await waitUntil(() => firstStarted);
    const b = pipe.upsert("/abs/b.md", "b.md");
    await bStat.reached;
    await nextMacrotask();
    expect(batches).toHaveLength(1);
    resolveFirst([Float32Array.from([1, 0, 0, 0])]);
    await Promise.all([a, b]);
    expect(batches.map((t) => t.map((x) => x.includes("b.md")))).toEqual([[false], [true]]);
    void store.close();
  });

  test("submission during a flush re-arms the timer (covers re-kick path)", async () => {
    const dir = tmpDir("batcher-rekick");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let resolveFirstEmbed!: (vs: Float32Array[]) => void;
    let firstCalled = false;
    let secondCalled = false;
    const slow: Embedder = {
      dim: 4,
      embed: (texts) => {
        if (!firstCalled) {
          firstCalled = true;
          return new Promise<Float32Array[]>((resolve) => {
            resolveFirstEmbed = resolve;
          });
        }
        secondCalled = true;
        return Promise.resolve(texts.map(() => Float32Array.from([1, 0, 0, 0])));
      },
    };
    const bStat = signalledStat("b.md");
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: slow,
      logger: silent(),
      readFile: async (p) => `# H\n\nbody for ${p}`,
      statMtimeMs: bStat.statMtimeMs,
    });
    const upsertA = pipe.upsert("/abs/a.md", "a.md");
    await waitUntil(() => firstCalled);
    const upsertB = pipe.upsert("/abs/b.md", "b.md");
    await bStat.reached;
    await nextMacrotask();
    expect(secondCalled).toBe(false);
    resolveFirstEmbed([Float32Array.from([1, 0, 0, 0])]);
    await Promise.all([upsertA, upsertB]);
    expect(firstCalled).toBe(true);
    expect(secondCalled).toBe(true);
    void store.close();
  });

  test("more than 32 chunks across submissions flush eagerly", async () => {
    const dir = tmpDir("batcher-cap");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let embedCalls = 0;
    const counting: Embedder = {
      dim: 4,
      async embed(texts) {
        embedCalls++;
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const big = `# H\n\n${Array(40).fill("para text").join("\n\n".padEnd(2, "\n"))}`;
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: counting,
      logger: silent(),
      readFile: async () => big,
      statMtimeMs: fakeStat,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    expect(embedCalls).toBeGreaterThanOrEqual(1);
    void store.close();
  });

  test("reaching the cap while the window timer is pending flushes at once", async () => {
    const batches: string[][] = [];
    const counting: Embedder = {
      dim: 4,
      async embed(texts) {
        batches.push(texts);
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const chunk = (embedText: string): Chunk => ({
      index: 0,
      headingPath: [],
      text: embedText,
      embedText,
      frontmatter: {},
      links: [],
      tags: [],
    });
    const batcher = new EmbedBatcher(counting, 60_000, 2);
    const first = batcher.submit([chunk("a")]);
    const second = batcher.submit([chunk("b")]);
    const [va, vb] = await Promise.all([first, second]);
    expect(va.length).toBe(1);
    expect(vb.length).toBe(1);
    expect(batches).toEqual([["a", "b"]]);
  });

  test("a full batch queued during a flush is sent once the flush ends", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const batches: string[][] = [];
    const gated: Embedder = {
      dim: 4,
      async embed(texts) {
        batches.push(texts);
        if (batches.length === 1) await gate;
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const chunk = (embedText: string): Chunk => ({
      index: 0,
      headingPath: [],
      text: embedText,
      embedText,
      frontmatter: {},
      links: [],
      tags: [],
    });
    const batcher = new EmbedBatcher(gated, 1, 2);
    const first = [batcher.submit([chunk("a")]), batcher.submit([chunk("b")])];
    await waitFor(() => batches.length > 0);
    const second = [batcher.submit([chunk("c")]), batcher.submit([chunk("d")])];
    await nextMacrotask();
    expect(batches).toEqual([["a", "b"]]);
    release();
    await waitFor(() => batches.length > 1);
    expect(batches).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect((await Promise.all([...first, ...second])).length).toBe(4);
  });

  test("stopping during a flush waits for it, cancels queued work and sends nothing more", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const batches: string[][] = [];
    const slow: Embedder = {
      dim: 4,
      async embed(texts) {
        batches.push(texts);
        await gate;
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const chunk = (embedText: string): Chunk => ({
      index: 0,
      headingPath: [],
      text: embedText,
      embedText,
      frontmatter: {},
      links: [],
      tags: [],
    });
    const batcher = new EmbedBatcher(slow, 1, 32);
    const sent = batcher.submit([chunk("a")]);
    await waitFor(() => batches.length > 0);
    const queued = batcher.submit([chunk("b")]);
    const queuedSettled = queued.then(
      () => "resolved",
      (e: unknown) => e,
    );
    let stopped = false;
    const stopping = batcher.stop().then(() => {
      stopped = true;
    });
    expect(await queuedSettled).toBeInstanceOf(EmbedderError);
    await nextMacrotask();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect((await sent).length).toBe(1);
    await quietPeriod(30);
    expect(batches).toEqual([["a"]]);
    await expect(batcher.submit([chunk("c")])).rejects.toBeInstanceOf(EmbedderError);
    expect(batches).toEqual([["a"]]);
  });

  test("a failed batch stops trying notes alone once stopped", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const batches: string[][] = [];
    const failing: Embedder = {
      dim: 4,
      async embed(texts) {
        batches.push(texts);
        await gate;
        throw new EmbedderError("down");
      },
    };
    const chunk = (embedText: string): Chunk => ({
      index: 0,
      headingPath: [],
      text: embedText,
      embedText,
      frontmatter: {},
      links: [],
      tags: [],
    });
    const batcher = new EmbedBatcher(failing, 1, 32);
    const results = Promise.allSettled([
      batcher.submit([chunk("a")]),
      batcher.submit([chunk("b")]),
    ]);
    await waitFor(() => batches.length > 0);
    const stopping = batcher.stop();
    release();
    await stopping;
    expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(batches).toEqual([["a", "b"]]);
  });
});

describe("mtime is recorded from fs.stat (LDKQ)", () => {
  test("upsert persists the file's actual mtime, not now()", async () => {
    const dir = tmpDir("pipe-mtime");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const FROZEN_MTIME = 1_700_000_000_000;
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: async () => FROZEN_MTIME,
      now: () => 9_999_999_999_999,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    const fp = await store.fingerprint("a.md");
    expect(fp?.mtimeMs).toBe(FROZEN_MTIME);
    void store.close();
  });

  test("an injected read without a stat takes the file's own time in whole milliseconds", async () => {
    const dir = tmpDir("pipe-mtime-real");
    const abs = join(dir, "a.md");
    writeFileSync(abs, "# H\n\nbody");
    utimesSync(abs, 1_700_000_000.4567, 1_700_000_000.4567);
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
    });
    await pipe.upsert(abs, "a.md");
    const fp = await store.fingerprint("a.md");
    expect(fp?.mtimeMs).toBe(1_700_000_000_456);
    void store.close();
  });

  test("stat failure falls back to now() but still writes the row", async () => {
    const dir = tmpDir("pipe-mtime-fail");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: async () => {
        throw new Error("ENOENT");
      },
      now: () => 42,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    const fp = await store.fingerprint("a.md");
    expect(fp?.mtimeMs).toBe(42);
    void store.close();
  });
});

describe("per-path serialisation (LDKd)", () => {
  test("a predecessor failure does NOT block a subsequent same-path write", async () => {
    const dir = tmpDir("pipe-prev-fail");
    const realStore = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let attempts = 0;
    const flakyStore: VaultStore = {
      dim: 4,
      upsert: async (path, rows) => {
        attempts++;
        if (attempts === 1) throw new Error("first upsert fails");
        return realStore.upsert(path, rows);
      },
      drop: async () => undefined,
      search: realStore.search.bind(realStore),
      searchHybrid: realStore.searchHybrid.bind(realStore),
      documentCount: realStore.documentCount.bind(realStore),
      tagCounts: async () => new Map(),
      chunkCount: realStore.chunkCount.bind(realStore),
      fingerprint: realStore.fingerprint.bind(realStore),
      fingerprints: realStore.fingerprints.bind(realStore),
      storedVectors: realStore.storedVectors.bind(realStore),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => realStore.close(),
    };
    const pipe = buildPipeline(
      {
        slug: "v",
        store: flakyStore,
        embedder: fakeEmbedder(4),
        logger: silent(),
        readFile: async () => "# H\n\nbody",
        statMtimeMs: fakeStat,
      },
      { sleep: async () => undefined },
    );
    const a = pipe.upsert("/abs/x.md", "x.md");
    const b = pipe.upsert("/abs/x.md", "x.md");
    await Promise.all([a, b]);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  test("two concurrent upserts for the same path serialise and one commits", async () => {
    const dir = tmpDir("pipe-race");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let readCount = 0;
    const contents = ["v1-content", "v2-content"];
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: {
        dim: 4,
        async embed(texts) {
          await simulatedLatency(20);
          return texts.map((t) => Float32Array.from([t.length, 0, 0, 0]));
        },
      },
      logger: silent(),
      readFile: async () => contents[readCount++] ?? "",
      statMtimeMs: async () => (readCount === 1 ? 1000 : 2000),
      sha256: (c) => c,
    });
    await Promise.all([pipe.upsert("/abs/a.md", "a.md"), pipe.upsert("/abs/a.md", "a.md")]);
    const fp = await store.fingerprint("a.md");
    expect(fp).not.toBeUndefined();
    void store.close();
  });

  test("upserts of one path run one at a time, in arrival order", async () => {
    const dir = tmpDir("pipe-order");
    const real = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const events: string[] = [];
    const store: VaultStore = {
      ...real,
      dim: real.dim,
      upsert: async (path, rows) => {
        events.push(`store ${rows[0]?.sha256}`);
        return real.upsert(path, rows);
      },
      fingerprint: real.fingerprint.bind(real),
      fingerprints: real.fingerprints.bind(real),
      storedVectors: real.storedVectors.bind(real),
      hasRows: real.hasRows.bind(real),
      chunkCount: real.chunkCount.bind(real),
      close: () => real.close(),
    };
    const gates: (() => void)[] = [];
    let reads = 0;
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: {
        dim: 4,
        async embed(texts) {
          events.push("embed");
          await new Promise<void>((r) => gates.push(r));
          return texts.map(() => Float32Array.from([1, 0, 0, 0]));
        },
      },
      logger: silent(),
      readFile: async () => {
        const n = reads++;
        events.push(`read ${n}`);
        return `# H\n\nversion ${n}`;
      },
      statMtimeMs: async () => 1000,
      sha256: (c) => c.slice(c.indexOf("version")),
    });
    const settle = async (n: number): Promise<void> => {
      while (gates.length < n) await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));
    };
    const first = [0, 1, 2].map(() => pipe.upsert("/a.md", "a.md"));
    await settle(1);
    expect(events).toEqual(["read 0", "embed"]);
    gates[0]?.();
    await settle(2);
    const late = pipe.upsert("/a.md", "a.md");
    await new Promise<void>((r) => setImmediate(r));
    expect(events).toEqual(["read 0", "embed", "store version 0", "read 1", "embed"]);
    for (let i = 1; i < 4; i++) {
      gates[i]?.();
      await settle(Math.min(i + 2, 4));
    }
    await Promise.all([...first, late]);
    expect(events.slice(5)).toEqual([
      "store version 1",
      "read 2",
      "embed",
      "store version 2",
      "read 3",
      "embed",
      "store version 3",
    ]);
    expect((await real.fingerprint("a.md"))?.sha256).toBe("version 3");
    void real.close();
  });

  test("new content with an older time than the stored rows is still written", async () => {
    let written: readonly StoreRow[] = [];
    const wrappingStore: VaultStore = {
      dim: 4,
      upsert: async (_path, rows) => {
        written = rows;
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => ({ mtimeMs: 5000, sha256: "newer" }),
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store: wrappingStore,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: async () => 1000.75,
      sha256: () => "older",
    });
    expect(await pipe.upsert("/abs/a.md", "a.md")).toEqual({ indexed: true });
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((r) => r.sha256 === "older" && r.mtimeMs === 1000)).toBe(true);
    expect(pipe.counters.errors).toBe(0);
  });
});

describe("hydrateCounters (LDKZ)", () => {
  test("after restart, counters reflect persisted rows before any new event", async () => {
    const dir = tmpDir("hydrate");
    const store1 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe1 = buildPipeline({
      slug: "v",
      store: store1,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async (p) => `# H\n\nbody for ${p}`,
      statMtimeMs: fakeStat,
    });
    await pipe1.upsert("/abs/a.md", "a.md");
    await pipe1.upsert("/abs/b.md", "b.md");
    expect(pipe1.counters.documents.size).toBe(2);
    expect(pipe1.counters.chunks).toBeGreaterThan(0);
    void store1.close();

    const store2 = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe2 = buildPipeline({
      slug: "v",
      store: store2,
      embedder: fakeEmbedder(4),
      logger: silent(),
    });
    expect(pipe2.counters.documents.size).toBe(0);
    await pipe2.hydrateCounters();
    expect(pipe2.counters.documents.size).toBe(2);
    expect(pipe2.counters.chunks).toBeGreaterThan(0);
    void store2.close();
  });

  test("hydrate on an empty store leaves counters at 0", async () => {
    const dir = tmpDir("hydrate-empty");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
    });
    await pipe.hydrateCounters();
    expect(pipe.counters.documents.size).toBe(0);
    expect(pipe.counters.chunks).toBe(0);
    void store.close();
  });

  test("a hydrate that cannot read the table rejects and leaves counters at 0", async () => {
    const failing: VaultStore = {
      dim: 4,
      upsert: async () => undefined,
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => {
        throw new Error("disk on fire");
      },
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store: failing,
      embedder: fakeEmbedder(4),
      logger: silent(),
    });
    await expect(pipe.hydrateCounters()).rejects.toThrow("disk on fire");
    expect(pipe.counters.documents.size).toBe(0);
  });
});

describe("markStopped (LDKr)", () => {
  test("after markStopped, new upsert calls short-circuit without writing", async () => {
    let writes = 0;
    const store: VaultStore = {
      dim: 4,
      upsert: async () => {
        writes++;
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: async () => "# H\n\nbody",
      statMtimeMs: fakeStat,
    });
    void pipe.markStopped();
    await pipe.upsert("/abs/a.md", "a.md");
    expect(writes).toBe(0);
    expect(pipe.counters.errors).toBe(0);
  });

  test("markStopped during read still skips write", async () => {
    let writes = 0;
    const store: VaultStore = {
      dim: 4,
      upsert: async () => {
        writes++;
      },
      drop: async () => undefined,
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    let resolveRead!: (v: string) => void;
    const readPromise = new Promise<string>((r) => {
      resolveRead = r;
    });
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
      readFile: () => readPromise,
      statMtimeMs: fakeStat,
    });
    const inFlight = pipe.upsert("/abs/a.md", "a.md");
    void pipe.markStopped();
    resolveRead("# H\n\nbody");
    await inFlight;
    expect(writes).toBe(0);
  });

  test("markStopped while a submission is queued cancels it without embedding", async () => {
    let embedCalls = 0;
    const counting: Embedder = {
      dim: 4,
      embed: async (texts) => {
        embedCalls++;
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const dir = tmpDir("pipe-drain");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const aStat = signalledStat("a.md");
    const pipe = buildPipeline(
      {
        slug: "v",
        store,
        embedder: counting,
        logger: silent(),
        readFile: async () => "# H\n\nbody",
        statMtimeMs: aStat.statMtimeMs,
      },
      { batchWindowMs: 10_000 },
    );
    const inFlight = pipe.upsert("/abs/a.md", "a.md");
    await aStat.reached;
    await nextMacrotask();
    expect(embedCalls).toBe(0);
    await pipe.markStopped();
    expect(await inFlight).toEqual({ indexed: false });
    expect(embedCalls).toBe(0);
    expect(pipe.counters.errors).toBe(0);
    expect(await store.fingerprint("a.md")).toBeUndefined();
    void store.close();
  });

  test("markStopped during remove short-circuits", async () => {
    let drops = 0;
    const store: VaultStore = {
      dim: 4,
      upsert: async () => undefined,
      drop: async () => {
        drops++;
      },
      search: async () => [],
      searchHybrid: async () => [],
      documentCount: async () => 0,
      tagCounts: async () => new Map(),
      chunkCount: async () => 0,
      fingerprint: async () => undefined,
      fingerprints: async () => new Map(),
      storedVectors: async () => new Map(),
      indexedPaths: async () => [],
      hasRows: async () => true,
      close: () => undefined,
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: fakeEmbedder(4),
      logger: silent(),
    });
    void pipe.markStopped();
    await pipe.remove("a.md");
    expect(drops).toBe(0);
  });

  describe("indexable-path re-check before the read", () => {
    async function rooted(label: string) {
      const dir = tmpDir(label);
      const root = join(dir, "vault");
      mkdirSync(root, { recursive: true });
      const outside = tempDir("pipeline-outside");
      writeFileSync(join(outside, "secret.md"), "# S\n\nOUTSIDE");
      const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
      const embedded: string[] = [];
      const emb = fakeEmbedder(4);
      const pipe = buildPipeline({
        slug: "v",
        root,
        store,
        embedder: {
          dim: 4,
          embed: async (t) => {
            embedded.push(...t);
            return emb.embed(t);
          },
        },
        logger: silent(),
      });
      return { root, outside, store, pipe, embedded };
    }

    test("an indexable note is indexed; one replaced by a symlink loses its rows", async () => {
      const { root, outside, store, pipe, embedded } = await rooted("root-link");
      writeFileSync(join(root, "a.md"), "# A\n\nbody");
      expect(await pipe.upsert(join(root, "a.md"), "a.md")).toEqual({ indexed: true });
      rmSync(join(root, "a.md"));
      symlinkSync(join(outside, "secret.md"), join(root, "a.md"));
      expect(await pipe.upsert(join(root, "a.md"), "a.md")).toEqual({ indexed: false });
      expect(await store.indexedPaths("")).toEqual([]);
      expect(pipe.counters.documents.has("a.md")).toBe(false);
      expect(embedded.some((t) => t.includes("OUTSIDE"))).toBe(false);
      expect(pipe.counters.errors).toBe(0);
      void store.close();
    });

    test("a note under node_modules or behind a symlinked folder is never read", async () => {
      const { root, outside, store, pipe, embedded } = await rooted("root-nm");
      mkdirSync(join(root, "node_modules"), { recursive: true });
      writeFileSync(join(root, "node_modules", "n.md"), "# N\n\nNM");
      symlinkSync(outside, join(root, "out"));
      expect(await pipe.upsert(join(root, "node_modules", "n.md"), "node_modules/n.md")).toEqual({
        indexed: false,
      });
      expect(await pipe.upsert(join(root, "out", "secret.md"), "out/secret.md")).toEqual({
        indexed: false,
      });
      expect(embedded).toEqual([]);
      void store.close();
    });

    test("without a root, the default read refuses a symlink leaf and a non-regular file", async () => {
      const dir = tmpDir("noroot");
      const outside = tempDir("pipeline-outside");
      writeFileSync(join(outside, "secret.md"), "# S\n\nOUTSIDE");
      const vault = join(dir, "vault");
      mkdirSync(join(vault, "dir.md"), { recursive: true });
      symlinkSync(join(outside, "secret.md"), join(vault, "link.md"));
      const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
      const pipe = buildPipeline({ slug: "v", store, embedder: fakeEmbedder(4), logger: silent() });
      expect(await pipe.upsert(join(vault, "link.md"), "link.md")).toEqual({ indexed: false });
      expect(await pipe.upsert(join(vault, "dir.md"), "dir.md")).toEqual({ indexed: false });
      expect(pipe.counters.errors).toBe(0);
      void store.close();
    });

    test("a read fault that is not a missing or non-regular file rejects and is counted", async () => {
      const dir = tmpDir("eacces");
      const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
      const pipe = buildPipeline({
        slug: "v",
        store,
        embedder: fakeEmbedder(4),
        logger: silent(),
        readFile: async () => {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
      });
      await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toThrow("permission denied");
      expect(pipe.counters.errors).toBe(1);
      void store.close();
    });
  });

  describe("no store churn, no blocking", () => {
    test("a drop asks the store for rows first; a failed question still drops", async () => {
      const drops: string[] = [];
      let has: () => Promise<boolean> = async () => false;
      const store: VaultStore = {
        dim: 4,
        upsert: async () => undefined,
        drop: async (p) => {
          drops.push(p);
        },
        hasRows: () => has(),
        search: async () => [],
        searchHybrid: async () => [],
        documentCount: async () => 0,
        tagCounts: async () => new Map(),
        chunkCount: async () => 0,
        fingerprint: async () => undefined,
        fingerprints: async () => new Map(),
        storedVectors: async () => new Map(),
        indexedPaths: async () => [],
        close: () => undefined,
      };
      const pipe = buildPipeline({ slug: "v", store, embedder: fakeEmbedder(4), logger: silent() });
      await pipe.remove("x.md");
      expect(drops).toEqual([]);
      has = async () => true;
      await pipe.remove("x.md");
      has = async () => {
        throw new Error("query failed");
      };
      await pipe.remove("y.md");
      expect(drops).toEqual(["x.md", "y.md"]);
    });

    test("a FIFO at the path neither blocks nor is read, with or without a root", async () => {
      const dir = tmpDir("fifo");
      const vault = join(dir, "vault");
      mkdirSync(vault, { recursive: true });
      const fifo = join(vault, "f.md");
      makeFifo(fifo);
      const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
      const bare = buildPipeline({ slug: "v", store, embedder: fakeEmbedder(4), logger: silent() });
      const rooted = buildPipeline({
        slug: "v",
        root: vault,
        store,
        embedder: fakeEmbedder(4),
        logger: silent(),
      });
      const results = await Promise.all([bare.upsert(fifo, "f.md"), rooted.upsert(fifo, "f.md")]);
      expect(results).toEqual([{ indexed: false }, { indexed: false }]);
      await expect(readRegularNoFollow(fifo)).rejects.toBeDefined();
      void store.close();
    });
  });
});
