import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import { EmbedderError } from "../../src/errors.ts";
import { type Chunk, chunkMarkdown } from "../../src/indexer/chunker.ts";
import { EmbedBatcher, buildPipeline } from "../../src/indexer/pipeline.ts";
import { type VaultStore, openVaultStore } from "../../src/indexer/store.ts";
import { type Logger, createLogger } from "../../src/log.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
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

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `ob-incremental-${label}-`));
}

interface Counting extends Embedder {
  readonly texts: string[];
  readonly calls: number;
}

function counting(inner: Embedder): Counting {
  const texts: string[] = [];
  let calls = 0;
  return {
    get dim(): number {
      return inner.dim;
    },
    get texts(): string[] {
      return texts;
    },
    get calls(): number {
      return calls;
    },
    async embed(input: string[]): Promise<Float32Array[]> {
      calls++;
      texts.push(...input);
      return inner.embed(input);
    },
  };
}

function longNote(sections: number, tail = ""): string {
  const parts: string[] = [];
  for (let i = 0; i < sections; i++) {
    parts.push(`## Section ${i}\n\nParagraph ${i} about topic ${i * 7} and nothing else.`);
  }
  return `# Log\n\n${parts.join("\n\n")}${tail}\n`;
}

function bytesOf(v: Float32Array): number[] {
  return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
}

async function setup(label: string, embedder: Embedder, content: { value: string }) {
  const dir = tmpDir(label);
  const store = await openVaultStore({ dataDir: dir, slug: "v", dim: embedder.dim });
  let clock = 1000;
  const pipe = buildPipeline({
    slug: "v",
    store,
    embedder,
    logger: silent(),
    readFile: async () => content.value,
    statMtimeMs: async () => clock++,
  });
  return { store, pipe };
}

describe("reindex of unchanged content", () => {
  test("an equal stored sha256 stops before chunking: no embed, no store write", async () => {
    const emb = counting(buildHashEmbedder(8));
    const content = { value: longNote(3) };
    const dir = tmpDir("skip");
    const real = await openVaultStore({ dataDir: dir, slug: "v", dim: 8 });
    let writes = 0;
    const store: VaultStore = {
      ...real,
      upsert: async (path, rows) => {
        writes++;
        await real.upsert(path, rows);
      },
      fingerprint: (p) => real.fingerprint(p),
      storedVectors: (p) => real.storedVectors(p),
      chunkCount: () => real.chunkCount(),
    };
    let now = 0;
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: emb,
      logger: silent(),
      readFile: async () => content.value,
      statMtimeMs: async () => 5,
      now: () => ++now,
    });
    await pipe.upsert("/abs/n.md", "n.md");
    const callsAfterFirst = emb.calls;
    const indexedAt = pipe.counters.lastIndexedAt;
    const chunks = pipe.counters.chunks;
    expect(writes).toBe(1);
    pipe.counters.documents.clear();

    const res = await pipe.upsert("/abs/n.md", "n.md");

    expect(res).toEqual({ indexed: true });
    expect(emb.calls).toBe(callsAfterFirst);
    expect(writes).toBe(1);
    expect(pipe.counters.lastIndexedAt).toBe(indexedAt);
    expect(pipe.counters.chunks).toBe(chunks);
    expect(pipe.counters.documents.has("n.md")).toBe(true);
    expect(pipe.counters.errors).toBe(0);
    real.close();
  });
});

