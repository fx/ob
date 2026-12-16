import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import { buildOpenAIEmbedder, OPENAI_BACKOFF } from "../../src/embeddings/openai.ts";
import { EmbedderError } from "../../src/errors.ts";
import { type Chunk, chunkMarkdown } from "../../src/indexer/chunker.ts";
import { startIndexer } from "../../src/indexer/index.ts";
import {
  buildPipeline,
  EMBED_BATCH_MAX_CHUNKS,
  EmbedBatcher,
  NOTE_CONCURRENCY,
  NoteQueue,
  NoteQueueStoppedError,
} from "../../src/indexer/pipeline.ts";
import { scanVault } from "../../src/indexer/scanner.ts";
import { openVaultStore, type VaultStore } from "../../src/indexer/store.ts";
import type { WatcherEvent, WatcherHandle } from "../../src/indexer/watcher.ts";
import { createLogger, type Logger } from "../../src/log.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";
import { nextMacrotask, waitFor } from "../helpers/wait.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function tmpDir(label: string): string {
  const dir = tempDir(`bounded-${label}`);
  return dir;
}

interface Gate {
  readonly wait: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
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

function chunks(prefix: string, n: number): Chunk[] {
  return Array.from({ length: n }, (_, i) => chunk(`${prefix}${i + 1}`));
}

interface Recording extends Embedder {
  readonly calls: string[][];
  readonly signals: (AbortSignal | undefined)[];
}

function recording(rejects: (texts: string[]) => boolean = () => false): Recording {
  const base = buildHashEmbedder(4);
  const calls: string[][] = [];
  const signals: (AbortSignal | undefined)[] = [];
  return {
    dim: 4,
    calls,
    signals,
    async embed(texts, signal) {
      calls.push(texts);
      signals.push(signal);
      if (rejects(texts)) throw new EmbedderError("rejected");
      return base.embed(texts);
    },
  };
}

async function hashOf(text: string): Promise<Float32Array> {
  const [v] = await buildHashEmbedder(4).embed([text]);
  return v as Float32Array;
}

function burstConfig(dataDir: string): Config {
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

async function openStore(dir: string): Promise<VaultStore> {
  const store = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
  cleanup.push(() => store.close());
  return store;
}

describe("a request that never answers", () => {
  interface SilentServer {
    readonly url: string;
    received(): number;
    aborted(): number;
    inputs(): readonly string[];
  }

  function silentServer(): SilentServer {
    let received = 0;
    let aborted = 0;
    const inputs: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const body = (await req.json()) as { input: string[] };
        received++;
        inputs.push(body.input.join("\n"));
        if (body.input.some((t) => t.includes("SILENT"))) {
          req.signal.addEventListener("abort", () => aborted++, { once: true });
          return new Promise<Response>(() => undefined);
        }
        const data = await Promise.all(
          body.input.map(async (t) => ({ embedding: Array.from(await hashOf(t)) })),
        );
        return Response.json({ data });
      },
    });
    cleanup.push(() => server.stop(true));
    return {
      url: `http://127.0.0.1:${server.port}`,
      received: () => received,
      aborted: () => aborted,
      inputs: () => inputs,
    };
  }

  async function fixture(label: string, timeoutMs: number) {
    const server = silentServer();
    const dir = tmpDir(label);
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    const store = await openStore(dir);
    const embedder = buildOpenAIEmbedder(
      { apiKey: "k", model: "m", baseUrl: server.url },
      { sleep: async () => undefined, timeoutMs },
    );
    const pipe = buildPipeline(
      { slug: "v", root, store, embedder, logger: silent() },
      { batchWindowMs: 1, retryBaseMs: 600_000, retryMaxMs: 600_000 },
    );
    cleanup.push(() => pipe.markStopped());
    writeFileSync(join(root, "silent.md"), "# Silent\n\nSILENT");
    writeFileSync(join(root, "next.md"), "# Next\n\nanswered");
    return { server, root, store, pipe };
  }

