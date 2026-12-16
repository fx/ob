import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { Field, FixedSizeList, Float32, Schema } from "apache-arrow";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import {
  PipelineVersionMismatchError,
  StoreDimensionMismatchError,
  startIndexer,
} from "../../src/indexer/index.ts";
import {
  EmbeddingModelReadError,
  PIPELINE_VERSION,
  type StoreRow,
  embeddingModelPath,
  openVaultStore,
  pipelineVersionPath,
  readEmbeddingModel,
  readPipelineVersion,
  reconcileStore,
  writeEmbeddingModel,
  writePipelineVersion,
} from "../../src/indexer/store.ts";
import { type Logger, createLogger } from "../../src/log.ts";
import { stopWhenSettled } from "../helpers/indexer.ts";
import { tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function tmpDataDir(label: string): string {
  return tempDir(`model-${label}`);
}

function makeConfig(over: Partial<Config> = {}): Config {
  return {
    obsidianAuthToken: undefined,
    vaults: [{ name: "v", slug: "v" }],
    dataDir: "/tmp/will-be-overridden",
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "model-a",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
    ...over,
  };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 25));
  }
}

function row(path: string, dim: number): StoreRow {
  return {
    path,
    chunkIndex: 0,
    headingPath: [],
    text: "t",
    embedText: `${path}\n\nt`,
    frontmatter: {},
    links: [],
    tags: [],
    mtimeMs: 1,
    sha256: "h",
    vector: Float32Array.from({ length: dim }, () => 0.5),
  };
}

async function seedTable(dataDir: string, slug: string, dim: number): Promise<void> {
  const store = await openVaultStore({ dataDir, slug, dim });
  await store.upsert("a.md", [row("a.md", dim)]);
  store.close();
}

async function tableNames(dataDir: string): Promise<string[]> {
  const db = await lancedb.connect(join(dataDir, "lancedb"));
  try {
    return (await db.tableNames()).sort();
  } finally {
    db.close();
  }
}

async function rowCount(dataDir: string, slug: string): Promise<number> {
  const db = await lancedb.connect(join(dataDir, "lancedb"));
  try {
    const t = await db.openTable(slug);
    try {
      return await t.countRows();
    } finally {
      t.close();
    }
  } finally {
    db.close();
  }
}

function countingEmbedder(inner: Embedder): Embedder & { chunkTexts: () => number } {
  let texts = 0;
  return {
    get dim(): number {
      return inner.dim;
    },
    chunkTexts: () => texts,
    async embed(input: string[]): Promise<Float32Array[]> {
      texts += input.length;
      return inner.embed(input);
    },
  };
}

const MODEL_A = { provider: "transformers", model: "model-a" } as const;
const MODEL_B = { provider: "transformers", model: "model-b" } as const;

describe("embedding-model record file", () => {
  test("missing reads as undefined; a write round-trips and leaves no temporary file", () => {
    const dataDir = tmpDataDir("rt");
    expect(readEmbeddingModel(dataDir)).toBeUndefined();
    writeEmbeddingModel(dataDir, MODEL_A);
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_A);
    writeEmbeddingModel(dataDir, { provider: "openai", model: "m" });
    expect(readEmbeddingModel(dataDir)).toEqual({ provider: "openai", model: "m" });
    expect(readdirSync(join(dataDir, "lancedb"))).toEqual([".embedding_model"]);
  });

  test("content without a provider and a model id is malformed", () => {
    const dataDir = tmpDataDir("malformed");
    mkdirSync(join(dataDir, "lancedb"), { recursive: true });
    for (const body of [
      "not json",
      "[]",
      "null",
      '{"provider":"x"}',
      '{"provider":1,"model":"m"}',
    ]) {
      writeFileSync(embeddingModelPath(dataDir), body);
      expect(readEmbeddingModel(dataDir)).toBe("malformed");
    }
  });

  test("a record that exists but cannot be read throws, naming the record", () => {
    const dataDir = tmpDataDir("unreadable");
    mkdirSync(embeddingModelPath(dataDir), { recursive: true });
    expect(() => readEmbeddingModel(dataDir)).toThrow(EmbeddingModelReadError);
    expect(() => readEmbeddingModel(dataDir)).toThrow(".embedding_model");
  });
});