describe("vector reuse", () => {
  test("an append to a long note embeds only the changed chunks and reuses the rest bit for bit", async () => {
    const emb = counting(buildHashEmbedder(16));
    const content = { value: longNote(40) };
    const { store, pipe } = await setup("append", emb, content);
    await pipe.upsert("/abs/log.md", "log.md");
    const before = await store.storedVectors("log.md");
    const total = chunkMarkdown(content.value, "log.md").length;
    expect(before.size).toBe(total);
    const textsBefore = emb.texts.length;

    content.value = longNote(40, "\n\nOne more appended paragraph.");
    await pipe.upsert("/abs/log.md", "log.md");

    const sent = emb.texts.slice(textsBefore);
    const after = await store.storedVectors("log.md");
    const changed = chunkMarkdown(content.value, "log.md").filter((c) => !before.has(c.embedText));
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThan(total);
    expect(sent.sort()).toEqual(changed.map((c) => c.embedText).sort());
    let reused = 0;
    for (const [text, v] of after) {
      const old = before.get(text);
      if (old === undefined) continue;
      reused++;
      expect(v).toBeInstanceOf(Float32Array);
      expect(bytesOf(v)).toEqual(bytesOf(old));
    }
    expect(reused).toBe(total - changed.length);
    store.close();
  });

  test("stored vectors are standalone Float32Arrays that outlive the query", async () => {
    const emb = buildHashEmbedder(8);
    const content = { value: longNote(2) };
    const { store, pipe } = await setup("standalone", emb, content);
    await pipe.upsert("/abs/a.md", "a.md");
    const first = await store.storedVectors("a.md");
    const second = await store.storedVectors("a.md");
    for (const [text, v] of first) {
      expect(v).toBeInstanceOf(Float32Array);
      expect(v.buffer.byteLength).toBe(v.byteLength);
      v.fill(0);
      const again = second.get(text) as Float32Array;
      expect(again.some((x) => x !== 0)).toBe(true);
    }
    store.close();
  });

  test("a failed fingerprint read still reuses stored vectors and embeds only the changed chunk", async () => {
    const emb = counting(buildHashEmbedder(16));
    const content = { value: longNote(12) };
    const dir = tmpDir("fp-fail-reuse");
    const real = await openVaultStore({ dataDir: dir, slug: "v", dim: 16 });
    let fingerprintFails = false;
    const store: VaultStore = {
      ...real,
      fingerprint: async (p) => {
        if (fingerprintFails) throw new Error("fingerprint unreadable");
        return real.fingerprint(p);
      },
    };
    let clock = 1;
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: emb,
      logger: silent(),
      readFile: async () => content.value,
      statMtimeMs: async () => clock++,
    });
    await pipe.upsert("/abs/n.md", "n.md");
    const before = await real.storedVectors("n.md");
    const total = chunkMarkdown(content.value, "n.md").length;
    expect(before.size).toBe(total);
    const textsBefore = emb.texts.length;

    fingerprintFails = true;
    content.value = content.value.replace("Paragraph 5 about", "Paragraph 5 now about");
    const res = await pipe.upsert("/abs/n.md", "n.md");

    expect(res).toEqual({ indexed: true });
    const chunks = chunkMarkdown(content.value, "n.md");
    const changed = chunks.filter((c) => !before.has(c.embedText));
    expect(changed.length).toBe(1);
    expect(emb.texts.slice(textsBefore)).toEqual(changed.map((c) => c.embedText));
    const after = await real.storedVectors("n.md");
    expect(after.size).toBe(chunks.length);
    expect(await real.chunkCount()).toBe(chunks.length);
    for (const c of chunks) {
      const old = before.get(c.embedText);
      if (old === undefined) continue;
      expect(bytesOf(after.get(c.embedText) as Float32Array)).toEqual(bytesOf(old));
    }
    expect(pipe.counters.errors).toBe(0);
    real.close();
  });

  test("a moved note is embedded in full", async () => {
    const emb = counting(buildHashEmbedder(8));
    const content = { value: longNote(5) };
    const { store, pipe } = await setup("move", emb, content);
    await pipe.upsert("/abs/a.md", "a.md");
    const before = emb.texts.length;
    await pipe.upsert("/abs/b.md", "b.md");
    expect(emb.texts.length - before).toBe(chunkMarkdown(content.value, "b.md").length);
    store.close();
  });

  test("an all-zero stored vector is not reused", async () => {
    const emb = counting(buildHashEmbedder(4));
    const content = { value: "# H\n\nbody text" };
    const { store, pipe } = await setup("zero", emb, content);
    const [chunk] = chunkMarkdown(content.value, "z.md") as [Chunk];
    await store.upsert("z.md", [
      {
        path: "z.md",
        chunkIndex: chunk.index,
        headingPath: chunk.headingPath,
        text: chunk.text,
        embedText: chunk.embedText,
        frontmatter: {},
        links: [],
        tags: [],
        mtimeMs: 1,
        sha256: "older",
        vector: new Float32Array(4),
      },
    ]);
    await pipe.upsert("/abs/z.md", "z.md");
    expect(emb.texts).toEqual([chunk.embedText]);
    const stored = (await store.storedVectors("z.md")).get(chunk.embedText) as Float32Array;
    expect(stored.some((x) => x !== 0)).toBe(true);
    store.close();
  });

  test("a stored vector of the wrong length is not reused", async () => {
    const emb = counting(buildHashEmbedder(4));
    const content = { value: "# H\n\nbody text" };
    const dir = tmpDir("short");
    const real = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const [chunk] = chunkMarkdown(content.value, "s.md") as [Chunk];
    const store: VaultStore = {
      ...real,
      upsert: (p, rows) => real.upsert(p, rows),
      fingerprint: async () => ({ sha256: "older", mtimeMs: 1 }),
      storedVectors: async () => new Map([[chunk.embedText, Float32Array.from([1, 2])]]),
      chunkCount: () => real.chunkCount(),
    };
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: emb,
      logger: silent(),
      readFile: async () => content.value,
      statMtimeMs: async () => 2,
    });
    await pipe.upsert("/abs/s.md", "s.md");
    expect(emb.texts).toEqual([chunk.embedText]);
    const stored = (await real.storedVectors("s.md")).get(chunk.embedText) as Float32Array;
    expect(stored.length).toBe(4);
    real.close();
  });

  test("a failed read of stored vectors embeds every chunk, is not an error, and warns", async () => {
    const emb = counting(buildHashEmbedder(4));
    const content = { value: longNote(4) };
    const dir = tmpDir("readfail");
    const real = await openVaultStore({ dataDir: dir, slug: "v", dim: 4 });
    const store: VaultStore = {
      ...real,
      upsert: (p, rows) => real.upsert(p, rows),
      fingerprint: (p) => real.fingerprint(p),
      storedVectors: async () => {
        throw new Error("vectors unreadable");
      },
      chunkCount: () => real.chunkCount(),
    };
    const { logger, lines } = capturing();
    let clock = 1;
    const pipe = buildPipeline({
      slug: "v",
      store,
      embedder: emb,
      logger,
      readFile: async () => content.value,
      statMtimeMs: async () => clock++,
    });
    await pipe.upsert("/abs/a.md", "a.md");
    const before = emb.texts.length;
    content.value = longNote(4, "\n\nappended");
    const res = await pipe.upsert("/abs/a.md", "a.md");
    expect(res).toEqual({ indexed: true });
    expect(emb.texts.length - before).toBe(chunkMarkdown(content.value, "a.md").length);
    expect(pipe.counters.errors).toBe(0);
    expect(await real.chunkCount()).toBe(chunkMarkdown(content.value, "a.md").length);
    const warn = lines.find((l) => l.level === "warn");
    expect(warn).toBeDefined();
    expect(warn?.vault).toBe("v");
    expect(warn?.path).toBe("a.md");
    expect(warn?.error).toBe("vectors unreadable");
    real.close();
  });
});