  test("the note fails once its time runs out, and the next note is indexed", async () => {
    const { server, root, store, pipe } = await fixture("timeout", 50);
    const silentNote = pipe.upsert(join(root, "silent.md"), "silent.md").then(
      () => null,
      (e: unknown) => e,
    );
    await waitFor(() => server.received() === 1);
    const nextNote = pipe.upsert(join(root, "next.md"), "next.md");
    const error = await silentNote;
    expect(error).toBeInstanceOf(EmbedderError);
    expect((error as Error).message).toBe(
      "OpenAI embeddings failed after retries: no reply within 50 ms",
    );
    expect(await nextNote).toEqual({ indexed: true });
    expect(await store.fingerprint("next.md")).toBeDefined();
    expect(await store.fingerprint("silent.md")).toBeUndefined();
    expect(pipe.unindexed()).toBe(1);
    const notes = server
      .inputs()
      .map((input) =>
        input.includes("SILENT") ? "silent" : input.includes("answered") ? "next" : input,
      );
    expect(notes.filter((note) => note === "silent")).toHaveLength(OPENAI_BACKOFF.maxAttempts);
    expect(notes.filter((note) => note !== "silent" && note !== "next")).toEqual([]);
    const next = notes.filter((note) => note === "next").length;
    expect(next).toBeGreaterThanOrEqual(1);
    expect(next).toBeLessThanOrEqual(OPENAI_BACKOFF.maxAttempts);
  });

  test("stopping ends a request in flight at once, long before its time limit", async () => {
    const { server, root, store, pipe } = await fixture("stop", 600_000);
    const silentNote = pipe.upsert(join(root, "silent.md"), "silent.md");
    await waitFor(() => server.received() === 1);
    await pipe.markStopped();
    expect(await silentNote).toEqual({ indexed: false });
    await waitFor(() => server.aborted() === 1);
    expect(server.received()).toBe(1);
    expect(await store.fingerprint("silent.md")).toBeUndefined();
  });
});