describe("reconcileStore", () => {
  const base = { slugs: ["v"], dim: 4, model: MODEL_A };

  test("a fresh data dir records the version and the model", async () => {
    const dataDir = tmpDataDir("fresh");
    await reconcileStore({ ...base, dataDir });
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION);
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_A);
  });

  test("the same model changes nothing", async () => {
    const dataDir = tmpDataDir("same");
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "old", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    writeEmbeddingModel(dataDir, MODEL_A);
    await reconcileStore({ ...base, dataDir });
    expect(await tableNames(dataDir)).toEqual(["old", "v"]);
    expect(await rowCount(dataDir, "v")).toBe(1);
  });

  test("a different model drops every table, configured or not, and records the new model", async () => {
    const dataDir = tmpDataDir("switch");
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "old", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    writeEmbeddingModel(dataDir, MODEL_A);
    const lines: string[] = [];
    await reconcileStore({
      ...base,
      dataDir,
      model: { provider: "openai", model: "model-b" },
      logger: createLogger({ level: "info", write: (l) => lines.push(l) }),
    });
    expect(await tableNames(dataDir)).toEqual([]);
    expect(readEmbeddingModel(dataDir)).toEqual({ provider: "openai", model: "model-b" });
    expect(lines.some((l) => l.includes("old") && l.includes("model-b"))).toBe(true);
  });

  for (const [label, model] of [
    ["only the provider", { provider: "openai", model: MODEL_A.model }],
    ["only the model", { provider: MODEL_A.provider, model: "model-b" }],
  ] as const) {
    test(`a change of ${label} drops every table and records the new model`, async () => {
      const dataDir = tmpDataDir(`switch-${label.replaceAll(" ", "-")}`);
      await seedTable(dataDir, "v", 4);
      writePipelineVersion(dataDir, PIPELINE_VERSION);
      writeEmbeddingModel(dataDir, MODEL_A);
      await reconcileStore({ ...base, dataDir, model });
      expect(await tableNames(dataDir)).toEqual([]);
      expect(readEmbeddingModel(dataDir)).toEqual(model);
    });
  }

  test("a malformed record rebuilds every table", async () => {
    const dataDir = tmpDataDir("malformed-rebuild");
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "old", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    writeFileSync(embeddingModelPath(dataDir), "garbage");
    await reconcileStore({ ...base, dataDir });
    expect(await tableNames(dataDir)).toEqual([]);
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_A);
  });

  test("a missing record is adopted when every configured table has the embedder's dimension", async () => {
    const dataDir = tmpDataDir("adopt");
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "old", 8);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    await reconcileStore({ ...base, dataDir });
    expect(await tableNames(dataDir)).toEqual(["old", "v"]);
    expect(await rowCount(dataDir, "v")).toBe(1);
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_A);
  });

  test("a missing record with a configured table of another dimension fails and records nothing", async () => {
    const dataDir = tmpDataDir("adopt-mismatch");
    await seedTable(dataDir, "v", 8);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    let err: unknown;
    try {
      await reconcileStore({ ...base, dataDir });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect((err as Error).message).toContain("table=8 provider=4");
    expect(existsSync(embeddingModelPath(dataDir))).toBe(false);
    expect(await rowCount(dataDir, "v")).toBe(1);
  });

  interface Faults {
    schema?: "unreadable" | number;
    tableClose?: boolean;
    dbClose?: boolean;
    drop?: boolean;
  }

  function faulty(f: Faults): typeof lancedb.connect {
    return (async (path: string) => {
      const db = await lancedb.connect(path);
      return {
        tableNames: () => db.tableNames(),
        dropTable: (name: string) =>
          f.drop === true ? Promise.reject(new Error("drop failed")) : db.dropTable(name),
        close: () => {
          db.close();
          if (f.dbClose === true) throw new Error("connection close failed");
        },
        openTable: async (name: string) => {
          const table = await db.openTable(name);
          return {
            schema: async () => {
              if (f.schema === "unreadable") throw new Error("schema unreadable");
              if (typeof f.schema === "number") {
                return new Schema([
                  new Field(
                    "vector",
                    new FixedSizeList(f.schema, new Field("item", new Float32(), true)),
                    false,
                  ),
                ]);
              }
              return table.schema();
            },
            close: () => {
              table.close();
              if (f.tableClose === true) throw new Error("table close failed");
            },
          };
        },
      };
    }) as unknown as typeof lancedb.connect;
  }

  test("a table close that fails after an unreadable schema does not fail reconciliation", async () => {
    const dataDir = tmpDataDir("close-after-schema");
    await reconcileStore({ ...base, dataDir });
    await seedTable(dataDir, "v", 4);
    const connect = faulty({ schema: "unreadable", tableClose: true });
    await reconcileStore({ ...base, dataDir, connect });
    expect(await tableNames(dataDir)).toEqual(["v"]);
  });

  test("a table close that fails does not hide a dimension mismatch", async () => {
    const dataDir = tmpDataDir("close-after-mismatch");
    await reconcileStore({ ...base, dataDir });
    await seedTable(dataDir, "v", 4);
    const connect = faulty({ schema: 8, tableClose: true });
    await expect(reconcileStore({ ...base, dataDir, connect })).rejects.toBeInstanceOf(
      StoreDimensionMismatchError,
    );
  });

  test("a connection close that fails does not fail reconciliation", async () => {
    const dataDir = tmpDataDir("db-close");
    await reconcileStore({ ...base, dataDir });
    await seedTable(dataDir, "v", 4);
    await reconcileStore({ ...base, dataDir, connect: faulty({ dbClose: true }) });
    await reconcileStore({ ...base, model: MODEL_B, dataDir, connect: faulty({ dbClose: true }) });
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_B);
    expect(await tableNames(dataDir)).toEqual([]);
  });

  test("a rebuild whose drop fails removes the table's folder instead", async () => {
    const dataDir = tmpDataDir("drop-fails");
    await reconcileStore({ ...base, slugs: ["v", "w"], dataDir });
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "w", 4);
    const lines: string[] = [];
    await reconcileStore({
      ...base,
      model: MODEL_B,
      slugs: ["v", "w"],
      dataDir,
      connect: faulty({ drop: true }),
      logger: createLogger({ level: "info", write: (l) => lines.push(l) }),
    });
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_B);
    expect(existsSync(join(dataDir, "lancedb", "v.lance"))).toBe(false);
    expect(existsSync(join(dataDir, "lancedb", "w.lance"))).toBe(false);
    expect(await tableNames(dataDir)).toEqual([]);
    expect(lines.some((l) => l.includes("table could not be dropped"))).toBe(true);
  });

  test("a configured table whose schema cannot be read is left to its vault's open", async () => {
    const dataDir = tmpDataDir("schema-unreadable");
    await reconcileStore({ ...base, slugs: ["v", "w"], dataDir });
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "w", 4);
    const connect = (async (path: string) => {
      const db = await lancedb.connect(path);
      return {
        tableNames: () => db.tableNames(),
        dropTable: (name: string) => db.dropTable(name),
        close: () => db.close(),
        openTable: async (name: string) => {
          const table = await db.openTable(name);
          if (name !== "v") return table;
          return {
            schema: () => Promise.reject(new Error("schema unreadable")),
            close: () => table.close(),
          };
        },
      };
    }) as unknown as typeof lancedb.connect;
    await reconcileStore({ ...base, slugs: ["v", "w"], dataDir, connect });
    expect(await tableNames(dataDir)).toEqual(["v", "w"]);
    await expect(
      reconcileStore({ ...base, dim: 8, slugs: ["v", "w"], dataDir, connect }),
    ).rejects.toBeInstanceOf(StoreDimensionMismatchError);
  });

  test("a missing record checks a table with no vector column as a mismatch", async () => {
    const dataDir = tmpDataDir("adopt-novector");
    const db = await lancedb.connect(join(dataDir, "lancedb"));
    await db.createTable("v", [{ path: "a.md" }]);
    db.close();
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    await expect(reconcileStore({ ...base, dataDir })).rejects.toBeInstanceOf(
      StoreDimensionMismatchError,
    );
    expect(existsSync(embeddingModelPath(dataDir))).toBe(false);
  });

  test("an older version drops every table first, so a missing record has nothing to check", async () => {
    const dataDir = tmpDataDir("adopt-older");
    await seedTable(dataDir, "v", 8);
    await seedTable(dataDir, "old", 8);
    writePipelineVersion(dataDir, 1);
    await reconcileStore({ ...base, dataDir });
    expect(await tableNames(dataDir)).toEqual([]);
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION);
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_A);
  });

  test("an unreadable record fails before any table is dropped or sidecar written", async () => {
    const dataDir = tmpDataDir("unreadable-reconcile");
    await seedTable(dataDir, "v", 4);
    writePipelineVersion(dataDir, 1);
    mkdirSync(embeddingModelPath(dataDir));
    await expect(reconcileStore({ ...base, dataDir })).rejects.toBeInstanceOf(
      EmbeddingModelReadError,
    );
    expect(await rowCount(dataDir, "v")).toBe(1);
    expect(readPipelineVersion(dataDir)).toBe(1);
  });

  test("a newer pipeline version is refused before the record is read", async () => {
    const dataDir = tmpDataDir("newer");
    await seedTable(dataDir, "v", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION + 1);
    writeFileSync(embeddingModelPath(dataDir), "written by a newer binary");
    await expect(reconcileStore({ ...base, dataDir })).rejects.toBeInstanceOf(
      PipelineVersionMismatchError,
    );
    expect(readFileSync(embeddingModelPath(dataDir), "utf8")).toBe("written by a newer binary");
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION + 1);
    expect(await rowCount(dataDir, "v")).toBe(1);
  });
});

