import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config, VaultConfig } from "../config/index.ts";
import { buildEmbedder, type Embedder } from "../embeddings/index.ts";
import { assertSafeRelativePath, InvalidPathError } from "../errors.ts";
import type { Logger } from "../log.ts";
import type { VaultPath } from "../vault/path.ts";
import { buildPipeline, type DropOptions, type Pipeline } from "./pipeline.ts";
import {
  applyMmr,
  applyThreshold,
  DEFAULT_LAMBDA,
  DEFAULT_MAX_PER_PATH,
  DEFAULT_THRESHOLD,
} from "./rank.ts";
import { isIndexablePath, scanVault } from "./scanner.ts";
import {
  openVaultStore,
  reconcileStore,
  type SearchHit,
  type SearchMode,
  StoreDimensionMismatchError,
  type VaultStore,
} from "./store.ts";
import { startWatcher, type WatcherHandle } from "./watcher.ts";

export type IndexerState = "starting" | "scanning" | "ready" | "failed";

export interface IndexerStatus {
  readonly slug: string;
  readonly state: IndexerState;
  readonly documents: number;
  readonly chunks: number;
  readonly lastIndexedAt: number | null;
  readonly pending: number;
  readonly errors: number;
  readonly unindexed: number;
  readonly watcherError: string | null;
}

export interface SearchOptions {
  readonly limit?: number;
  readonly filter?: { readonly tag?: string | undefined; readonly pathPrefix?: string | undefined };
  readonly mode?: SearchMode;
  readonly threshold?: number;
  readonly mmrLambda?: number;
  readonly maxPerPath?: number;
}

export interface TagListingOptions {
  readonly pathPrefix?: string;
  readonly limit?: number;
}

export interface TagListing {
  readonly items: { readonly tag: string; readonly count: number }[];
  readonly total: number;
}

export const DEFAULT_TAG_LIMIT = 100;

export interface Indexer {
  status(slug: string): IndexerStatus | null;
  list(): IndexerStatus[];
  search(slug: string, query: string, opts?: SearchOptions): Promise<SearchHit[]>;
  reindex(slug: string, path: VaultPath): Promise<{ indexed: boolean }>;
  drop(slug: string, path: VaultPath, opts?: DropOptions): Promise<void>;
  dropHidden(slug: string, path: VaultPath): Promise<void>;
  tags(slug: string, opts?: TagListingOptions): Promise<TagListing>;
  indexedPaths(slug: string, prefix: string): Promise<string[]>;
  isIndexable(slug: string, path: VaultPath): Promise<boolean>;
  stop(): Promise<void>;
}