describe("stopping the indexer during a request that never answers", () => {
  test("stop() aborts the request and closes the store, long before the time limit", async () => {
    let received = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const body = (await req.json()) as { input: string[] };
        received++;
        if (body.input.some((t) => t.includes("SILENT"))) {
          return new Promise<Response>(() => undefined);
        }
        const data = await Promise.all(
          body.input.map(async (t) => ({ embedding: Array.from(await hashOf(t)) })),
        );
        return Response.json({ data });
      },
    });
    cleanup.push(() => server.stop(true));
    const dataDir = tmpDir("indexer-stop");
    const root = join(dataDir, "vaults", "v");
    let emit: ((ev: WatcherEvent) => void) | undefined;
    let closed = 0;
    const indexer = await startIndexer(burstConfig(dataDir), {
      logger: silent(),
      stopTimeoutMs: 600_000,
      embedder: buildOpenAIEmbedder(
        { apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${server.port}` },
        { sleep: async () => undefined, timeoutMs: 600_000 },
      ),
      openStore: async (_cfg, vault, dim) => {
        const store = await openVaultStore({ dataDir, slug: vault.slug, dim });
        return {
          ...store,
          close: () => {
            closed++;
            return store.close();
          },
        };
      },
      startWatcher: (_root, onEvent): WatcherHandle => {
        emit = onEvent;
        return { ready: async () => undefined, lastError: () => null, stop: async () => undefined };
      },
    });
    await waitFor(() => indexer.status("v")?.state === "ready");
    const before = received;
    writeFileSync(join(root, "silent.md"), "# Silent\n\nSILENT");
    (emit as (ev: WatcherEvent) => void)({
      kind: "upsert",
      absPath: join(root, "silent.md"),
      relPath: "silent.md",
    });
    await waitFor(() => received === before + 1);
    await indexer.stop();
    expect(closed).toBe(1);
    expect(received).toBe(before + 1);
  });
});

describe("calls carry at most 32 texts", () => {
  test("a note of 500 sections is sent in calls of at most 32 texts, each vector stored with its text", async () => {
    const dir = tmpDir("big");
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    const store = await openStore(dir);
    const emb = recording();
    const pipe = buildPipeline(
      { slug: "v", root, store, embedder: emb, logger: silent() },
      { batchWindowMs: 1 },
    );
    cleanup.push(() => pipe.markStopped());
    const content = Array.from({ length: 500 }, (_, i) => `## Section ${i}\n\nbody ${i}`).join(
      "\n\n",
    );
    writeFileSync(join(root, "big.md"), content);
    const expected = chunkMarkdown(content, "big.md");
    expect(expected.length).toBeGreaterThanOrEqual(500);
    expect(await pipe.upsert(join(root, "big.md"), "big.md")).toEqual({ indexed: true });
    expect(EMBED_BATCH_MAX_CHUNKS).toBe(32);
    expect(Math.max(...emb.calls.map((c) => c.length))).toBe(32);
    expect(emb.calls.length).toBe(Math.ceil(expected.length / 32));
    expect(emb.calls.flat()).toEqual(expected.map((c) => c.embedText));
    const stored = await store.storedVectors("big.md");
    expect(stored.size).toBe(expected.length);
    for (const c of expected) {
      expect(Array.from(stored.get(c.embedText) ?? [])).toEqual(
        Array.from(await hashOf(c.embedText)),
      );
    }
  }, 30_000);

  test("several notes in one batch are split across calls and each gets its own vectors", async () => {
    const emb = recording();
    const batcher = new EmbedBatcher(emb, 10, 4);
    const [a, b] = await Promise.all([
      batcher.submit(chunks("a", 3), "a.md"),
      batcher.submit(chunks("b", 3), "b.md"),
    ]);
    expect(emb.calls).toEqual([
      ["a1", "a2", "a3", "b1"],
      ["b2", "b3"],
    ]);
    expect(a).toEqual(await Promise.all(["a1", "a2", "a3"].map(hashOf)));
    expect(b).toEqual(await Promise.all(["b1", "b2", "b3"].map(hashOf)));
  });

  test("a later call that fails keeps the notes already answered and sends the rest alone", async () => {
    const emb = recording((texts) => texts.includes("b3"));
    const batcher = new EmbedBatcher(emb, 10, 4);
    const results = await Promise.allSettled([
      batcher.submit(chunks("a", 3), "a.md"),
      batcher.submit(chunks("b", 3), "b.md"),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(emb.calls).toEqual([
      ["a1", "a2", "a3", "b1"],
      ["b2", "b3"],
      ["b1", "b2", "b3"],
    ]);
  });

  test("a note is stored only when every one of its chunks has its vector", async () => {
    const dir = tmpDir("partial");
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    const store = await openStore(dir);
    let calls = 0;
    const base = buildHashEmbedder(4);
    const emb: Embedder = {
      dim: 4,
      async embed(texts) {
        calls++;
        if (calls === 3) throw new EmbedderError("third call fails");
        return base.embed(texts);
      },
    };
    const pipe = buildPipeline(
      { slug: "v", root, store, embedder: emb, logger: silent() },
      { batchWindowMs: 1, batchMaxChunks: 4, retryBaseMs: 600_000, retryMaxMs: 600_000 },
    );
    cleanup.push(() => pipe.markStopped());
    const content = Array.from({ length: 10 }, (_, i) => `## S${i}\n\nbody ${i}`).join("\n\n");
    writeFileSync(join(root, "a.md"), content);
    await expect(pipe.upsert(join(root, "a.md"), "a.md")).rejects.toThrow("third call fails");
    expect(calls).toBe(3);
    expect(await store.hasRows("a.md")).toBe(false);
  });

  test("stopping between calls sends no further call and aborts the one in flight", async () => {
    const release = gate();
    const started = gate();
    const calls: string[][] = [];
    let signal: AbortSignal | undefined;
    const emb: Embedder = {
      dim: 4,
      async embed(texts, s) {
        calls.push(texts);
        signal = s;
        started.open();
        await release.wait;
        return texts.map(() => Float32Array.from([1, 0, 0, 0]));
      },
    };
    const batcher = new EmbedBatcher(emb, 10, 4);
    const pending = batcher.submit(chunks("a", 6), "a.md");
    await started.wait;
    const stopped = batcher.stop();
    expect(signal?.aborted).toBe(true);
    release.open();
    await stopped;
    await expect(pending).rejects.toThrow("embedding stopped");
    expect(calls).toEqual([["a1", "a2", "a3", "a4"]]);
  });
});

describe("one queue of notes per vault", () => {
  test("a queue grants its slots, then hands each released slot to the longest waiter", async () => {
    const q = new NoteQueue(2);
    const r1 = await q.acquire();
    const r2 = await q.acquire();
    const order: number[] = [];
    const w3 = q.acquire().then((r) => {
      order.push(3);
      return r;
    });
    const w4 = q.acquire().then((r) => {
      order.push(4);
      return r;
    });
    await nextMacrotask();
    expect(order).toEqual([]);
    r1();
    r1();
    const r3 = await w3;
    await nextMacrotask();
    expect(order).toEqual([3]);
    r2();
    const r4 = await w4;
    expect(order).toEqual([3, 4]);
    r3();
    r4();
    const again = await q.acquire();
    const andAgain = await q.acquire();
    again();
    andAgain();
  });

  test("stopping a queue cancels every waiter, and later acquires reject", async () => {
    const q = new NoteQueue(1);
    const held = await q.acquire();
    const waiting = q.acquire();
    q.stop();
    await expect(waiting).rejects.toBeInstanceOf(NoteQueueStoppedError);
    await expect(q.acquire()).rejects.toThrow("the note queue is stopped");
    held();
  });

  async function gatedPipeline(label: string, holdReads: (relPath: string) => boolean) {
    const dir = tmpDir(label);
    const root = join(dir, "vault");
    mkdirSync(root, { recursive: true });
    const store = await openStore(dir);
    const release = gate();
    const reads: string[] = [];
    let active = 0;
    let maxActive = 0;
    const pipe = buildPipeline(
      {
        slug: "v",
        root,
        store,
        embedder: buildHashEmbedder(4),
        logger: silent(),
        readFile: async (p) => {
          const rel = p.slice(root.length + 1);
          reads.push(rel);
          if (holdReads(rel)) {
            active++;
            maxActive = Math.max(maxActive, active);
            await release.wait;
            active--;
          }
          return Bun.file(p).text();
        },
      },
      { batchWindowMs: 1 },
    );
    cleanup.push(() => pipe.markStopped());
    return {
      root,
      store,
      pipe,
      release,
      reads,
      active: () => active,
      maxActive: () => maxActive,
    };
  }

  test("a path already waiting is queued once, and read once", async () => {
    const f = await gatedPipeline("dedupe", (rel) => rel.startsWith("hold"));
    for (let i = 0; i < NOTE_CONCURRENCY; i++) {
      writeFileSync(join(f.root, `hold${i}.md`), `# H\n\nhold ${i}`);
    }
    writeFileSync(join(f.root, "a.md"), "# A\n\nbody");
    const held = Array.from({ length: NOTE_CONCURRENCY }, (_, i) =>
      f.pipe.enqueue(join(f.root, `hold${i}.md`), `hold${i}.md`),
    );
    await waitFor(() => f.active() === NOTE_CONCURRENCY);
    const first = f.pipe.enqueue(join(f.root, "a.md"), "a.md");
    const second = f.pipe.enqueue(join(f.root, "a.md"), "a.md");
    expect(second).toBe(first);
    f.release.open();
    expect(await first).toEqual({ indexed: true });
    await Promise.all(held);
    expect(f.reads.filter((r) => r === "a.md")).toEqual(["a.md"]);
    const third = f.pipe.enqueue(join(f.root, "a.md"), "a.md");
    expect(third).not.toBe(first);
    expect(await third).toEqual({ indexed: true });
  });

  test("the scan's slots and the watcher's notes share one limit", async () => {
    const f = await gatedPipeline("shared", () => false);
    writeFileSync(join(f.root, "a.md"), "# A\n\nbody");
    const scanSlots = await Promise.all(
      Array.from({ length: NOTE_CONCURRENCY }, () => f.pipe.acquire()),
    );
    const watched = f.pipe.enqueue(join(f.root, "a.md"), "a.md");
    await nextMacrotask();
    expect(f.reads).toEqual([]);
    scanSlots[0]?.();
    expect(await watched).toEqual({ indexed: true });
    expect(f.reads).toEqual(["a.md"]);
    for (const release of scanSlots) release();
  });

  test("stopping cancels the notes still waiting, without reading them", async () => {
    const f = await gatedPipeline("stop", () => true);
    const names = Array.from({ length: 10 }, (_, i) => `n${i}.md`);
    for (const name of names) writeFileSync(join(f.root, name), `# N\n\n${name}`);
    const results = names.map((name) => f.pipe.enqueue(join(f.root, name), name));
    await waitFor(() => f.active() === NOTE_CONCURRENCY);
    const stopping = f.pipe.markStopped();
    const waiting = await Promise.all(results.slice(NOTE_CONCURRENCY));
    expect(waiting.every((r) => r.indexed === false)).toBe(true);
    f.release.open();
    await stopping;
    await Promise.allSettled(results);
    expect(f.reads.length).toBe(NOTE_CONCURRENCY);
    await expect(f.pipe.acquire()).rejects.toBeInstanceOf(NoteQueueStoppedError);
    expect(await f.pipe.enqueue(join(f.root, "n0.md"), "n0.md")).toEqual({ indexed: false });
  });

  test("a scan whose slot is refused ends with that error", async () => {
    const dir = tmpDir("scan-refused");
    writeFileSync(join(dir, "a.md"), "# A\n\nbody");
    const processed: string[] = [];
    await expect(
      scanVault(
        dir,
        async (file) => {
          processed.push(file.relPath);
        },
        { acquire: () => Promise.reject(new NoteQueueStoppedError()) },
      ),
    ).rejects.toBeInstanceOf(NoteQueueStoppedError);
    expect(processed).toEqual([]);
  });

  test("a scan holds a slot for each file it reads, and releases it", async () => {
    const dir = tmpDir("scan-slots");
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, `n${i}.md`), `# N\n\n${i}`);
    const q = new NoteQueue(2);
    let held = 0;
    let maxHeld = 0;
    const summary = await scanVault(dir, async () => undefined, {
      acquire: async () => {
        const release = await q.acquire();
        held++;
        maxHeld = Math.max(maxHeld, held);
        return () => {
          held--;
          release();
        };
      },
      readFile: async (abs) => {
        await nextMacrotask();
        return Bun.file(abs).text();
      },
    });
    expect(summary.scanned).toBe(6);
    expect(maxHeld).toBe(2);
    expect(held).toBe(0);
  });
});

