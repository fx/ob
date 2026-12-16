import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder, buildMapEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import {
  DEFAULT_TAG_LIMIT,
  InvalidPathError,
  PipelineVersionMismatchError,
  StoreDimensionMismatchError,
  VaultIndexUnavailableError,
  compareCodePoints,
  startIndexer,
} from "../../src/indexer/index.ts";
import {
  PIPELINE_VERSION,
  openVaultStore,
  readPipelineVersion,
  writePipelineVersion,
} from "../../src/indexer/store.ts";
import { startWatcher } from "../../src/indexer/watcher.ts";
import { type Logger, createLogger } from "../../src/log.ts";
import { writeFile as writeVaultFile } from "../../src/vault/files.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { stopWhenSettled } from "../helpers/indexer.ts";
import { tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";
import { simulatedLatency, waitFor } from "../helpers/wait.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function tmpDataDir(label: string): string {
  return tempDir(`indexer-${label}`);
}

function makeConfig(over: Partial<Config> = {}): Config {
  return {
    obsidianAuthToken: undefined,
    vaults: [{ name: "v", slug: "v" }],
    dataDir: "/tmp/will-be-overridden",
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "x",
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

async function tagFixture(label: string, files: Record<string, string>) {
  const dataDir = tmpDataDir(label);
  const root = join(dataDir, "vaults", "v");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  mkdirSync(root, { recursive: true });
  const indexer = await startIndexer(makeConfig({ dataDir }), {
    logger: silent(),
    embedder: buildHashEmbedder(4),
  });
  cleanup.push(() => stopWhenSettled(indexer, ["v"]));
  await waitFor(() => indexer.status("v")?.state === "ready");
  return { indexer, root };
}

const SPEC_TAG_VAULT: Record<string, string> = {
  "a.md": "# One\n\nfirst #todo\n\n# Two\n\nsecond #todo\n",
  "work/b.md": "# B\n\n#todo and #project/alpha\n",
  "c.md": "# C\n\n#project here\n",
};

describe("Indexer.tags", () => {
  test("scenario: tags counted by distinct document", async () => {
    const { indexer } = await tagFixture("tags-count", SPEC_TAG_VAULT);
    expect(await indexer.tags("v")).toEqual({
      items: [
        { tag: "todo", count: 2 },
        { tag: "project", count: 1 },
        { tag: "project/alpha", count: 1 },
      ],
      total: 3,
    });
  }, 20_000);

  test("scenario: tags under a path prefix", async () => {
    const { indexer } = await tagFixture("tags-prefix", SPEC_TAG_VAULT);
    expect(await indexer.tags("v", { pathPrefix: "work/" })).toEqual({
      items: [
        { tag: "project/alpha", count: 1 },
        { tag: "todo", count: 1 },
      ],
      total: 2,
    });
  }, 20_000);

  test("limit caps items while total counts every distinct tag", async () => {
    const { indexer } = await tagFixture("tags-limit", SPEC_TAG_VAULT);
    const listing = await indexer.tags("v", { limit: 1 });
    expect(listing).toEqual({ items: [{ tag: "todo", count: 2 }], total: 3 });
  }, 20_000);

  test("the default limit is 100", async () => {
    const body = Array.from({ length: 120 }, (_, i) => `#t${String(i).padStart(3, "0")}`).join(" ");
    const { indexer } = await tagFixture("tags-default", { "many.md": `# M\n\n${body}\n` });
    const listing = await indexer.tags("v");
    expect(DEFAULT_TAG_LIMIT).toBe(100);
    expect(listing.items.length).toBe(100);
    expect(listing.total).toBe(120);
    expect(listing.items[0]).toEqual({ tag: "t000", count: 1 });
    expect(listing.items[99]).toEqual({ tag: "t099", count: 1 });
  }, 20_000);

  test("tags inside code, frontmatter tags, and headings are not reported", async () => {
    const { indexer } = await tagFixture("tags-code", {
      "n.md":
        "---\ntags: [front]\n---\n# Heading\n\nreal #kept and `#inline`\n\n```\n#fenced\n```\n",
    });
    expect(await indexer.tags("v")).toEqual({ items: [{ tag: "kept", count: 1 }], total: 1 });
  }, 20_000);

  test("reflects the index after a drop", async () => {
    const { indexer } = await tagFixture("tags-drop", SPEC_TAG_VAULT);
    await indexer.drop("v", vaultPath("c.md"));
    expect((await indexer.tags("v")).items.map((i) => i.tag)).toEqual(["todo", "project/alpha"]);
  }, 20_000);

  test("an unknown slug yields an empty listing", async () => {
    const { indexer } = await tagFixture("tags-unknown", {});
    expect(await indexer.tags("missing")).toEqual({ items: [], total: 0 });
  }, 20_000);
});

describe("Indexer.search embeds only for a vector arm", () => {
  async function breakableFixture(label: string) {
    const dataDir = tmpDataDir(label);
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "coffee.md"), "# Coffee\n\npour over brewing #drinks [[tea]]");
    writeFileSync(join(root, "tea.md"), "# Tea\n\nsteeping times");
    const inner = buildHashEmbedder(4);
    const state = { broken: false, calls: 0 };
    const embedder: Embedder = {
      dim: 4,
      embed: async (texts) => {
        state.calls++;
        if (state.broken) throw new Error("embedder down");
        return inner.embed(texts);
      },
    };
    const indexer = await startIndexer(makeConfig({ dataDir }), { logger: silent(), embedder });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    state.broken = true;
    state.calls = 0;
    return { indexer, state };
  }

  test("fts answers while the embedder throws, and never calls it", async () => {
    const { indexer, state } = await breakableFixture("fts-down");
    const hits = await indexer.search("v", "brewing", { mode: "fts", limit: 5 });
    expect(hits.map((h) => h.path)).toEqual(["coffee.md"]);
    expect(hits[0]?.headingPath).toEqual(["Coffee"]);
    expect(hits[0]?.tags).toEqual(["drinks"]);
    expect(hits[0]?.links).toEqual(["tea"]);
    expect(await indexer.search("v", "->", { mode: "fts" })).toEqual([]);
    expect(state.calls).toBe(0);
  }, 20_000);

  test("hybrid and vector still need the embedder", async () => {
    const { indexer, state } = await breakableFixture("vec-down");
    await expect(indexer.search("v", "brewing", { mode: "vector" })).rejects.toThrow(
      "embedder down",
    );
    await expect(indexer.search("v", "brewing")).rejects.toThrow("embedder down");
    expect(state.calls).toBe(2);
  }, 20_000);
});

