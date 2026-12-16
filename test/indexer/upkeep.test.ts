import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Dirent, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import { startIndexer } from "../../src/indexer/index.ts";
import {
  type OpenVaultStoreOptions,
  type StoreRow,
  UPKEEP_COMMIT_INTERVAL,
  UPKEEP_CUTOFF_SLACK_MS,
  UPKEEP_RETENTION_MS,
  type UpkeepOptions,
  openVaultStore,
} from "../../src/indexer/store.ts";
import { type Logger, createLogger } from "../../src/log.ts";
import { lanceScratchSweeper, tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";

let sweepLanceScratch = (): void => undefined;
beforeAll(() => {
  sweepLanceScratch = lanceScratchSweeper();
});
afterAll(() => sweepLanceScratch());

const DIM = 16;

function tmpDir(label: string): string {
  return tempDir(`upkeep-${label}`);
}

function capturing(): { logger: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    },
  });
  return { logger, lines };
}

function noteRows(path: string, chunks: number, gen: number): StoreRow[] {
  return Array.from({ length: chunks }, (_, i) => ({
    path,
    chunkIndex: i,
    headingPath: [`H${i}`],
    text: `generation ${gen} chunk ${i}`,
    embedText: `${path}\nH${i}\n\nalpha generation ${gen} chunk ${i}`,
    frontmatter: {},
    links: [],
    tags: [],
    mtimeMs: gen,
    sha256: `sha-${gen}`,
    vector: Float32Array.from({ length: DIM }, (_, d) => Math.sin(gen * 31 + i * 7 + d)),
  }));
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

function countFiles(dir: string): number {
  let n = 0;
  for (const e of entries(dir)) {
    n += e.isDirectory() ? countFiles(join(dir, e.name)) : 1;
  }
  return n;
}

function countBytes(dir: string): number {
  let n = 0;
  for (const e of entries(dir)) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      n += countBytes(path);
      continue;
    }
    try {
      n += statSync(path).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return n;
}

function countManifests(dataDir: string, slug: string): number {
  return entries(join(tableDir(dataDir, slug), "_versions")).filter((e) =>
    e.name.endsWith(".manifest"),
  ).length;
}

function tableDir(dataDir: string, slug: string): string {
  return join(dataDir, "lancedb", `${slug}.lance`);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  pollMs = 25,
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, pollMs));
  }
}

type Optimize = lancedb.Table["optimize"];

function optimizeSpy(
  wrap: (run: () => ReturnType<Optimize>, call: number) => ReturnType<Optimize>,
): { connect: typeof lancedb.connect; calls: () => number; running: () => number } {
  let calls = 0;
  let running = 0;
  const connect = (async (...args: Parameters<typeof lancedb.connect>) => {
    const db = await lancedb.connect(...args);
    const opened = db as unknown as Record<
      "openTable" | "createEmptyTable",
      (...a: unknown[]) => Promise<lancedb.Table>
    >;
    for (const name of ["openTable", "createEmptyTable"] as const) {
      const orig = opened[name].bind(db);
      opened[name] = async (...a) => {
        const table = await orig(...a);
        const optimize = table.optimize.bind(table);
        table.optimize = async (...o) => {
          calls++;
          running++;
          try {
            return await wrap(() => optimize(...o), calls);
          } finally {
            running--;
          }
        };
        return table;
      };
    }
    return db;
  }) as typeof lancedb.connect;
  return { connect, calls: () => calls, running: () => running };
}

async function openStore(
  dataDir: string,
  upkeep: UpkeepOptions,
  extra: Pick<OpenVaultStoreOptions, "connect" | "logger"> = {},
) {
  return openVaultStore({ dataDir, slug: "v", dim: DIM, upkeep, ...extra });
}