describe("1500 notes at once", () => {
  test("at most 4 are read at a time, and an API write in the middle finishes first", async () => {
    const dataDir = tmpDir("burst");
    const root = join(dataDir, "vaults", "v");
    const release = gate();
    let active = 0;
    let maxActive = 0;
    let synced = 0;
    let emit: ((ev: WatcherEvent) => void) | undefined;
    const indexer = await startIndexer(burstConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      startWatcher: (_root, onEvent): WatcherHandle => {
        emit = onEvent;
        return { ready: async () => undefined, lastError: () => null, stop: async () => undefined };
      },
      buildPipeline: (deps, opts) =>
        buildPipeline(
          {
            ...deps,
            store: {
              ...deps.store,
              chunkCount: async () => 0,
              fingerprint: (p) =>
                p.startsWith("sync/") ? Promise.resolve(undefined) : deps.store.fingerprint(p),
              upsert: (p, rows) => {
                if (!p.startsWith("sync/")) return deps.store.upsert(p, rows);
                synced++;
                return Promise.resolve();
              },
            },
            readFile: async (p) => {
              if (p.includes(`${join(root, "sync")}`)) {
                active++;
                maxActive = Math.max(maxActive, active);
                await release.wait;
                active--;
              }
              return Bun.file(p).text();
            },
          },
          { ...opts, batchWindowMs: 1 },
        ),
    });
    cleanup.push(() => indexer.stop());
    await waitFor(() => indexer.status("v")?.state === "ready");
    mkdirSync(join(root, "sync"), { recursive: true });
    const total = 1500;
    for (let i = 0; i < total; i++) {
      writeFileSync(join(root, "sync", `n${i}.md`), `# Note ${i}\n\nsynced ${i}`);
    }
    writeFileSync(join(root, "api.md"), "# API\n\nwritten through the API");
    const report = emit as (ev: WatcherEvent) => void;
    for (let i = 0; i < total; i++) {
      report({
        kind: "upsert",
        absPath: join(root, "sync", `n${i}.md`),
        relPath: `sync/n${i}.md`,
      });
    }
    await waitFor(() => active === NOTE_CONCURRENCY);
    expect(await indexer.reindex("v", vaultPath("api.md"))).toEqual({ indexed: true });
    expect(indexer.status("v")?.pending).toBe(total);
    expect(active).toBe(NOTE_CONCURRENCY);
    release.open();
    await waitFor(() => indexer.status("v")?.pending === 0, 60_000);
    expect(maxActive).toBe(NOTE_CONCURRENCY);
    expect(synced).toBe(total);
    expect(indexer.status("v")?.unindexed).toBe(0);
  }, 90_000);
});

describe("limits that would never let work through are refused", () => {
  test("an embedding call size that is not a positive integer is refused before any work", () => {
    const emb = recording();
    for (const size of [0, -1, 1.5, Number.NaN]) {
      expect(() => new EmbedBatcher(emb, 10, size)).toThrow(RangeError);
    }
    expect(emb.calls).toEqual([]);
  });

  test("a pipeline with such a call size is refused when it is built", async () => {
    const dir = tmpDir("bad-size");
    const store = await openStore(dir);
    expect(() =>
      buildPipeline(
        { slug: "v", store, embedder: recording(), logger: silent() },
        { batchMaxChunks: 0 },
      ),
    ).toThrow("embedding call size must be a positive integer, got 0");
  });

  test("a note queue size that is not a positive integer is refused", () => {
    for (const size of [0, -1, 2.5, Number.NaN]) {
      expect(() => new NoteQueue(size)).toThrow(RangeError);
    }
  });
});