describe("embedder vector count", () => {
  function chunk(text: string): Chunk {
    return {
      index: 0,
      headingPath: [],
      text,
      embedText: text,
      frontmatter: {},
      links: [],
      tags: [],
    };
  }

  for (const [label, delta] of [
    ["one short", -1],
    ["one long", 1],
  ] as const) {
    test(`a reply ${label} rejects every submission in the batch`, async () => {
      const emb: Embedder = {
        dim: 2,
        async embed(texts) {
          const n = Math.max(0, texts.length + delta);
          return Array.from({ length: n }, () => Float32Array.from([1, 1]));
        },
      };
      const batcher = new EmbedBatcher(emb, 50, 100);
      const a = batcher.submit([chunk("a"), chunk("b")]);
      const b = batcher.submit([chunk("c")]);
      const results = await Promise.allSettled([a, b]);
      for (const r of results) {
        expect(r.status).toBe("rejected");
        expect((r as PromiseRejectedResult).reason).toBeInstanceOf(EmbedderError);
      }
    });

    test(`a reply ${label} fails the reindex, counts the error, and keeps the old rows`, async () => {
      const good = buildHashEmbedder(4);
      let broken = false;
      const emb: Embedder = {
        dim: 4,
        async embed(texts) {
          const out = await good.embed(texts);
          if (!broken) return out;
          return delta < 0 ? out.slice(0, -1) : [...out, Float32Array.from([1, 1, 1, 1])];
        },
      };
      const content = { value: longNote(3) };
      const { store, pipe } = await setup(`count-${label.replace(" ", "-")}`, emb, content);
      await pipe.upsert("/abs/a.md", "a.md");
      const before = await store.storedVectors("a.md");
      const rowsBefore = await store.chunkCount();
      broken = true;
      content.value = longNote(5);
      await expect(pipe.upsert("/abs/a.md", "a.md")).rejects.toBeInstanceOf(EmbedderError);
      expect(pipe.counters.errors).toBe(1);
      expect(await store.chunkCount()).toBe(rowsBefore);
      const after = await store.storedVectors("a.md");
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
      store.close();
    });
  }
});
