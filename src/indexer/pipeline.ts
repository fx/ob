import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { type Embedder, EmbedderError } from "../embeddings/index.ts";
import type { Logger } from "../log.ts";
import { type Chunk, chunkMarkdown } from "./chunker.ts";
import {
  type NoteRead,
  isIndexablePath,
  isNotIndexableRead,
  readIndexableNote,
  readRegularNote,
  wholeMs,
} from "./scanner.ts";
import type { StoreRow, VaultStore } from "./store.ts";

export interface PipelineCounters {
  errors: number;
  documents: Set<string>;
  chunks: number;
  lastIndexedAt: number | null;
}

export interface PipelineDeps {
  readonly slug: string;
  readonly store: VaultStore;
  readonly embedder: Embedder;
  readonly logger: Logger;
  readonly root?: string;
  readonly readFile?: (p: string) => Promise<string>;
  readonly statMtimeMs?: (p: string) => Promise<number>;
  readonly sha256?: (content: string) => string;
  readonly now?: () => number;
}

const STORE_RETRY_MAX = 3;
const STORE_RETRY_BASE_MS = 200;

export const EMBED_BATCH_WINDOW_MS = 100;
export const EMBED_BATCH_MAX_CHUNKS = 32;

function defaultSha(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function defaultStatMtime(p: string): Promise<number> {
  const st = await stat(p);
  return st.mtimeMs;
}

async function withStoreRetry<T>(
  fn: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < STORE_RETRY_MAX; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (attempt < STORE_RETRY_MAX - 1) {
        await sleep(STORE_RETRY_BASE_MS * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

export interface DropOptions {
  readonly unlessIndexable?: boolean;
}

export interface UpsertResult {
  readonly indexed: boolean;
}

export interface Pipeline {
  upsert(absPath: string, relPath: string): Promise<UpsertResult>;
  remove(relPath: string, opts?: DropOptions): Promise<void>;
  readonly counters: PipelineCounters;
  markStopped(): void;
  hydrateCounters(): Promise<void>;
}

export interface BuildPipelineOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly batchWindowMs?: number;
  readonly batchMaxChunks?: number;
}

interface QueuedEmbed {
  readonly chunks: readonly Chunk[];
  resolve(vectors: Float32Array[]): void;
  reject(err: unknown): void;
}

export class EmbedBatcher {
  private readonly embedder: Embedder;
  private readonly windowMs: number;
  private readonly maxChunks: number;
  private queue: QueuedEmbed[] = [];
  private queuedChunks = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;

  constructor(embedder: Embedder, windowMs: number, maxChunks: number) {
    this.embedder = embedder;
    this.windowMs = windowMs;
    this.maxChunks = maxChunks;
  }

  submit(chunks: readonly Chunk[]): Promise<Float32Array[]> {
    if (chunks.length === 0) return Promise.resolve([]);
    return new Promise<Float32Array[]>((resolve, reject) => {
      this.queue.push({ chunks, resolve, reject });
      this.queuedChunks += chunks.length;
      if (this.queuedChunks >= this.maxChunks) {
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        void this.flush();
      } else if (this.timer === null) {
        this.armTimer();
      }
    });
  }

  private armTimer(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.windowMs);
  }

  async drain(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    if (this.queue.length === 0) return;
    this.flushing = true;
    const batch = this.queue;
    this.queue = [];
    this.queuedChunks = 0;
    try {
      const allTexts: string[] = [];
      for (const item of batch) {
        for (const c of item.chunks) allTexts.push(c.embedText);
      }
      const vectors = await this.embedder.embed(allTexts);
      if (vectors.length !== allTexts.length) {
        throw new EmbedderError(
          `embedder returned ${vectors.length} vectors for ${allTexts.length} texts`,
        );
      }
      let cursor = 0;
      for (const item of batch) {
        const slice = vectors.slice(cursor, cursor + item.chunks.length);
        cursor += item.chunks.length;
        item.resolve(slice);
      }
    } catch (e) {
      for (const item of batch) item.reject(e);
    } finally {
      this.flushing = false;
      if (this.queue.length > 0 && this.timer === null) {
        this.armTimer();
      }
    }
  }
}

async function runLocked<T>(
  path: string,
  tails: Map<string, Promise<unknown>>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = tails.get(path);
  let resolveTail!: () => void;
  const tail = new Promise<void>((r) => {
    resolveTail = r;
  });
  tails.set(path, tail);
  if (prev !== undefined) await prev;
  try {
    return await fn();
  } finally {
    resolveTail();
    if (tails.get(path) === tail) tails.delete(path);
  }
}

export function buildPipeline(deps: PipelineDeps, opts: BuildPipelineOptions = {}): Pipeline {
  const statMtime = deps.statMtimeMs ?? defaultStatMtime;
  const shaFn = deps.sha256 ?? defaultSha;
  const now = deps.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const windowMs = opts.batchWindowMs ?? EMBED_BATCH_WINDOW_MS;
  const maxChunks = opts.batchMaxChunks ?? EMBED_BATCH_MAX_CHUNKS;

  const counters: PipelineCounters = {
    errors: 0,
    chunks: 0,
    documents: new Set<string>(),
    lastIndexedAt: null,
  };

  const batcher = new EmbedBatcher(deps.embedder, windowMs, maxChunks);
  const lockTails = new Map<string, Promise<unknown>>();
  let stopped = false;

  async function refreshChunkCount(): Promise<void> {
    try {
      counters.chunks = await deps.store.chunkCount();
    } catch {}
  }

  function fail(msg: string, relPath: string, e: unknown, level: "warn" | "error" = "warn"): never {
    counters.errors++;
    deps.logger[level](msg, {
      vault: deps.slug,
      path: relPath,
      error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }

  async function injectedRead(
    readFile: (p: string) => Promise<string>,
    absPath: string,
  ): Promise<NoteRead> {
    let mtimeMs: number;
    try {
      mtimeMs = await statMtime(absPath);
    } catch {
      mtimeMs = now();
    }
    return { mtimeMs, content: await readFile(absPath) };
  }

  async function readNote(absPath: string, relPath: string): Promise<NoteRead | null> {
    try {
      if (deps.readFile === undefined) {
        if (deps.root !== undefined) return await readIndexableNote(deps.root, relPath);
        return await readRegularNote(absPath);
      }
      if (deps.root !== undefined && !(await isIndexablePath(deps.root, relPath))) return null;
      return await injectedRead(deps.readFile, absPath);
    } catch (e) {
      if (isNotIndexableRead(e)) return null;
      return fail("indexer: read failed", relPath, e);
    }
  }

  async function mayHaveRows(relPath: string): Promise<boolean> {
    try {
      return await deps.store.hasRows(relPath);
    } catch {
      return true;
    }
  }

  async function storedShaEquals(relPath: string, sha: string): Promise<boolean | undefined> {
    try {
      const fp = await deps.store.fingerprint(relPath);
      return fp === undefined ? undefined : fp.sha256 === sha;
    } catch {
      return false;
    }
  }

  function isReusable(v: Float32Array): boolean {
    return v.length === deps.embedder.dim && v.some((x) => x !== 0);
  }

  async function reusableVectors(relPath: string): Promise<Map<string, Float32Array>> {
    const usable = new Map<string, Float32Array>();
    let stored: Map<string, Float32Array>;
    try {
      stored = await deps.store.storedVectors(relPath);
    } catch (e) {
      deps.logger.warn("indexer: stored vectors unreadable; embedding every chunk", {
        vault: deps.slug,
        path: relPath,
        error: e instanceof Error ? e.message : String(e),
      });
      return usable;
    }
    for (const [text, v] of stored) {
      if (isReusable(v)) usable.set(text, v);
    }
    return usable;
  }

  async function vectorsFor(
    relPath: string,
    chunks: readonly Chunk[],
    hasRows: boolean,
  ): Promise<Float32Array[]> {
    const known = hasRows ? await reusableVectors(relPath) : new Map<string, Float32Array>();
    const missing = new Map<string, Chunk>();
    for (const c of chunks) {
      if (!known.has(c.embedText)) missing.set(c.embedText, c);
    }
    const toEmbed = Array.from(missing.values());
    const fresh = await batcher.submit(toEmbed);
    toEmbed.forEach((c, i) => {
      known.set(c.embedText, fresh[i] as Float32Array);
    });
    return chunks.map((c) => known.get(c.embedText) as Float32Array);
  }

  const removeImpl = async (relPath: string): Promise<void> => {
    if (stopped) return;
    if (!(await mayHaveRows(relPath))) {
      counters.documents.delete(relPath);
      return;
    }
    try {
      await withStoreRetry(() => deps.store.drop(relPath), sleep);
    } catch (e) {
      fail("indexer: store.drop failed after retries", relPath, e, "error");
    }
    counters.documents.delete(relPath);
    await refreshChunkCount();
    counters.lastIndexedAt = now();
  };

  const upsertImpl = async (absPath: string, relPath: string): Promise<UpsertResult> => {
    if (stopped) return { indexed: false };
    const note = await readNote(absPath, relPath);
    if (note === null) {
      await removeImpl(relPath);
      return { indexed: false };
    }
    if (stopped) return { indexed: false };
    const { content } = note;
    const mtimeMs = wholeMs(note.mtimeMs);
    const sha = shaFn(content);
    const unchanged = await storedShaEquals(relPath, sha);
    if (unchanged === true) {
      counters.documents.add(relPath);
      return { indexed: true };
    }
    let chunks: Chunk[];
    try {
      chunks = chunkMarkdown(content, relPath);
    } catch (e) {
      return fail("indexer: chunker failed", relPath, e);
    }
    if (stopped) return { indexed: false };
    let vectors: Float32Array[];
    try {
      vectors = await vectorsFor(relPath, chunks, unchanged !== undefined);
    } catch (e) {
      return fail("indexer: embed failed", relPath, e);
    }
    if (stopped) return { indexed: false };
    const rows: StoreRow[] = chunks.map((c, i) => ({
      path: relPath,
      chunkIndex: c.index,
      headingPath: c.headingPath,
      text: c.text,
      embedText: c.embedText,
      frontmatter: c.frontmatter,
      links: c.links,
      tags: c.tags,
      mtimeMs,
      sha256: sha,
      vector: vectors[i] as Float32Array,
    }));
    try {
      await withStoreRetry(() => deps.store.upsert(relPath, rows), sleep);
    } catch (e) {
      fail("indexer: store.upsert failed after retries", relPath, e, "error");
    }
    counters.documents.add(relPath);
    await refreshChunkCount();
    counters.lastIndexedAt = now();
    return { indexed: true };
  };

  const upsert = (absPath: string, relPath: string): Promise<UpsertResult> =>
    runLocked(relPath, lockTails, () => upsertImpl(absPath, relPath));
  const remove = (relPath: string, opts: DropOptions = {}): Promise<void> =>
    runLocked(relPath, lockTails, async () => {
      const keep =
        opts.unlessIndexable === true &&
        deps.root !== undefined &&
        (await isIndexablePath(deps.root, relPath));
      if (!keep) await removeImpl(relPath);
    });

  return {
    upsert,
    remove,
    counters,
    markStopped(): void {
      stopped = true;
      void batcher.drain();
    },
    async hydrateCounters(): Promise<void> {
      try {
        const fps = await deps.store.fingerprints();
        counters.documents = new Set(fps.keys());
        counters.chunks = await deps.store.chunkCount();
      } catch {}
    },
  };
}
