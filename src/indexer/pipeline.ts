import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Embedder } from "../embeddings/index.ts";
import { EmbedderError } from "../errors.ts";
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
export const RETRY_BASE_MS = 1000;
export const SINGLE_FAILURE_LIMIT = 2;
export const RETRY_MAX_MS = 10 * 60 * 1000;

export class EmbedSkippedError extends EmbedderError {
  constructor(cause: unknown) {
    super(
      `not sent alone after ${SINGLE_FAILURE_LIMIT} notes in a row failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "EmbedSkippedError";
  }
}
export const NOTE_CONCURRENCY = 4;

export class NoteQueueStoppedError extends Error {
  constructor() {
    super("the note queue is stopped");
    this.name = "NoteQueueStoppedError";
  }
}

interface Waiting {
  grant(): void;
  cancel(): void;
}

export class NoteQueue {
  private readonly size: number;
  private active = 0;
  private waiting: Waiting[] = [];
  private stopped = false;

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 1) {
      throw new RangeError(`note queue size must be a positive integer, got ${size}`);
    }
    this.size = size;
  }

  acquire(): Promise<() => void> {
    if (this.stopped) return Promise.reject(new NoteQueueStoppedError());
    if (this.active < this.size) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      this.waiting.push({
        grant: () => resolve(this.releaser()),
        cancel: () => reject(new NoteQueueStoppedError()),
      });
    });
  }

  stop(): void {
    this.stopped = true;
    const cancelled = this.waiting;
    this.waiting = [];
    for (const w of cancelled) w.cancel();
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next === undefined) this.active--;
      else next.grant();
    };
  }
}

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
  enqueue(absPath: string, relPath: string): Promise<UpsertResult>;
  acquire(): Promise<() => void>;
  remove(relPath: string, opts?: DropOptions): Promise<void>;
  readonly counters: PipelineCounters;
  unindexed(): number;
  markStopped(): Promise<void>;
  hydrateCounters(): Promise<void>;
}

export interface BuildPipelineOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly batchWindowMs?: number;
  readonly batchMaxChunks?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly track?: (work: Promise<unknown>) => void;
}

interface QueuedEmbed {
  readonly chunks: readonly Chunk[];
  readonly key: string | undefined;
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
  private flushing: Promise<void> | null = null;
  private readonly lastAlone = new Map<string, number>();
  private attempts = 0;
  private stopped = false;
  private readonly abort = new AbortController();

  constructor(embedder: Embedder, windowMs: number, maxChunks: number) {
    if (!Number.isInteger(maxChunks) || maxChunks < 1) {
      throw new RangeError(`embedding call size must be a positive integer, got ${maxChunks}`);
    }
    this.embedder = embedder;
    this.windowMs = windowMs;
    this.maxChunks = maxChunks;
  }

  submit(chunks: readonly Chunk[], key?: string): Promise<Float32Array[]> {
    if (chunks.length === 0) return Promise.resolve([]);
    if (this.stopped) return Promise.reject(new EmbedderError("embedding stopped"));
    return new Promise<Float32Array[]>((resolve, reject) => {
      this.queue.push({ chunks, key, resolve, reject });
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

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const queued = this.queue;
    this.queue = [];
    this.queuedChunks = 0;
    for (const item of queued) item.reject(new EmbedderError("embedding stopped"));
    this.abort.abort();
    await this.flushing;
  }

  private async embedChecked(chunks: readonly Chunk[]): Promise<Float32Array[]> {
    const vectors = await this.embedder.embed(
      chunks.map((c) => c.embedText),
      this.abort.signal,
    );
    if (vectors.length !== chunks.length) {
      throw new EmbedderError(
        `embedder returned ${vectors.length} vectors for ${chunks.length} texts`,
      );
    }
    return vectors;
  }

  private async embedAll(chunks: readonly Chunk[], into: Float32Array[]): Promise<void> {
    for (let start = 0; start < chunks.length; start += this.maxChunks) {
      if (this.stopped) throw new EmbedderError("embedding stopped");
      into.push(...(await this.embedChecked(chunks.slice(start, start + this.maxChunks))));
    }
  }

  private flush(): Promise<void> {
    if (this.flushing !== null || this.stopped || this.queue.length === 0) return Promise.resolve();
    const batch = this.queue;
    this.queue = [];
    this.queuedChunks = 0;
    const run = this.send(batch).finally(() => {
      this.flushing = null;
      if (!this.stopped && this.queue.length > 0 && this.timer === null) {
        this.armTimer();
      }
    });
    this.flushing = run;
    return run;
  }

  forget(key: string): void {
    this.lastAlone.delete(key);
  }

  private triedAt(item: QueuedEmbed): number {
    return item.key === undefined ? 0 : (this.lastAlone.get(item.key) ?? 0);
  }

  private settleResolved(item: QueuedEmbed, vectors: Float32Array[]): void {
    if (item.key !== undefined) this.lastAlone.delete(item.key);
    item.resolve(vectors);
  }

  private settleAlone(item: QueuedEmbed, error: unknown): void {
    if (item.key !== undefined) this.lastAlone.set(item.key, ++this.attempts);
    item.reject(error);
  }

  private async send(batch: QueuedEmbed[]): Promise<void> {
    const vectors: Float32Array[] = [];
    let failure: { readonly error: unknown } | undefined;
    try {
      await this.embedAll(
        batch.flatMap((item) => item.chunks),
        vectors,
      );
    } catch (e) {
      failure = { error: e };
    }
    const rest: QueuedEmbed[] = [];
    let cursor = 0;
    for (const item of batch) {
      const end = cursor + item.chunks.length;
      if (end <= vectors.length) this.settleResolved(item, vectors.slice(cursor, end));
      else rest.push(item);
      cursor = end;
    }
    if (failure !== undefined) await this.sendAlone(batch.length, rest, failure.error);
  }

  private async sendAlone(sent: number, rest: QueuedEmbed[], e: unknown): Promise<void> {
    if (sent === 1) {
      const [only] = rest;
      if (only !== undefined) this.settleAlone(only, e);
      return;
    }
    let failures = 0;
    let last: unknown = e;
    const order = rest
      .map((item, index) => ({ item, index, at: this.triedAt(item) }))
      .sort((a, b) => a.at - b.at || a.index - b.index)
      .map(({ item }) => item);
    for (const item of order) {
      if (this.stopped) {
        item.reject(new EmbedderError("embedding stopped"));
        continue;
      }
      if (failures >= SINGLE_FAILURE_LIMIT) {
        item.reject(new EmbedSkippedError(last));
        continue;
      }
      try {
        const own: Float32Array[] = [];
        await this.embedAll(item.chunks, own);
        this.settleResolved(item, own);
        failures = 0;
      } catch (one) {
        this.settleAlone(item, one);
        failures++;
        last = one;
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
  const retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
  const retryMaxMs = opts.retryMaxMs ?? RETRY_MAX_MS;

  const counters: PipelineCounters = {
    errors: 0,
    chunks: 0,
    documents: new Set<string>(),
    lastIndexedAt: null,
  };

  const batcher = new EmbedBatcher(deps.embedder, windowMs, maxChunks);
  const notes = new NoteQueue(NOTE_CONCURRENCY);
  const waitingPaths = new Map<string, Promise<UpsertResult>>();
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
    const fresh = await batcher.submit(toEmbed, relPath);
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
      if (stopped) return { indexed: false };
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

  const failed = new Map<string, string>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retrying = false;
  let retryDelayMs = retryBaseMs;

  function scheduleRetry(): void {
    if (stopped || retrying || retryTimer !== null || failed.size === 0) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      const round = retryRound();
      opts.track?.(round);
    }, retryDelayMs);
  }

  async function retryRound(): Promise<void> {
    retrying = true;
    await Promise.all(
      Array.from(failed, ([relPath, absPath]) => enqueue(absPath, relPath).catch(() => undefined)),
    );
    retrying = false;
    retryDelayMs = failed.size === 0 ? retryBaseMs : Math.min(retryDelayMs * 2, retryMaxMs);
    scheduleRetry();
  }

  function enqueue(absPath: string, relPath: string): Promise<UpsertResult> {
    const known = waitingPaths.get(relPath);
    if (known !== undefined) return known;
    const run = (async (): Promise<UpsertResult> => {
      let release: () => void;
      try {
        release = await notes.acquire();
      } catch {
        return { indexed: false };
      } finally {
        waitingPaths.delete(relPath);
      }
      try {
        return await upsert(absPath, relPath);
      } finally {
        release();
      }
    })();
    waitingPaths.set(relPath, run);
    return run;
  }

  function settled<T>(
    relPath: string,
    absPath: string,
    work: Promise<T>,
    clears: (result: T) => boolean = () => true,
  ): Promise<T> {
    return work.then(
      (result) => {
        if (!stopped && clears(result)) {
          failed.delete(relPath);
          batcher.forget(relPath);
        }
        return result;
      },
      (e: unknown) => {
        if (!stopped) {
          failed.set(relPath, absPath);
          scheduleRetry();
        }
        throw e;
      },
    );
  }

  const upsert = (absPath: string, relPath: string): Promise<UpsertResult> =>
    settled(
      relPath,
      absPath,
      runLocked(relPath, lockTails, () => upsertImpl(absPath, relPath)),
    );
  const remove = async (relPath: string, opts: DropOptions = {}): Promise<void> => {
    await settled(
      relPath,
      deps.root === undefined ? relPath : join(deps.root, relPath),
      runLocked(relPath, lockTails, async () => {
        const keep =
          opts.unlessIndexable === true &&
          deps.root !== undefined &&
          (await isIndexablePath(deps.root, relPath));
        if (keep) return false;
        await removeImpl(relPath);
        return true;
      }),
      (dropped) => dropped,
    );
  };

  return {
    upsert,
    enqueue,
    acquire: () => notes.acquire(),
    remove,
    counters,
    unindexed(): number {
      return failed.size;
    },
    markStopped(): Promise<void> {
      stopped = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      notes.stop();
      return batcher.stop();
    },
    async hydrateCounters(): Promise<void> {
      const fps = await deps.store.fingerprints();
      counters.documents = new Set(fps.keys());
      counters.chunks = await deps.store.chunkCount();
    },
  };
}