describe("store upkeep", () => {
  test("interval, retention and slack constants match the spec", () => {
    expect(UPKEEP_COMMIT_INTERVAL).toBe(50);
    expect(UPKEEP_RETENTION_MS).toBe(10 * 60_000);
    expect(UPKEEP_CUTOFF_SLACK_MS).toBe(60_000);
  });

  test("200 rewrites of one note stay under a fixed number of files and versions", async () => {
    const dataDir = tmpDir("growth");
    const { connect, calls, running } = optimizeSpy((run) => run());
    const store = await openStore(dataDir, { retentionMs: 300, cutoffSlackMs: 100 }, { connect });
    let maxFiles = 0;
    let maxVersions = 0;
    for (let gen = 0; gen < 200; gen++) {
      const paced = new Promise<void>((r) => setTimeout(r, 20));
      await store.upsert("note.md", noteRows("note.md", 10, gen));
      if ((gen + 1) % UPKEEP_COMMIT_INTERVAL === 0) {
        const expected = ((gen + 1) / UPKEEP_COMMIT_INTERVAL) * 2;
        await waitFor(() => calls() >= expected && running() === 0);
      }
      maxFiles = Math.max(maxFiles, countFiles(tableDir(dataDir, "v")));
      maxVersions = Math.max(maxVersions, countManifests(dataDir, "v"));
      await paced;
    }
    await store.close();
    expect(maxFiles).toBeLessThan(300);
    expect(maxVersions).toBeLessThan(100);
  }, 120_000);

  test("without upkeep the same rewrites keep every version", async () => {
    const dataDir = tmpDir("growth-off");
    const store = await openStore(dataDir, { commitInterval: 1_000_000 });
    for (let gen = 0; gen < 200; gen++) {
      await store.upsert("note.md", noteRows("note.md", 10, gen));
    }
    await store.close();
    expect(countFiles(tableDir(dataDir, "v"))).toBeGreaterThan(600);
    expect(countManifests(dataDir, "v")).toBeGreaterThan(200);
  }, 120_000);

  test("a burst shorter than the cutoff margin is pruned once the quiet runs have gone", async () => {
    const dataDir = tmpDir("burst");
    const { connect, calls, running } = optimizeSpy((run) => run());
    const retentionMs = 6_000;
    const cutoffSlackMs = (retentionMs * UPKEEP_CUTOFF_SLACK_MS) / UPKEEP_RETENTION_MS;
    const store = await openStore(
      dataDir,
      { commitInterval: 1_000_000, retentionMs, cutoffSlackMs },
      { connect },
    );
    await store.upsert("note.md", noteRows("note.md", 10, 0));
    const firstWrite = countBytes(tableDir(dataDir, "v"));
    const start = Date.now();
    for (let gen = 1; gen < 20; gen++) {
      await store.upsert("note.md", noteRows("note.md", 10, gen));
    }
    expect(Date.now() - start).toBeLessThan(cutoffSlackMs);
    expect(countManifests(dataDir, "v")).toBeGreaterThanOrEqual(20);
    expect(countBytes(tableDir(dataDir, "v"))).toBeGreaterThan(firstWrite * 10);
    expect(calls()).toBe(0);
    await waitFor(
      () => countManifests(dataDir, "v") <= 5 && running() === 0,
      retentionMs * 3,
    ).catch(() => undefined);
    await store.close();
    expect(countManifests(dataDir, "v")).toBeLessThanOrEqual(5);
    expect(countBytes(tableDir(dataDir, "v"))).toBeLessThan(firstWrite * 10);
  }, 60_000);

  test("a reopened store with an old burst and no new commit shrinks after its startup upkeep", async () => {
    const dataDir = tmpDir("reopen");
    const retentionMs = 6_000;
    const cutoffSlackMs = (retentionMs * UPKEEP_CUTOFF_SLACK_MS) / UPKEEP_RETENTION_MS;
    const upkeep = { commitInterval: 1_000_000, retentionMs, cutoffSlackMs };
    const writer = await openStore(dataDir, upkeep);
    await writer.upsert("note.md", noteRows("note.md", 10, 0));
    const firstWrite = countBytes(tableDir(dataDir, "v"));
    const start = Date.now();
    for (let gen = 1; gen < 20; gen++) {
      await writer.upsert("note.md", noteRows("note.md", 10, gen));
    }
    expect(Date.now() - start).toBeLessThan(cutoffSlackMs);
    await writer.close();
    expect(countManifests(dataDir, "v")).toBeGreaterThanOrEqual(20);

    const { connect, running } = optimizeSpy((run) => run());
    const store = await openStore(dataDir, upkeep, { connect });
    await store.upkeep?.();
    await waitFor(
      () => countManifests(dataDir, "v") <= 5 && running() === 0,
      retentionMs * 3,
    ).catch(() => undefined);
    await store.close();
    expect(countManifests(dataDir, "v")).toBeLessThanOrEqual(5);
    expect(countBytes(tableDir(dataDir, "v"))).toBeLessThan(firstWrite * 10);
  }, 60_000);

  test("a failed quiet run is tried again without a new commit", async () => {
    const dataDir = tmpDir("quiet-retry");
    const { logger, lines } = capturing();
    const { connect, running } = optimizeSpy((run, call) =>
      call === 1 ? Promise.reject(new Error("optimize exploded")) : run(),
    );
    const retentionMs = 6_000;
    const cutoffSlackMs = (retentionMs * UPKEEP_CUTOFF_SLACK_MS) / UPKEEP_RETENTION_MS;
    const store = await openStore(
      dataDir,
      { commitInterval: 1_000_000, retentionMs, cutoffSlackMs },
      { connect, logger },
    );
    await store.upsert("note.md", noteRows("note.md", 10, 0));
    const firstWrite = countBytes(tableDir(dataDir, "v"));
    const start = Date.now();
    for (let gen = 1; gen < 20; gen++) {
      await store.upsert("note.md", noteRows("note.md", 10, gen));
    }
    expect(Date.now() - start).toBeLessThan(cutoffSlackMs);
    await waitFor(
      () => countManifests(dataDir, "v") <= 5 && running() === 0,
      retentionMs * 4,
    ).catch(() => undefined);
    await store.close();
    expect(lines.filter((l) => l.msg === "indexer: store upkeep failed")).toHaveLength(1);
    expect(countManifests(dataDir, "v")).toBeLessThanOrEqual(5);
    expect(countBytes(tableDir(dataDir, "v"))).toBeLessThan(firstWrite * 10);
  }, 60_000);

  test("searches and writes running during upkeep all succeed and return full results", async () => {
    const dataDir = tmpDir("concurrent");
    const { connect, calls } = optimizeSpy((run) => run());
    const store = await openStore(dataDir, { commitInterval: 3 }, { connect });
    for (let p = 0; p < 30; p++) await store.upsert(`p${p}.md`, noteRows(`p${p}.md`, 10, 0));
    expect(await store.chunkCount()).toBe(300);

    let stop = false;
    const observed: { chunks: number; vector: number; hybrid: number }[] = [];
    const searcher = (async () => {
      while (!stop) {
        const q = Float32Array.from({ length: DIM }, (_, d) => Math.cos(d));
        const [chunks, vector, hybrid] = await Promise.all([
          store.chunkCount(),
          store.search(q, { limit: 20 }),
          store.searchHybrid(q, "alpha", { limit: 20, perArmCandidates: 20 }),
        ]);
        observed.push({ chunks, vector: vector.length, hybrid: hybrid.length });
      }
    })();
    const writers = Array.from({ length: 4 }, async (_, w) => {
      for (let gen = 1; gen <= 30; gen++) {
        await store.upsert(`p${w}.md`, noteRows(`p${w}.md`, 10, gen));
        if (gen % 10 === 0) await store.upkeep?.();
      }
    });
    const results = await Promise.allSettled(writers);
    stop = true;
    await searcher;
    await store.close();

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(calls()).toBeGreaterThan(0);
    expect(observed.length).toBeGreaterThan(0);
    for (const o of observed) {
      expect(o.chunks).toBe(300);
      expect(o.vector).toBe(20);
      expect(o.hybrid).toBeGreaterThanOrEqual(20);
    }
  }, 120_000);

  test("a failing upkeep run is logged, fails no write, and is tried again after the next 50 commits", async () => {
    const dataDir = tmpDir("failing");
    const { logger, lines } = capturing();
    const { connect, calls } = optimizeSpy((run, call) =>
      call === 1 ? Promise.reject(new Error("optimize exploded")) : run(),
    );
    const store = await openStore(dataDir, {}, { connect, logger });
    for (let gen = 0; gen < UPKEEP_COMMIT_INTERVAL; gen++) {
      await store.upsert("note.md", noteRows("note.md", 2, gen));
    }
    await waitFor(() => lines.some((l) => l.msg === "indexer: store upkeep failed"));
    expect(calls()).toBe(1);
    expect(lines.find((l) => l.msg === "indexer: store upkeep failed")).toMatchObject({
      level: "warn",
      vault: "v",
      error: "optimize exploded",
    });

    for (let gen = 0; gen < UPKEEP_COMMIT_INTERVAL - 1; gen++) {
      await store.drop(`gone-${gen}.md`);
    }
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(calls()).toBe(1);
    await store.upsert("note.md", noteRows("note.md", 2, 999));
    await waitFor(() => calls() >= 3);
    await store.close();
    expect(lines.filter((l) => l.msg === "indexer: store upkeep failed")).toHaveLength(1);
  }, 60_000);

  test("close waits for a running upkeep, and upkeep after close does nothing", async () => {
    const dataDir = tmpDir("close");
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { connect, calls } = optimizeSpy(async (run, call) => {
      if (call === 1) await gate;
      return run();
    });
    const store = await openStore(dataDir, { commitInterval: 1_000_000 }, { connect });
    await store.upsert("note.md", noteRows("note.md", 2, 0));
    const running = store.upkeep?.();
    await waitFor(() => calls() === 1);
    let closed = false;
    const closing = Promise.resolve(store.close()).then(() => {
      closed = true;
    });
    await new Promise<void>((r) => setTimeout(r, 50));
    expect(closed).toBe(false);
    release();
    await running;
    await closing;
    expect(closed).toBe(true);
    expect(calls()).toBe(2);
    await store.upkeep?.();
    expect(calls()).toBe(2);
  });
});

