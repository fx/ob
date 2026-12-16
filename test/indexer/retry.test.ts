import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import { EmbedderError } from "../../src/errors.ts";
import type { Chunk } from "../../src/indexer/chunker.ts";
import { createInFlight, startIndexer } from "../../src/indexer/index.ts";
import { EmbedBatcher, SINGLE_FAILURE_LIMIT, buildPipeline } from "../../src/indexer/pipeline.ts";
import { type VaultStore, openVaultStore } from "../../src/indexer/store.ts";
import type { WatcherEvent, WatcherHandle } from "../../src/indexer/watcher.ts";
import { type Logger, createLogger } from "../../src/log.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `ob-retry-${label}-`));
}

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

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 20));
  }
}

interface Switchable extends Embedder {
  up: boolean;
  calls: string[][];
}

function switchable(rejects: (text: string) => boolean = () => false): Switchable {
  const base = buildHashEmbedder(4);
  const e: Switchable = {
    dim: 4,
    up: true,
    calls: [],
    async embed(texts) {
      e.calls.push(texts);
      if (!e.up) throw new EmbedderError("embedder down");
      if (texts.some(rejects)) throw new EmbedderError("rejected");
      return base.embed(texts);
    },
  };
  return e;
}

function silentWatcher(): WatcherHandle {
  return { ready: async () => undefined, lastError: () => null, stop: async () => undefined };
}

function chunk(embedText: string): Chunk {
  return {
    index: 0,
    headingPath: [],
    text: embedText,
    embedText,
    frontmatter: {},
    links: [],
    tags: [],
  };
}