describe("startIndexer with the embedding-model record", () => {
  test("scenario: embedding model switched rebuilds every table at the new dimension", async () => {
    const dataDir = tmpDataDir("idx-switch");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    const first = await startIndexer(makeConfig({ dataDir }), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    await waitFor(() => first.status("v")?.state === "ready");
    await first.stop();
    await seedTable(dataDir, "old", 4);

    const cfg = makeConfig({
      dataDir,
      embeddingProvider: "openai",
      embeddingModel: "text-embedding-3-small",
      openaiApiKey: "sk-not-a-real-key",
    });
    const second = await startIndexer(cfg, { logger: silent(), embedder: buildHashEmbedder(8) });
    cleanup.push(() => stopWhenSettled(second, ["v"]));
    await waitFor(() => second.status("v")?.state === "ready");
    expect(await tableNames(dataDir)).toEqual(["v"]);
    expect(second.status("v")?.chunks).toBe(1);
    expect(readEmbeddingModel(dataDir)).toEqual({
      provider: "openai",
      model: "text-embedding-3-small",
    });
  }, 30_000);

  test("scenario: a pipeline upgrade leaves no table but the configured vaults'", async () => {
    const dataDir = tmpDataDir("idx-upgrade");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    await seedTable(dataDir, "v", 4);
    await seedTable(dataDir, "old", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION - 1);
    writeEmbeddingModel(dataDir, MODEL_A);
    const emb = countingEmbedder(buildHashEmbedder(4));
    const indexer = await startIndexer(makeConfig({ dataDir }), {
      logger: silent(),
      embedder: emb,
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(await tableNames(dataDir)).toEqual(["v"]);
    expect(indexer.status("v")?.chunks).toBe(1);
    expect(emb.chunkTexts()).toBe(1);
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION);
  }, 30_000);

  test("scenario: first start after an upgrade adopts the model without re-embedding", async () => {
    const dataDir = tmpDataDir("idx-adopt");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    const first = await startIndexer(makeConfig({ dataDir }), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    await waitFor(() => first.status("v")?.state === "ready");
    await first.stop();
    rmSync(embeddingModelPath(dataDir));

    const emb = countingEmbedder(buildHashEmbedder(4));
    const second = await startIndexer(makeConfig({ dataDir }), { logger: silent(), embedder: emb });
    cleanup.push(() => stopWhenSettled(second, ["v"]));
    await waitFor(() => second.status("v")?.state === "ready");
    expect(emb.chunkTexts()).toBe(0);
    expect(second.status("v")?.chunks).toBe(1);
    expect(readEmbeddingModel(dataDir)).toEqual(MODEL_A);
  }, 30_000);

  test("scenario: first start after an upgrade with a model of another dimension fails and records nothing", async () => {
    const dataDir = tmpDataDir("idx-adopt-dim");
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    await seedTable(dataDir, "v", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    await expect(
      startIndexer(makeConfig({ dataDir }), { logger: silent(), embedder: buildHashEmbedder(8) }),
    ).rejects.toBeInstanceOf(StoreDimensionMismatchError);
    expect(existsSync(embeddingModelPath(dataDir))).toBe(false);
    expect(await rowCount(dataDir, "v")).toBe(1);
  });

  test("scenario: an unreadable record fails startup and changes nothing", async () => {
    const dataDir = tmpDataDir("idx-unreadable");
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    await seedTable(dataDir, "v", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    mkdirSync(embeddingModelPath(dataDir));
    await expect(
      startIndexer(makeConfig({ dataDir, embeddingModel: "model-b" }), {
        logger: silent(),
        embedder: buildHashEmbedder(4),
      }),
    ).rejects.toBeInstanceOf(EmbeddingModelReadError);
    expect(await rowCount(dataDir, "v")).toBe(1);
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION);
  });

  test("scenario: a newer pipeline version with a different recorded model is refused untouched", async () => {
    const dataDir = tmpDataDir("idx-newer");
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    await seedTable(dataDir, "v", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION + 1);
    writeEmbeddingModel(dataDir, { provider: "openai", model: "other" });
    await expect(
      startIndexer(makeConfig({ dataDir }), { logger: silent(), embedder: buildHashEmbedder(4) }),
    ).rejects.toBeInstanceOf(PipelineVersionMismatchError);
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION + 1);
    expect(readEmbeddingModel(dataDir)).toEqual({ provider: "openai", model: "other" });
    expect(await rowCount(dataDir, "v")).toBe(1);
  });

  test("scenario: same model id, new dimension fails before a new vault listed first gets a table", async () => {
    const dataDir = tmpDataDir("idx-dim-first");
    mkdirSync(join(dataDir, "vaults", "old"), { recursive: true });
    mkdirSync(join(dataDir, "vaults", "fresh"), { recursive: true });
    writeFileSync(join(dataDir, "vaults", "fresh", "note.md"), "# Fresh\n\nnew vault body");
    await seedTable(dataDir, "old", 4);
    writePipelineVersion(dataDir, PIPELINE_VERSION);
    writeEmbeddingModel(dataDir, MODEL_A);
    const versionBefore = readFileSync(pipelineVersionPath(dataDir), "utf8");
    const modelBefore = readFileSync(embeddingModelPath(dataDir), "utf8");
    const inner = buildHashEmbedder(8);
    const noteTexts: string[] = [];
    const embedder: Embedder = {
      dim: inner.dim,
      async embed(texts) {
        noteTexts.push(...texts.filter((t) => t.startsWith("note.md\n")));
        return inner.embed(texts);
      },
    };
    const cfg = makeConfig({
      dataDir,
      vaults: [
        { name: "fresh", slug: "fresh" },
        { name: "old", slug: "old" },
      ],
    });
    let err: unknown;
    try {
      const idx = await startIndexer(cfg, { logger: silent(), embedder });
      cleanup.push(() => stopWhenSettled(idx, ["fresh", "old"]));
    } catch (e) {
      err = e;
    }
    await new Promise<void>((r) => setTimeout(r, 300));
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect((err as Error).message).toContain("table=4 provider=8");
    expect(await tableNames(dataDir)).toEqual(["old"]);
    expect(noteTexts).toEqual([]);
    expect(readFileSync(pipelineVersionPath(dataDir), "utf8")).toBe(versionBefore);
    expect(readFileSync(embeddingModelPath(dataDir), "utf8")).toBe(modelBefore);
    expect(await rowCount(dataDir, "old")).toBe(1);
  });

  test("a failed embedder probe leaves both sidecars untouched", async () => {
    const dataDir = tmpDataDir("idx-probe");
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    await seedTable(dataDir, "v", 4);
    writePipelineVersion(dataDir, 1);
    writeEmbeddingModel(dataDir, { provider: "openai", model: "other" });
    const failing: Embedder = {
      dim: 0,
      embed: async () => {
        throw new Error("probe failed");
      },
    };
    await expect(
      startIndexer(makeConfig({ dataDir }), { logger: silent(), embedder: failing }),
    ).rejects.toThrow("probe failed");
    expect(readPipelineVersion(dataDir)).toBe(1);
    expect(readEmbeddingModel(dataDir)).toEqual({ provider: "openai", model: "other" });
    expect(await rowCount(dataDir, "v")).toBe(1);
  });

  test("the record holds neither the base URL nor the API key", async () => {
    const dataDir = tmpDataDir("idx-secret");
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const cfg = makeConfig({
      dataDir,
      embeddingProvider: "openai",
      embeddingModel: "text-embedding-3-small",
      openaiApiKey: "sk-test-secret-value",
      openaiBaseUrl: "http://embeddings.invalid:8080",
    });
    const idx = await startIndexer(cfg, { logger: silent(), embedder: buildHashEmbedder(4) });
    cleanup.push(() => stopWhenSettled(idx, ["v"]));
    const raw = readFileSync(embeddingModelPath(dataDir), "utf8");
    expect(raw).not.toContain("sk-test-secret-value");
    expect(raw).not.toContain("embeddings.invalid");
    expect(readEmbeddingModel(dataDir)).toEqual({
      provider: "openai",
      model: "text-embedding-3-small",
    });
    expect(existsSync(pipelineVersionPath(dataDir))).toBe(true);
  });
});