export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length) {
    const ca = a.codePointAt(i) as number;
    const cb = b.codePointAt(i) as number;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

export interface IndexerDeps {
  readonly logger: Logger;
  readonly embedder?: Embedder;
  readonly openStore?: (cfg: Config, vault: VaultConfig, dim: number) => Promise<VaultStore>;
  readonly startWatcher?: typeof startWatcher;
  readonly scanVault?: typeof scanVault;
  readonly buildPipeline?: typeof buildPipeline;
  readonly now?: () => number;
  readonly stopTimeoutMs?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
}

export class VaultIndexUnavailableError extends Error {
  constructor(slug: string, reason: string) {
    super(`index of vault ${slug} is unavailable: ${reason}`);
    this.name = "VaultIndexUnavailableError";
  }
}

export interface InFlight {
  track<T>(work: Promise<T>): Promise<T>;
  size(): number;
  drain(): Promise<void>;
}

export function createInFlight(): InFlight {
  const pending = new Set<Promise<unknown>>();
  return {
    track<T>(work: Promise<T>): Promise<T> {
      const settled = work.finally(() => {
        pending.delete(settled);
      });
      pending.add(settled);
      return settled;
    },
    size(): number {
      return pending.size;
    },
    async drain(): Promise<void> {
      while (pending.size > 0) await Promise.allSettled(Array.from(pending));
    },
  };
}

interface LiveVault {
  readonly store: VaultStore;
  readonly pipeline: Pipeline;
  readonly watcher: WatcherHandle;
}

interface VaultRuntime {
  readonly slug: string;
  state: IndexerState;
  pending: number;
  refused: number;
  live: LiveVault | null;
  unavailable: string | null;
  stopping: boolean;
  scanning: boolean;
  readonly inFlight: InFlight;
  readyPromise: Promise<void>;
}

const WARMUP_TEXT = "ob:embedder-dim-warmup";

export const DEFAULT_STOP_TIMEOUT_MS = 10_000;

async function warmEmbedder(embedder: Embedder): Promise<number> {
  if (embedder.dim > 0) return embedder.dim;
  await embedder.embed([WARMUP_TEXT]);
  return embedder.dim;
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function assertHiddenRowPath(path: string): string {
  const isHidden = (seg: string): boolean => seg.startsWith(".") && seg !== "." && seg !== "..";
  if (!path.split(/[/\\]/).some(isHidden)) {
    throw new InvalidPathError(path, "has no hidden segment; use drop");
  }
  assertSafeRelativePath(path.replace(/(^|[/\\])\.(?![/\\]|$)(?!\.(?:[/\\]|$))/g, "$1_"));
  return path;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function sweepUnindexable(
  root: string,
  read: (work: () => Promise<Map<string, unknown>>) => Promise<Map<string, unknown>>,
  store: VaultStore,
  pipeline: Pipeline,
  inFlight: InFlight,
): Promise<void> {
  for (const path of (await read(() => store.fingerprints())).keys()) {
    if (await isIndexablePath(root, path)) continue;
    await inFlight.track(pipeline.upsert(join(root, path), path).catch(() => undefined));
  }
}

async function quietly(work: () => unknown): Promise<void> {
  try {
    await work();
  } catch {}
}

export async function startIndexer(cfg: Config, deps: IndexerDeps): Promise<Indexer> {
  const log = deps.logger;
  const embedder = deps.embedder ?? buildEmbedder(cfg);
  const dim = await warmEmbedder(embedder);
  await reconcileStore({
    dataDir: cfg.dataDir,
    slugs: cfg.vaults.map((v) => v.slug),
    dim,
    model: { provider: cfg.embeddingProvider, model: cfg.embeddingModel },
    logger: log,
  });
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

  const openStore =
    deps.openStore ??
    ((c, v, d): Promise<VaultStore> =>
      openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d, logger: log }));
  const startWatcherImpl = deps.startWatcher ?? startWatcher;
  const scanVaultImpl = deps.scanVault ?? scanVault;
  const buildPipelineImpl = deps.buildPipeline ?? buildPipeline;

  const runtimes = new Map<string, VaultRuntime>();

  const makeUnavailable = (rt: VaultRuntime, e: unknown): void => {
    rt.unavailable = errorMessage(e);
    rt.state = "failed";
    log.error("indexer: vault failed", { vault: rt.slug, error: rt.unavailable });
  };

  const teardown = async (live: LiveVault, inFlight: InFlight): Promise<void> => {
    const embedding = live.pipeline.markStopped();
    await quietly(() => live.watcher.stop());
    await inFlight.drain();
    await embedding;
    await quietly(() => live.store.close());
  };

  const shutdownVault = async (rt: VaultRuntime): Promise<void> => {
    rt.stopping = true;
    const live = rt.live;
    if (live !== null) {
      const embedding = live.pipeline.markStopped();
      await quietly(() => live.watcher.stop());
      await rt.inFlight.drain();
      await embedding;
    }
    if (rt.scanning) await rt.readyPromise;
    await rt.inFlight.drain();
    await quietly(async () => rt.live?.store.close());
  };

  const disable = async (rt: VaultRuntime, e: unknown): Promise<void> => {
    const live = rt.live;
    rt.live = null;
    makeUnavailable(rt, e);
    if (live !== null) await teardown(live, rt.inFlight);
  };

  const startVault = async (vault: VaultConfig, rt: VaultRuntime): Promise<void> => {
    const root = join(cfg.dataDir, "vaults", vault.slug);
    let store: VaultStore;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      store = await openStore(cfg, vault, dim);
    } catch (e) {
      if (e instanceof StoreDimensionMismatchError) throw e;
      makeUnavailable(rt, e);
      return;
    }
    let pipeline: Pipeline | undefined;
    let watcher: WatcherHandle;
    try {
      pipeline = buildPipelineImpl(
        {
          slug: vault.slug,
          root,
          store,
          embedder,
          logger: log,
          ...(deps.now !== undefined ? { now: deps.now } : {}),
        },
        {
          track: (work) => {
            void rt.inFlight.track(work);
          },
          ...(deps.retryBaseMs !== undefined ? { retryBaseMs: deps.retryBaseMs } : {}),
          ...(deps.retryMaxMs !== undefined ? { retryMaxMs: deps.retryMaxMs } : {}),
        },
      );
      const started = pipeline;
      watcher = startWatcherImpl(
        root,
        (ev) => {
          rt.pending++;
          const task = started.enqueue(ev.absPath, ev.relPath);
          void rt.inFlight.track(task.catch(() => undefined)).finally(() => {
            rt.pending = Math.max(0, rt.pending - 1);
          });
        },
        { logger: log, vault: vault.slug },
      );
    } catch (e) {
      await pipeline?.markStopped();
      await quietly(() => store.close());
      makeUnavailable(rt, e);
      return;
    }
    rt.live = { store, pipeline, watcher };
    try {
      await pipeline.hydrateCounters();
    } catch (e) {
      await disable(rt, e);
      return;
    }
    const read = <T>(work: () => Promise<T>): Promise<T> => {
      if (rt.stopping) return Promise.reject(new VaultIndexUnavailableError(rt.slug, "stopping"));
      return rt.inFlight.track(work());
    };
    rt.readyPromise = (async (): Promise<void> => {
      try {
        await watcher.ready();
        if (rt.stopping) return;
        rt.scanning = true;
        rt.state = "scanning";
        await sweepUnindexable(root, read, store, pipeline, rt.inFlight);
        await scanVaultImpl(
          root,
          async (file, _content, _sha) => {
            await rt.inFlight.track(
              pipeline.upsert(file.absPath, file.relPath).catch(() => undefined),
            );
          },
          {
            acquire: () => pipeline.acquire(),
            lookupFingerprint: (relPath) => read(() => store.fingerprint(relPath)),
            onReadError: async (file) => {
              await rt.inFlight.track(
                pipeline.upsert(file.absPath, file.relPath).catch(() => undefined),
              );
            },
          },
        );
        rt.state = "ready";
        await read(async () => store.upkeep?.());
      } catch (e) {
        if (!rt.stopping) await disable(rt, e);
      }
    })();
  };

  try {
    for (const vault of cfg.vaults) {
      const rt: VaultRuntime = {
        slug: vault.slug,
        state: "starting",
        pending: 0,
        refused: 0,
        live: null,
        unavailable: null,
        stopping: false,
        scanning: false,
        inFlight: createInFlight(),
        readyPromise: Promise.resolve(),
      };
      runtimes.set(vault.slug, rt);
      await startVault(vault, rt);
    }
  } catch (e) {
    for (const rt of runtimes.values()) rt.stopping = true;
    await Promise.allSettled(Array.from(runtimes.values(), shutdownVault));
    throw e;
  }

  function snapshot(rt: VaultRuntime): IndexerStatus {
    const live = rt.live;
    if (live === null) {
      return {
        slug: rt.slug,
        state: rt.state,
        documents: 0,
        chunks: 0,
        lastIndexedAt: null,
        pending: 0,
        errors: rt.refused,
        unindexed: 0,
        watcherError: null,
      };
    }
    const counters = live.pipeline.counters;
    return {
      slug: rt.slug,
      state: rt.state,
      documents: counters.documents.size,
      chunks: counters.chunks,
      lastIndexedAt: counters.lastIndexedAt,
      pending: rt.pending,
      errors: counters.errors,
      unindexed: live.pipeline.unindexed(),
      watcherError: live.watcher.lastError()?.message ?? null,
    };
  }

  function withLive<T>(
    slug: string,
    refusal: boolean,
    absent: T,
    work: (live: LiveVault) => Promise<T>,
  ): Promise<T> {
    const rt = runtimes.get(slug);
    if (rt === undefined) return Promise.resolve(absent);
    if (rt.live === null || rt.stopping) {
      if (refusal) rt.refused++;
      const reason = rt.stopping ? "the indexer is stopping" : (rt.unavailable ?? "not started");
      return Promise.reject(new VaultIndexUnavailableError(slug, reason));
    }
    return rt.inFlight.track(work(rt.live));
  }

  function resolveVaultPath(slug: string, relPath: string): { abs: string; rel: string } {
    const safe = assertSafeRelativePath(relPath);
    const root = join(cfg.dataDir, "vaults", slug);
    return { abs: join(root, safe), rel: safe };
  }

  let stopPromise: Promise<void> | undefined;

  const indexer: Indexer = {
    status(slug: string): IndexerStatus | null {
      const rt = runtimes.get(slug);
      return rt === undefined ? null : snapshot(rt);
    },
    list(): IndexerStatus[] {
      return Array.from(runtimes.values(), snapshot);
    },
    search(slug: string, query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
      return withLive(slug, false, [], async (live) => {
        const mode = opts.mode ?? "hybrid";
        let vec: Float32Array | null = null;
        if (mode !== "fts") {
          const [embedded] = await embedder.embed([query]);
          if (embedded === undefined) return [];
          vec = embedded;
        }
        const limit = opts.limit ?? 20;
        const lambda = opts.mmrLambda ?? DEFAULT_LAMBDA;
        const maxPerPath = opts.maxPerPath ?? DEFAULT_MAX_PER_PATH;
        const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
        const topK = Math.max(60, 3 * limit);
        const fused = await live.store.searchHybrid(vec, query, {
          limit,
          mode,
          perArmCandidates: topK,
          ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
        });
        const diversified = applyMmr(fused, { lambda, maxPerPath, topK });
        const filtered = applyThreshold(diversified, threshold);
        return filtered.slice(0, limit);
      });
    },
    reindex(slug: string, path: string): Promise<{ indexed: boolean }> {
      return withLive(slug, true, { indexed: false }, async (live) => {
        const { abs, rel } = resolveVaultPath(slug, path);
        return live.pipeline.upsert(abs, rel);
      });
    },
    drop(slug: string, path: string, opts?: DropOptions): Promise<void> {
      return withLive(slug, true, undefined, async (live) => {
        const { rel } = resolveVaultPath(slug, path);
        await live.pipeline.remove(rel, opts);
      });
    },
    dropHidden(slug: string, path: string): Promise<void> {
      return withLive(slug, true, undefined, async (live) => {
        const rel = assertHiddenRowPath(path);
        await live.pipeline.upsert(join(cfg.dataDir, "vaults", slug, rel), rel);
      });
    },
    tags(slug: string, opts: TagListingOptions = {}): Promise<TagListing> {
      return withLive(slug, false, { items: [], total: 0 }, async (live) => {
        const counts = await live.store.tagCounts(opts.pathPrefix);
        const items = Array.from(counts, ([tag, count]) => ({ tag, count }));
        items.sort((a, b) => b.count - a.count || compareCodePoints(a.tag, b.tag));
        return { items: items.slice(0, opts.limit ?? DEFAULT_TAG_LIMIT), total: items.length };
      });
    },
    indexedPaths(slug: string, prefix: string): Promise<string[]> {
      return withLive(slug, false, [], (live) => live.store.indexedPaths(prefix));
    },
    async isIndexable(slug: string, path: string): Promise<boolean> {
      if (!runtimes.has(slug)) return false;
      return isIndexablePath(join(cfg.dataDir, "vaults", slug), path);
    },
    stop(): Promise<void> {
      if (stopPromise !== undefined) return stopPromise;
      stopPromise = (async () => {
        for (const rt of runtimes.values()) {
          rt.stopping = true;
          void rt.live?.pipeline.markStopped();
        }
        await withTimeout(
          Promise.allSettled(Array.from(runtimes.values(), shutdownVault)),
          stopTimeoutMs,
        );
      })();
      return stopPromise;
    },
  };

  return indexer;
}

export { InvalidPathError } from "../errors.ts";
export type { DropOptions } from "./pipeline.ts";
export type { SearchHit } from "./store.ts";
export {
  EmbeddingModelReadError,
  PipelineVersionMismatchError,
  StoreDimensionMismatchError,
} from "./store.ts";