describe("compareCodePoints", () => {
  test("orders by code point, not UTF-16 code unit", () => {
    expect(compareCodePoints("\uFF01", "\u{1F600}")).toBeLessThan(0);
    expect(compareCodePoints("\u{1F600}", "\uFF01")).toBeGreaterThan(0);
    expect(["\u{1F600}", "\uFF01", "b", "a"].sort(compareCodePoints)).toEqual([
      "a",
      "b",
      "\uFF01",
      "\u{1F600}",
    ]);
  });

  test("equal strings compare equal; a proper prefix sorts first", () => {
    expect(compareCodePoints("\u{1F600}x", "\u{1F600}x")).toBe(0);
    expect(compareCodePoints("ab", "abc")).toBeLessThan(0);
    expect(compareCodePoints("abc", "ab")).toBeGreaterThan(0);
    expect(compareCodePoints("Z", "a")).toBeLessThan(0);
  });
});

describe("startIndexer round-trip", () => {
  test("scenario: vault contains coffee + tea, search('coffee') ranks coffee first", async () => {
    const dataDir = tmpDataDir("rt");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "# Coffee\n\ncoffee notes about beans");
    writeFileSync(join(root, "b.md"), "# Tea\n\ntea notes about leaves");

    const map = new Map<string, number[]>([
      ["a.md\nCoffee\n\ncoffee notes about beans", [1, 0, 0, 0]],
      ["b.md\nTea\n\ntea notes about leaves", [0, 1, 0, 0]],
      ["coffee", [1, 0, 0, 0]],
      ["tea", [0, 1, 0, 0]],
    ]);
    const inner = buildMapEmbedder(map, 4);
    const embedder: Embedder = {
      dim: 0,
      embed: async (texts) => {
        return inner.embed(texts);
      },
    };
    Object.defineProperty(embedder, "dim", {
      get: () => inner.dim,
    });

    const upkept = Promise.withResolvers<void>();
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder,
      openStore: async (c, v, d) => {
        const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
        return {
          ...store,
          upkeep: async () => {
            try {
              await store.upkeep?.();
            } finally {
              upkept.resolve();
            }
          },
        };
      },
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    await upkept.promise;
    const hits = await indexer.search("v", "coffee", { limit: 5 });
    expect(hits.length).toBe(2);
    expect(hits[0]?.path).toBe("a.md");
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
  }, 20_000);

  test("status / list / unknown-slug", async () => {
    const dataDir = tmpDataDir("status");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    expect(indexer.status("v")).not.toBeNull();
    expect(indexer.status("missing")).toBeNull();
    expect(indexer.list().length).toBe(1);
    await waitFor(() => indexer.status("v")?.state === "ready");
  }, 20_000);

  test("search on unknown slug returns []", async () => {
    const dataDir = tmpDataDir("unk");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    expect(await indexer.search("missing", "x")).toEqual([]);
  }, 20_000);

  test("search returns [] when embedder produces no vector", async () => {
    const dataDir = tmpDataDir("noemb");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const oneShot: Embedder = {
      dim: 4,
      embed: async (texts) => {
        if (texts[0] === "ob:embedder-dim-warmup") return [new Float32Array(4)];
        return [];
      },
    };
    const indexer = await startIndexer(cfg, { logger: silent(), embedder: oneShot });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(await indexer.search("v", "anything")).toEqual([]);
  }, 20_000);

  test("reindex / drop on unknown slug are silent no-ops", async () => {
    const dataDir = tmpDataDir("rd");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(await indexer.reindex("missing", vaultPath("x.md"))).toEqual({ indexed: false });
    await expect(indexer.drop("missing", vaultPath("x.md"))).resolves.toBeUndefined();
  }, 20_000);

  test("reindex: writing a file via REST hooks lands in search results", async () => {
    const dataDir = tmpDataDir("re");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildMapEmbedder(
        new Map<string, number[]>([
          ["n.md\nHello\n\nworld text", [1, 0, 0, 0]],
          ["world", [1, 0, 0, 0]],
        ]),
        4,
      ),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    writeFileSync(join(root, "n.md"), "# Hello\n\nworld text");
    await indexer.reindex("v", vaultPath("n.md"));
    const hits = await indexer.search("v", "world", { limit: 1 });
    expect(hits[0]?.path).toBe("n.md");
    expect(hits[0]?.score).toBeGreaterThan(0.5);
  }, 20_000);

  test("drop: REST delete drops chunks from the store", async () => {
    const dataDir = tmpDataDir("dr");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    const map = new Map<string, number[]>([
      ["x.md\nX\n\ndoomed text", [1, 0, 0, 0]],
      ["doomed", [1, 0, 0, 0]],
    ]);
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildMapEmbedder(map, 4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    writeFileSync(join(root, "x.md"), "# X\n\ndoomed text");
    await indexer.reindex("v", vaultPath("x.md"));
    expect((await indexer.search("v", "doomed", { limit: 1 })).length).toBe(1);
    await indexer.drop("v", vaultPath("x.md"));
    expect((await indexer.search("v", "doomed", { limit: 1 })).length).toBe(0);
  }, 20_000);

  test("indexedPaths lists indexed paths under a prefix; isIndexable judges the real vault root", async () => {
    const dataDir = tmpDataDir("ip");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(join(root, "folder"), { recursive: true });
    mkdirSync(join(root, "folder-x"), { recursive: true });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "folder", "a.md"), "# A\n\na");
    writeFileSync(join(root, "folder-x", "b.md"), "# B\n\nb");
    writeFileSync(join(root, "node_modules", "c.md"), "# C\n\nc");
    const indexer = await startIndexer(cfg, { logger: silent(), embedder: buildHashEmbedder(4) });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(await indexer.indexedPaths("v", "folder/")).toEqual(["folder/a.md"]);
    expect(await indexer.indexedPaths("missing", "")).toEqual([]);
    expect(await indexer.isIndexable("v", vaultPath("folder/a.md"))).toBe(true);
    expect(await indexer.isIndexable("v", vaultPath("node_modules/c.md"))).toBe(false);
    expect(await indexer.isIndexable("v", vaultPath("folder/none.md"))).toBe(false);
    expect(await indexer.isIndexable("missing", vaultPath("folder/a.md"))).toBe(false);
  }, 20_000);

  test("stop is idempotent", async () => {
    const dataDir = tmpDataDir("stop");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    const a = indexer.stop();
    const b = indexer.stop();
    expect(a).toBe(b);
    await a;
  }, 20_000);

  test("scenario: dimension mismatch on open names both dims", async () => {
    const dataDir = tmpDataDir("mm");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const idx384 = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(384),
    });
    await stopWhenSettled(idx384, ["v"]);
    let err: unknown;
    try {
      await startIndexer(cfg, {
        logger: silent(),
        embedder: buildHashEmbedder(1536),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect((err as Error).message).toContain("384");
    expect((err as Error).message).toContain("1536");
  }, 30_000);

  test("a store that fails to open fails only its vault and refuses its index calls", async () => {
    const dataDir = tmpDataDir("openerr");
    const cfg = makeConfig({
      dataDir,
      vaults: [
        { name: "good", slug: "good" },
        { name: "bad", slug: "bad" },
      ],
    });
    mkdirSync(join(dataDir, "vaults", "good"), { recursive: true });
    writeFileSync(join(dataDir, "vaults", "good", "a.md"), "# A\n\ncoffee");
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      openStore: async (c, v, d) => {
        if (v.slug === "bad") throw new Error("disk on fire");
        return openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
      },
    });
    cleanup.push(async () => indexer.stop());
    expect(indexer.status("bad")).toEqual({
      slug: "bad",
      state: "failed",
      documents: 0,
      chunks: 0,
      lastIndexedAt: null,
      pending: 0,
      errors: 0,
      unindexed: 0,
      watcherError: null,
    });
    await waitFor(() => indexer.status("good")?.state === "ready");
    expect((await indexer.search("good", "coffee")).map((h) => h.path)).toEqual(["a.md"]);
    await expect(indexer.search("bad", "coffee")).rejects.toBeInstanceOf(
      VaultIndexUnavailableError,
    );
    await expect(indexer.reindex("bad", vaultPath("a.md"))).rejects.toThrow(
      "index of vault bad is unavailable: disk on fire",
    );
    await expect(indexer.drop("bad", vaultPath("a.md"))).rejects.toThrow("disk on fire");
    await expect(indexer.dropHidden("bad", vaultPath(".x/a.md"))).rejects.toThrow("disk on fire");
    await expect(indexer.tags("bad")).rejects.toThrow("disk on fire");
    await expect(indexer.indexedPaths("bad", "")).rejects.toThrow("disk on fire");
    expect(await indexer.isIndexable("bad", vaultPath("a.md"))).toBe(false);
    expect(indexer.status("bad")?.errors).toBe(3);
  }, 20_000);

  test("warmup is invoked when embedder.dim starts at 0", async () => {
    const dataDir = tmpDataDir("warmup-fired");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    let warmupCalls = 0;
    const e: Embedder = {
      get dim(): number {
        return warmupCalls === 0 ? 0 : 4;
      },
      embed: async (texts) => {
        warmupCalls++;
        return texts.map(() => new Float32Array(4));
      },
    };
    const indexer = await startIndexer(cfg, { logger: silent(), embedder: e });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    expect(warmupCalls).toBeGreaterThanOrEqual(1);
  });

  test("warmup is skipped when embedder.dim is already known", async () => {
    const dataDir = tmpDataDir("warm");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    let calls = 0;
    const e: Embedder = {
      dim: 4,
      embed: async (texts) => {
        calls++;
        return texts.map(() => new Float32Array(4));
      },
    };
    const indexer = await startIndexer(cfg, { logger: silent(), embedder: e });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    expect(calls).toBe(0);
  });

  test("scan failure transitions vault to failed", async () => {
    const dataDir = tmpDataDir("scanfail");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      scanVault: async () => {
        throw new Error("scan boom");
      },
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "failed");
    expect(indexer.status("v")?.state).toBe("failed");
  });

  test("scan failure with non-Error stringifies", async () => {
    const dataDir = tmpDataDir("scanfail2");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      scanVault: async () => {
        throw "string scan error";
      },
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "failed");
    expect(indexer.status("v")?.state).toBe("failed");
  });

  test("watcher upsert through the pipeline accounts pending and writes the file", async () => {
    const dataDir = tmpDataDir("watcher");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    let observedPending = false;
    const sampler = waitFor(() => {
      observedPending = (indexer.status("v")?.pending ?? 0) > 0;
      return observedPending;
    }, 2_000);
    writeFileSync(join(root, "live.md"), "# Live\n\nbody");
    await sampler;
    await waitFor(async () => {
      const hits = await indexer.search("v", "anything");
      return hits.some((h) => h.path === "live.md");
    }, 5000);
    expect(observedPending).toBe(true);
  }, 20_000);

  test("scenario: watcher event after an API write embeds nothing", async () => {
    const dataDir = tmpDataDir("api-then-watcher");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(join(root, "notes"), { recursive: true });
    const inner = buildHashEmbedder(4);
    const chunkTexts: string[] = [];
    const embedder: Embedder = {
      dim: inner.dim,
      async embed(texts) {
        chunkTexts.push(...texts.filter((t) => t.startsWith("notes/a.md\n")));
        return inner.embed(texts);
      },
    };
    let watcherEvents = 0;
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder,
      startWatcher: (r, onEvent, opts) =>
        startWatcher(
          r,
          (ev) => {
            onEvent(ev);
            if (ev.relPath === "notes/a.md") watcherEvents++;
          },
          opts,
        ),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    const content = Array.from({ length: 6 }, (_, i) => `## S${i}\n\nparagraph ${i}`).join("\n\n");
    const res = await writeVaultFile(
      { vault: (slug) => (slug === "v" ? { slug, name: "v", root } : null), indexer },
      "v",
      "notes/a.md",
      { kind: "markdown", content },
    );
    expect(res.indexed).toBe(true);
    const embeddedByWrite = chunkTexts.length;
    expect(embeddedByWrite).toBeGreaterThan(0);
    const afterWrite = indexer.status("v");
    await waitFor(() => watcherEvents > 0, 5000);
    await waitFor(() => indexer.status("v")?.pending === 0, 5000);
    expect(chunkTexts.length).toBe(embeddedByWrite);
    expect(indexer.status("v")?.lastIndexedAt).toBe(afterWrite?.lastIndexedAt ?? -1);
    expect(indexer.status("v")?.chunks).toBe(afterWrite?.chunks ?? -1);
  }, 20_000);

  test("watcher remove path runs through pipeline.remove", async () => {
    const dataDir = tmpDataDir("watcherrm");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "old.md"), "# X\n\ny");
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(await indexer.indexedPaths("v", "")).toEqual(["old.md"]);
    await indexer.drop("v", vaultPath("old.md"));
    expect(await indexer.indexedPaths("v", "")).toEqual([]);
  }, 20_000);

  test("default openStore opens the configured vault path", async () => {
    const dataDir = tmpDataDir("defstore");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    const store = await openVaultStore({ dataDir, slug: "v", dim: 4 });
    expect(typeof store.dim).toBe("number");
    store.close();
  }, 20_000);

  describe("reindex/drop path validation (LDKg)", () => {
    async function buildIndexer(): Promise<{
      indexer: import("../../src/indexer/index.ts").Indexer;
      teardown: () => Promise<void>;
    }> {
      const dataDir = tmpDataDir("path-val");
      const cfg = makeConfig({ dataDir });
      mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
      const indexer = await startIndexer(cfg, {
        logger: silent(),
        embedder: buildHashEmbedder(4),
      });
      return { indexer, teardown: () => stopWhenSettled(indexer, ["v"]) };
    }

    test("reindex with `..` segment throws InvalidPathError", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        let err: unknown;
        try {
          await indexer.reindex("v", vaultPath("../etc/passwd"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(InvalidPathError);
        expect((err as InvalidPathError).code).toBe("invalid_path");
      } finally {
        await teardown();
      }
    });

    test("reindex with leading slash throws", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        let err: unknown;
        try {
          await indexer.reindex("v", vaultPath("/etc/passwd"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(InvalidPathError);
      } finally {
        await teardown();
      }
    });

    test("reindex with NUL byte throws", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        let err: unknown;
        try {
          await indexer.reindex("v", vaultPath("a\0b.md"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(InvalidPathError);
      } finally {
        await teardown();
      }
    });

    test("reindex of `.obsidian/x.md` throws (hidden segment)", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        let err: unknown;
        try {
          await indexer.reindex("v", vaultPath(".obsidian/workspace.json"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(InvalidPathError);
      } finally {
        await teardown();
      }
    });

    test("drop validates path the same way", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        let err: unknown;
        try {
          await indexer.drop("v", vaultPath("../escape.md"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(InvalidPathError);
      } finally {
        await teardown();
      }
    });

    test("reindex of unknown slug is a silent no-op (no validation needed)", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        expect(await indexer.reindex("missing", vaultPath("../escape"))).toEqual({
          indexed: false,
        });
        await expect(indexer.drop("missing", vaultPath("../escape"))).resolves.toBeUndefined();
      } finally {
        await teardown();
      }
    });

    test("legitimate path passes validation", async () => {
      const { indexer, teardown } = await buildIndexer();
      try {
        await waitForRoot(indexer);
        expect(await indexer.reindex("v", vaultPath("notes/legit.md"))).toEqual({ indexed: false });
        await expect(indexer.drop("v", vaultPath("notes/legit.md"))).resolves.toBeUndefined();
      } finally {
        await teardown();
      }
    });
  });

  test("partial init failure tolerates a rejecting watcher.stop", async () => {
    const dataDir = tmpDataDir("partial-throw");
    const cfg = makeConfig({
      dataDir,
      vaults: [
        { name: "first", slug: "first" },
        { name: "second", slug: "second" },
      ],
    });
    mkdirSync(join(dataDir, "vaults", "first"), { recursive: true });
    mkdirSync(join(dataDir, "vaults", "second"), { recursive: true });

    let firstStoreClosed = false;
    let err: unknown;
    try {
      await startIndexer(cfg, {
        logger: silent(),
        embedder: buildHashEmbedder(4),
        openStore: async (_cfg, vault) => {
          if (vault.slug === "second") throw new StoreDimensionMismatchError(8, 4);
          return {
            dim: 4,
            upsert: async () => undefined,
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
            close: () => {
              firstStoreClosed = true;
            },
          };
        },
        startWatcher: () => ({
          ready: () => Promise.resolve(),
          lastError: () => null,
          stop: () => Promise.reject(new Error("watcher stop failed")),
        }),
        scanVault: async () => ({ scanned: 0, skipped: 0, errors: 0 }),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect(firstStoreClosed).toBe(true);
  });

  test("partial init failure tolerates a throwing store.close", async () => {
    const dataDir = tmpDataDir("partial-close-throw");
    const cfg = makeConfig({
      dataDir,
      vaults: [
        { name: "first", slug: "first" },
        { name: "second", slug: "second" },
      ],
    });
    mkdirSync(join(dataDir, "vaults", "first"), { recursive: true });
    mkdirSync(join(dataDir, "vaults", "second"), { recursive: true });

    let closeCalls = 0;
    let err: unknown;
    try {
      await startIndexer(cfg, {
        logger: silent(),
        embedder: buildHashEmbedder(4),
        openStore: async (_cfg, vault) => {
          if (vault.slug === "second") throw new StoreDimensionMismatchError(8, 4);
          return {
            dim: 4,
            upsert: async () => undefined,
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
            close: () => {
              closeCalls++;
              throw new Error("store close failed");
            },
          };
        },
        startWatcher: () => ({
          ready: () => Promise.resolve(),
          lastError: () => null,
          stop: async () => undefined,
        }),
        scanVault: async () => ({ scanned: 0, skipped: 0, errors: 0 }),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect(closeCalls).toBe(1);
  });

  test("partial init failure tears down already-started vaults (LDKv)", async () => {
    const dataDir = tmpDataDir("partial");
    const cfg = makeConfig({
      dataDir,
      vaults: [
        { name: "first", slug: "first" },
        { name: "second", slug: "second" },
      ],
    });
    mkdirSync(join(dataDir, "vaults", "first"), { recursive: true });
    mkdirSync(join(dataDir, "vaults", "second"), { recursive: true });

    let openCount = 0;
    let firstStoreClosed = false;
    let firstWatcherStopped = false;
    let firstStop: (() => Promise<void>) | undefined;
    let firstClose: (() => void) | undefined;

    const fakeStore = (which: string): import("../../src/indexer/store.ts").VaultStore => {
      const store: import("../../src/indexer/store.ts").VaultStore = {
        dim: 4,
        upsert: async () => undefined,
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
        close: () => {
          if (which === "first") firstStoreClosed = true;
        },
      };
      if (which === "first") firstClose = store.close.bind(store);
      return store;
    };

    let err: unknown;
    try {
      await startIndexer(cfg, {
        logger: silent(),
        embedder: buildHashEmbedder(4),
        openStore: async (_cfg, vault) => {
          openCount++;
          if (vault.slug === "second") throw new StoreDimensionMismatchError(8, 4);
          return fakeStore(vault.slug);
        },
        startWatcher: () => ({
          ready: () => simulatedLatency(5),
          lastError: () => null,
          stop: async () => {
            firstWatcherStopped = true;
          },
        }),
        scanVault: async () => ({ scanned: 0, skipped: 0, errors: 0 }),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreDimensionMismatchError);
    expect(openCount).toBe(2);
    expect(firstWatcherStopped).toBe(true);
    expect(firstStoreClosed).toBe(true);
    void firstStop;
    void firstClose;
  });

  test("scenario: rolling forward triggers automatic rebuild (change 0007)", async () => {
    const dataDir = tmpDataDir("pv-roll-fwd");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    const seedStore = await openVaultStore({ dataDir, slug: "v", dim: 4 });
    await seedStore.upsert("a.md", [
      {
        path: "a.md",
        chunkIndex: 0,
        headingPath: ["X"],
        text: "stale",
        embedText: "a.md\nX\n\nstale",
        frontmatter: {},
        links: [],
        tags: [],
        mtimeMs: 1,
        sha256: "h",
        vector: Float32Array.from([1, 0, 0, 0]),
      },
    ]);
    expect(await seedStore.chunkCount()).toBe(1);
    seedStore.close();
    writePipelineVersion(dataDir, 1);

    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    expect(readPipelineVersion(dataDir)).toBe(PIPELINE_VERSION);
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(indexer.status("v")?.chunks).toBe(0);
  }, 20_000);

  test("scenario: rolling back errors out cleanly (change 0007)", async () => {
    const dataDir = tmpDataDir("pv-roll-back");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    writePipelineVersion(dataDir, PIPELINE_VERSION + 1);
    let err: unknown;
    try {
      await startIndexer(cfg, {
        logger: silent(),
        embedder: buildHashEmbedder(4),
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PipelineVersionMismatchError);
    expect((err as Error).message).toContain(`data_dir=${PIPELINE_VERSION + 1}`);
    expect((err as Error).message).toContain(`binary=${PIPELINE_VERSION}`);
  });

  test("end-to-end: flat-list file + prose file get correct chunk counts and embed_text rows include path prefix", async () => {
    const dataDir = tmpDataDir("e2e-0007");
    const cfg = makeConfig({ dataDir });
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "tasks.md"),
      "## Work\n\n- ship feature A\n- ship feature B\n- ship feature C\n- ship feature D\n- ship feature E",
    );
    writeFileSync(
      join(root, "prose.md"),
      "# Background\n\nA single paragraph of prose text describing context.",
    );

    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => stopWhenSettled(indexer, ["v"]));
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(indexer.status("v")?.chunks).toBe(6);

    const lance = await import("@lancedb/lancedb");
    const db = await lance.connect(`${dataDir}/lancedb`);
    const table = await db.openTable("v");
    const rows = (await table.query().toArray()) as Record<string, unknown>[];
    expect(rows.length).toBe(6);
    for (const r of rows) {
      const e = r.embed_text;
      expect(typeof e).toBe("string");
      const path = r.path as string;
      expect((e as string).startsWith(`${path}\n`)).toBe(true);
    }
    const tasksRows = rows.filter((r) => r.path === "tasks.md");
    const proseRows = rows.filter((r) => r.path === "prose.md");
    expect(tasksRows.length).toBe(5);
    expect(proseRows.length).toBe(1);
  }, 30_000);

  test("stop bounds at stopTimeoutMs even when scan hangs (LDKr)", async () => {
    const dataDir = tmpDataDir("hung");
    const cfg = makeConfig({ dataDir });
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    const indexer = await startIndexer(cfg, {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      stopTimeoutMs: 50,
      scanVault: () =>
        new Promise(() => undefined) as Promise<{
          scanned: number;
          skipped: number;
          errors: number;
        }>,
    });
    await waitFor(() => indexer.status("v")?.state === "scanning");
    const start = Date.now();
    await indexer.stop();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(2_000);
  });
});

async function waitForRoot(indexer: import("../../src/indexer/index.ts").Indexer): Promise<void> {
  await waitFor(() => indexer.list().every((s) => s.state === "ready" || s.state === "failed"));
}