function makeConfig(dataDir: string): Config {
  return {
    obsidianAuthToken: undefined,
    vaults: [{ name: "v", slug: "v" }],
    dataDir,
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "x",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
  };
}

describe("upkeep after the initial scan", () => {
  test("after the initial scan of 600 rows, no row is outside the indexes", async () => {
    const dataDir = tmpDir("scan");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    for (let n = 0; n < 60; n++) {
      const sections = Array.from(
        { length: 10 },
        (_, s) => `# Note ${n} section ${s}\n\nbody ${n} ${s} alpha\n`,
      );
      writeFileSync(join(root, `n${n}.md`), sections.join("\n"));
    }
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: createLogger({ level: "error", write: () => undefined }),
      embedder: buildHashEmbedder(DIM),
    });
    await waitFor(() => indexer.status("v")?.state === "ready", 60_000);
    await indexer.stop();

    const db = await lancedb.connect(join(dataDir, "lancedb"));
    const table = await db.openTable("v");
    try {
      expect(await table.countRows()).toBe(600);
      const names = new Set((await table.listIndices()).map((i) => i.name));
      expect([...names].sort()).toEqual(["embed_text_idx", "vector_idx"]);
      for (const name of names) {
        const stats = await table.indexStats(name);
        expect(stats?.numIndexedRows).toBe(600);
        expect(stats?.numUnindexedRows).toBe(0);
      }
    } finally {
      table.close();
      db.close();
    }
  }, 120_000);
});