describe("one note that fails does not fail its batch", () => {
  test("a failed batch is tried note by note", async () => {
    const emb = switchable((t) => t.includes("poison"));
    const batcher = new EmbedBatcher(emb, 10, 32);
    const results = await Promise.allSettled(
      ["one", "two", "poison", "four"].map((t) => batcher.submit([chunk(t)])),
    );
    expect(results.map((r) => r.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    expect(emb.calls).toEqual([
      ["one", "two", "poison", "four"],
      ["one"],
      ["two"],
      ["poison"],
      ["four"],
    ]);
  });

  test("an embedder that is down is tried alone for two notes, then the rest fail at once", async () => {
    const emb = switchable();
    emb.up = false;
    const batcher = new EmbedBatcher(emb, 10, 32);
    const texts = ["n1", "n2", "n3", "n4", "n5", "n6"];
    const results = await Promise.allSettled(texts.map((t) => batcher.submit([chunk(t)])));
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(emb.calls).toEqual([texts, ["n1"], ["n2"]]);
    expect(SINGLE_FAILURE_LIMIT).toBe(2);
  });

  test("a note that succeeds alone resets the count of failures in a row", async () => {
    const emb = switchable((t) => t.startsWith("bad"));
    const batcher = new EmbedBatcher(emb, 10, 32);
    const texts = ["bad1", "ok1", "bad2", "ok2", "bad3", "bad4", "ok3"];
    const results = await Promise.allSettled(texts.map((t) => batcher.submit([chunk(t)])));
    expect(results.map((r) => r.status)).toEqual([
      "rejected",
      "fulfilled",
      "rejected",
      "fulfilled",
      "rejected",
      "rejected",
      "rejected",
    ]);
    expect(emb.calls.length).toBe(1 + 6);
  });

  interface Run {
    readonly goodsDoneAfter: number;
    readonly firstAlone: Map<string, number>;
    readonly callsPerPass: number[];
  }

  async function runPasses(
    n: number,
    bad: (i: number) => boolean,
    maxPasses: number,
  ): Promise<Run> {
    const names = Array.from({ length: n }, (_, i) => `n${i + 1}`);
    const isBad = (t: string): boolean => bad(Number(t.slice(1)));
    let pass = 0;
    const firstAlone = new Map<string, number>();
    const callsPerPass: number[] = [];
    const emb: Embedder = {
      dim: 4,
      async embed(texts) {
        callsPerPass[pass - 1] = (callsPerPass[pass - 1] ?? 0) + 1;
        if (texts.length === 1) {
          const [only] = texts as [string];
          if (!firstAlone.has(only)) firstAlone.set(only, pass);
        }
        if (texts.some(isBad)) throw new EmbedderError("rejected");
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const batcher = new EmbedBatcher(emb, 5, 1000);
    let pending = names;
    let goodsDoneAfter = 0;
    while (pending.length > 0 && pass < maxPasses) {
      pass++;
      const results = await Promise.allSettled(pending.map((t) => batcher.submit([chunk(t)], t)));
      pending = pending.filter((_, i) => results[i]?.status === "rejected");
      if (goodsDoneAfter === 0 && pending.every(isBad)) goodsDoneAfter = pass;
    }
    return { goodsDoneAfter, firstAlone, callsPerPass };
  }

  test("healthy notes behind four failing ones are indexed within ceil(n/2) passes", async () => {
    const run = await runPasses(8, (i) => i <= 4, 10);
    expect(run.goodsDoneAfter).toBeGreaterThan(0);
    expect(run.goodsDoneAfter).toBeLessThanOrEqual(Math.ceil(8 / 2));
  });

  test("in an outage every note is tried alone within ceil(n/2) passes at three requests a pass", async () => {
    const n = 8;
    const run = await runPasses(n, () => true, Math.ceil(n / 2));
    expect(run.callsPerPass).toEqual(Array.from({ length: Math.ceil(n / 2) }, () => 3));
    expect(run.firstAlone.size).toBe(n);
    expect(Math.max(...run.firstAlone.values())).toBeLessThanOrEqual(Math.ceil(n / 2));
  });

  test("for random failing subsets every note is tried alone within ceil(n/2) passes", async () => {
    let state = 20261216;
    const random = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    for (let trial = 0; trial < 60; trial++) {
      const n = 2 + Math.floor(random() * 11);
      const bad = new Set<number>();
      for (let i = 1; i <= n; i++) if (random() < 0.5) bad.add(i);
      const bound = Math.ceil(n / 2);
      const run = await runPasses(n, (i) => bad.has(i), bound);
      const context = { n, bad: [...bad] };
      if (bad.size < n)
        expect({ ...context, done: run.goodsDoneAfter > 0 }).toEqual({ ...context, done: true });
      if (bad.size > 0 && bad.size < n) {
        expect({ ...context, alone: run.firstAlone.size }).toEqual({ ...context, alone: n });
      }
    }
  });

  test("a note whose own vector count is wrong still fails alone", async () => {
    const base = buildHashEmbedder(4);
    const emb: Embedder = {
      dim: 4,
      embed: async (texts) => (await base.embed(texts)).slice(texts.includes("short") ? 1 : 0),
    };
    const batcher = new EmbedBatcher(emb, 10, 32);
    const results = await Promise.allSettled([
      batcher.submit([chunk("fine")]),
      batcher.submit([chunk("short")]),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  });
});

describe("failed paths are retried", () => {
  async function pipelineFixture(
    label: string,
    emb: Embedder,
    retry = { retryBaseMs: 10, retryMaxMs: 40 },
    wrap: (s: VaultStore) => VaultStore = (s) => s,
  ) {
    const dir = tmpDir(label);
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline(
      { slug: "v", root, store: wrap(store), embedder: emb, logger: silent() },
      { sleep: async () => undefined, batchWindowMs: 1, ...retry },
    );
    cleanup.push(async () => {
      pipe.markStopped();
      store.close();
    });
    return { root, store, pipe };
  }

  test("a reindex that failed is retried until it succeeds, then nothing waits", async () => {
    const emb = switchable();
    const { root, store, pipe } = await pipelineFixture("upsert", emb);
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    emb.up = false;
    await expect(pipe.upsert(join(root, "a.md"), "a.md")).rejects.toThrow("embedder down");
    expect(pipe.unindexed()).toBe(1);
    await new Promise<void>((r) => setTimeout(r, 60));
    expect(pipe.unindexed()).toBe(1);
    expect(emb.calls.length).toBeGreaterThan(1);
    emb.up = true;
    await waitFor(() => pipe.unindexed() === 0);
    expect((await store.fingerprint("a.md"))?.sha256).toBeDefined();
    const settledCalls = emb.calls.length;
    await new Promise<void>((r) => setTimeout(r, 60));
    expect(emb.calls.length).toBe(settledCalls);
  });

  test("the delay doubles from the base and stops at the cap", async () => {
    const emb = switchable();
    const { root, pipe } = await pipelineFixture("backoff", emb, {
      retryBaseMs: 100,
      retryMaxMs: 200,
    });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    emb.up = false;
    const times: number[] = [];
    const record = emb.embed.bind(emb);
    emb.embed = (texts) => {
      times.push(performance.now());
      return record(texts);
    };
    await expect(pipe.upsert(join(root, "a.md"), "a.md")).rejects.toBeDefined();
    await waitFor(() => times.length >= 4, 5_000);
    const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
    expect(gaps[0]).toBeGreaterThanOrEqual(90);
    expect(gaps[1]).toBeGreaterThanOrEqual(180);
    expect(gaps[2]).toBeGreaterThanOrEqual(180);
    expect(gaps[2]).toBeLessThan(380);
  });

  test("a failed drop is retried, and succeeds by dropping the rows of a note that is gone", async () => {
    let drops = 0;
    const { store, pipe } = await pipelineFixture("drop", switchable(), undefined, (s) => ({
      ...s,
      drop: async (path) => {
        drops++;
        if (drops <= 3) throw new Error("store busy");
        return s.drop(path);
      },
    }));
    await store.upsert("gone.md", [
      {
        path: "gone.md",
        chunkIndex: 0,
        headingPath: [],
        text: "t",
        embedText: "gone.md\n\nt",
        frontmatter: {},
        links: [],
        tags: [],
        mtimeMs: 1,
        sha256: "x",
        vector: Float32Array.from([1, 0, 0, 0]),
      },
    ]);
    await expect(pipe.remove("gone.md")).rejects.toThrow("store busy");
    expect(pipe.unindexed()).toBe(1);
    await waitFor(() => pipe.unindexed() === 0);
    expect(await store.hasRows("gone.md")).toBe(false);
  });

  test("notes skipped after two failures in a row are tried alone in a later round", async () => {
    const emb = switchable((t) => t.includes("poison"));
    const dir = tmpDir("skipped");
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const pipe = buildPipeline(
      {
        slug: "v",
        root,
        store,
        embedder: emb,
        logger: silent(),
        readFile: async (p) => {
          if (p.includes("good")) await new Promise<void>((r) => setTimeout(r, 15));
          return Bun.file(p).text();
        },
      },
      { sleep: async () => undefined, batchWindowMs: 50, retryBaseMs: 10, retryMaxMs: 40 },
    );
    cleanup.push(async () => {
      pipe.markStopped();
      store.close();
    });
    const names = ["bad1", "bad2", "good1", "good2"];
    for (const name of names) {
      const body = name.startsWith("bad") ? "poison" : "fine";
      writeFileSync(join(root, `${name}.md`), `# ${name}\n\n${body}`);
    }
    const label = (texts: string[]): string[] => texts.map((t) => t.slice(0, t.indexOf(".")));
    const first = await Promise.allSettled(
      names.map((name) => pipe.upsert(join(root, `${name}.md`), `${name}.md`)),
    );
    expect(first.every((r) => r.status === "rejected")).toBe(true);
    expect(emb.calls.length).toBe(3);
    expect(label(emb.calls[0] ?? []).sort()).toEqual(names);
    expect(
      label(emb.calls[0] ?? [])
        .slice(2)
        .sort(),
    ).toEqual(["good1", "good2"]);
    expect(emb.calls.slice(1, 3).flatMap(label).sort()).toEqual(["bad1", "bad2"]);
    await waitFor(() => pipe.unindexed() === 2, 5_000);
    expect(await store.fingerprint("good1.md")).toBeDefined();
    expect(await store.fingerprint("good2.md")).toBeDefined();
    expect(await store.fingerprint("bad1.md")).toBeUndefined();
    expect(await store.fingerprint("bad2.md")).toBeUndefined();
    expect(label(emb.calls[3] ?? []).sort()).toEqual(names);
    expect(emb.calls.slice(4, 6).flatMap(label).sort()).toEqual(["good1", "good2"]);
  });

  test("a drop that keeps an indexable note leaves its failed reindex waiting", async () => {
    const emb = switchable();
    const { root, pipe } = await pipelineFixture("keep", emb, {
      retryBaseMs: 60_000,
      retryMaxMs: 60_000,
    });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    emb.up = false;
    await expect(pipe.upsert(join(root, "a.md"), "a.md")).rejects.toThrow("embedder down");
    expect(pipe.unindexed()).toBe(1);
    await pipe.remove("a.md", { unlessIndexable: true });
    expect(pipe.unindexed()).toBe(1);
    emb.up = true;
    await pipe.upsert(join(root, "a.md"), "a.md");
    expect(pipe.unindexed()).toBe(0);
  });

  test("a drop that removes a note clears its failed reindex", async () => {
    const emb = switchable();
    const { root, pipe } = await pipelineFixture("keep-gone", emb, {
      retryBaseMs: 60_000,
      retryMaxMs: 60_000,
    });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    emb.up = false;
    await expect(pipe.upsert(join(root, "a.md"), "a.md")).rejects.toThrow("embedder down");
    rmSync(join(root, "a.md"));
    await pipe.remove("a.md", { unlessIndexable: true });
    expect(pipe.unindexed()).toBe(0);
  });

  test("a failed drop without a root is retried by its relative path", async () => {
    const dir = tmpDir("noroot");
    const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    let drops = 0;
    const pipe = buildPipeline(
      {
        slug: "v",
        store: {
          ...store,
          hasRows: async () => true,
          drop: async () => {
            drops++;
            if (drops <= 3) throw new Error("store busy");
          },
        },
        embedder: switchable(),
        logger: silent(),
      },
      { sleep: async () => undefined, retryBaseMs: 10 },
    );
    cleanup.push(async () => {
      pipe.markStopped();
      store.close();
    });
    await expect(pipe.remove("gone.md")).rejects.toThrow("store busy");
    await waitFor(() => pipe.unindexed() === 0);
  });

  test("stopping cancels the pending retry", async () => {
    const emb = switchable();
    const { root, pipe } = await pipelineFixture("stop", emb, { retryBaseMs: 30, retryMaxMs: 30 });
    writeFileSync(join(root, "a.md"), "# A\n\nbody");
    emb.up = false;
    await expect(pipe.upsert(join(root, "a.md"), "a.md")).rejects.toBeDefined();
    const calls = emb.calls.length;
    pipe.markStopped();
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(emb.calls.length).toBe(calls);
  });
});

describe("the indexer reports and retries what failed", () => {
  async function indexerFixture(label: string, emb: Embedder, files: Record<string, string>) {
    const dataDir = tmpDir(label);
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    for (const [rel, content] of Object.entries(files)) writeFileSync(join(root, rel), content);
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: emb,
      retryBaseMs: 20,
      retryMaxMs: 100,
    });
    cleanup.push(() => indexer.stop());
    return { root, indexer };
  }

  test("scenario: embedder down during the first scan", async () => {
    const emb = switchable();
    emb.up = false;
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) files[`n${i}.md`] = `# Note ${i}\n\nbody ${i}\n`;
    const { indexer } = await indexerFixture("down", emb, files);
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(indexer.status("v")?.unindexed).toBe(20);
    expect(indexer.status("v")?.documents).toBe(0);
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(indexer.status("v")?.unindexed).toBe(20);
    emb.up = true;
    await waitFor(() => indexer.status("v")?.unindexed === 0);
    expect(indexer.status("v")?.documents).toBe(20);
    expect(indexer.status("v")?.state).toBe("ready");
  }, 30_000);

  test("scenario: one note the embedder rejects", async () => {
    const emb = switchable((t) => t.includes("poison"));
    const { indexer } = await indexerFixture("poison", emb, {
      "a.md": "# A\n\nfine a\n",
      "b.md": "# B\n\nfine b\n",
      "c.md": "# C\n\nfine c\n",
      "d.md": "# D\n\npoison\n",
    });
    await waitFor(() => indexer.status("v")?.state === "ready");
    await waitFor(() => indexer.status("v")?.documents === 3);
    expect(indexer.status("v")?.unindexed).toBe(1);
    expect(indexer.status("v")?.state).toBe("ready");
  }, 30_000);

  test("an API write that failed is retried without another change", async () => {
    const emb = switchable();
    const { root, indexer } = await indexerFixture("api", emb, {});
    await waitFor(() => indexer.status("v")?.state === "ready");
    writeFileSync(join(root, "a.md"), "# A\n\nwritten\n");
    emb.up = false;
    await expect(indexer.reindex("v", vaultPath("a.md"))).rejects.toThrow("embedder down");
    expect(indexer.status("v")?.unindexed).toBe(1);
    emb.up = true;
    await waitFor(() => indexer.status("v")?.unindexed === 0);
    expect(await indexer.indexedPaths("v", "")).toEqual(["a.md"]);
  }, 30_000);

  test("a note the initial scan could not read is retried without another event", async () => {
    const dataDir = tmpDir("scan-read");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "# A\n\nlocked at start\n");
    writeFileSync(join(root, "b.md"), "# B\n\nreadable\n");
    chmodSync(join(root, "a.md"), 0o000);
    cleanup.push(async () => chmodSync(join(root, "a.md"), 0o644));
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      retryBaseMs: 20,
      retryMaxMs: 100,
      startWatcher: () => silentWatcher(),
    });
    cleanup.push(() => indexer.stop());
    await waitFor(() => indexer.status("v")?.state === "ready");
    expect(indexer.status("v")?.documents).toBe(1);
    expect(indexer.status("v")?.unindexed).toBe(1);
    chmodSync(join(root, "a.md"), 0o644);
    await waitFor(() => indexer.status("v")?.unindexed === 0);
    expect(await indexer.indexedPaths("v", "")).toEqual(["a.md", "b.md"]);
  }, 30_000);

  test("a note the watcher reported but could not be read is retried without another event", async () => {
    const dataDir = tmpDir("watch-read");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    let report: ((ev: WatcherEvent) => void) | undefined;
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      retryBaseMs: 20,
      retryMaxMs: 100,
      startWatcher: (_root, onEvent) => {
        report = onEvent;
        return silentWatcher();
      },
    });
    cleanup.push(() => indexer.stop());
    await waitFor(() => indexer.status("v")?.state === "ready");
    writeFileSync(join(root, "a.md"), "# A\n\nwritten locked\n");
    chmodSync(join(root, "a.md"), 0o000);
    cleanup.push(async () => chmodSync(join(root, "a.md"), 0o644));
    report?.({ kind: "upsert", absPath: join(root, "a.md"), relPath: "a.md" });
    await waitFor(() => indexer.status("v")?.unindexed === 1);
    chmodSync(join(root, "a.md"), 0o644);
    await waitFor(() => indexer.status("v")?.unindexed === 0);
    expect(await indexer.indexedPaths("v", "")).toEqual(["a.md"]);
  }, 30_000);

  test("a failed watcher is visible in the status", async () => {
    const dataDir = tmpDir("watcher-error");
    mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
    let lastError: Error | null = null;
    const watcher: WatcherHandle = {
      ready: async () => undefined,
      lastError: () => lastError,
      stop: async () => undefined,
    };
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      startWatcher: () => watcher,
    });
    cleanup.push(() => indexer.stop());
    expect(indexer.status("v")?.watcherError).toBeNull();
    lastError = new Error("ENOSPC: System limit for number of file watchers reached");
    expect(indexer.status("v")?.watcherError).toBe(
      "ENOSPC: System limit for number of file watchers reached",
    );
  });
});

describe("nothing is kept for settled work", () => {
  test("the in-flight set forgets every settled promise", async () => {
    const inFlight = createInFlight();
    const tracked: Promise<unknown>[] = [];
    for (let i = 0; i < 300; i++) {
      const work = i % 3 === 0 ? Promise.reject(new Error(`e${i}`)) : Promise.resolve(i);
      tracked.push(inFlight.track(work).catch(() => undefined));
    }
    expect(inFlight.size()).toBe(300);
    await Promise.all(tracked);
    await inFlight.drain();
    expect(inFlight.size()).toBe(0);
  });

  test("after 300 notes nothing is pending, waiting or in flight", async () => {
    const dataDir = tmpDir("300");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(root, { recursive: true });
    for (let i = 0; i < 300; i++) writeFileSync(join(root, `n${i}.md`), `# N${i}\n\nbody ${i}\n`);
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    await waitFor(() => indexer.status("v")?.state === "ready", 60_000);
    const status = indexer.status("v");
    expect(status?.documents).toBe(300);
    expect(status?.pending).toBe(0);
    expect(status?.unindexed).toBe(0);
    const start = Date.now();
    await indexer.stop();
    expect(Date.now() - start).toBeLessThan(2_000);
  }, 90_000);
});
