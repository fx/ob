import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config, VaultConfig } from "../config/index.ts";
import { type Embedder, buildEmbedder } from "../embeddings/index.ts";
import { InvalidPathError, assertSafeRelativePath } from "../errors.ts";
import type { Logger } from "../log.ts";
import type { VaultPath } from "../vault/path.ts";
import { type DropOptions, type Pipeline, buildPipeline } from "./pipeline.ts";
import {
  DEFAULT_LAMBDA,
  DEFAULT_MAX_PER_PATH,
  DEFAULT_THRESHOLD,
  applyMmr,
  applyThreshold,
} from "./rank.ts";
import { isIndexablePath, scanVault } from "./scanner.ts";
import {
  type SearchHit,
  type SearchMode,
  StoreDimensionMismatchError,
  type VaultStore,
  openVaultStore,
  reconcileStore,
} from "./store.ts";
import { type WatcherHandle, startWatcher } from "./watcher.ts";

export type IndexerState = "starting" | "scanning" | "ready" | "failed";

export interface IndexerStatus {
  readonly slug: string;
  readonly state: IndexerState;
  readonly documents: number;
  readonly chunks: number;
  readonly lastIndexedAt: number | null;
  readonly pending: number;
  readonly errors: number;
}

export interface SearchOptions {
  readonly limit?: number;
  readonly filter?: { readonly tag?: string; readonly pathPrefix?: string };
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
}

interface VaultProgress {
  state: IndexerState;
  pending: number;
}

interface VaultRuntime {
  readonly slug: string;
  readonly progress: VaultProgress;
  readonly store: VaultStore;
  readonly pipeline: Pipeline;
  readonly watcher: WatcherHandle;
  readonly inFlight: Set<Promise<unknown>>;
  readonly readyPromise: Promise<void>;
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

async function sweepUnindexable(
  root: string,
  store: VaultStore,
  pipeline: Pipeline,
  track: (p: Promise<unknown>) => Promise<unknown>,
  log: Logger,
  slug: string,
): Promise<void> {
  let paths: Iterable<string>;
  try {
    paths = (await store.fingerprints()).keys();
  } catch (e) {
    log.warn("indexer: startup sweep could not list indexed paths", {
      vault: slug,
      error: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  for (const path of paths) {
    if (await isIndexablePath(root, path)) continue;
    await track(pipeline.upsert(join(root, path), path).catch(() => undefined));
  }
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
  const started: VaultRuntime[] = [];

  const teardownAll = async (): Promise<void> => {
    await Promise.allSettled(
      started.map(async (rt) => {
        rt.pipeline.markStopped();
        await rt.watcher.stop().catch(() => undefined);
        await Promise.allSettled(Array.from(rt.inFlight));
        try {
          await rt.store.close();
        } catch {}
      }),
    );
  };

  try {
    for (const vault of cfg.vaults) {
      const root = join(cfg.dataDir, "vaults", vault.slug);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const store = await openStore(cfg, vault, dim);
      const pipeline = buildPipelineImpl({
        slug: vault.slug,
        root,
        store,
        embedder,
        logger: log,
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      });

      const inFlight = new Set<Promise<unknown>>();

      const trackInFlight = (p: Promise<unknown>): Promise<unknown> => {
        inFlight.add(p);
        const settled = p.finally(() => {
          inFlight.delete(settled);
        });
        return settled;
      };

      const progress: VaultProgress = { state: "starting", pending: 0 };

      const watcher = startWatcherImpl(
        root,
        (ev) => {
          progress.pending++;
          const task = pipeline.upsert(ev.absPath, ev.relPath);
          trackInFlight(task.catch(() => undefined)).finally(() => {
            progress.pending = Math.max(0, progress.pending - 1);
          });
        },
        { logger: log },
      );

      await pipeline.hydrateCounters();

      const readyPromise = (async (): Promise<void> => {
        try {
          await watcher.ready();
          progress.state = "scanning";
          await sweepUnindexable(root, store, pipeline, trackInFlight, log, vault.slug);
          await scanVaultImpl(
            root,
            async (file, _content, _sha) => {
              await trackInFlight(
                pipeline.upsert(file.absPath, file.relPath).catch(() => undefined),
              );
            },
            {
              lookupFingerprint: (relPath) => store.fingerprint(relPath),
            },
          );
          progress.state = "ready";
          await store.upkeep?.();
        } catch (e) {
          progress.state = "failed";
          log.error("indexer: scan failed", {
            vault: vault.slug,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      })();
      const runtime: VaultRuntime = {
        slug: vault.slug,
        progress,
        store,
        pipeline,
        watcher,
        inFlight,
        readyPromise,
      };
      runtimes.set(vault.slug, runtime);
      started.push(runtime);
    }
  } catch (e) {
    await teardownAll();
    throw e;
  }

  function snapshot(rt: VaultRuntime): IndexerStatus {
    return {
      slug: rt.slug,
      state: rt.progress.state,
      documents: rt.pipeline.counters.documents.size,
      chunks: rt.pipeline.counters.chunks,
      lastIndexedAt: rt.pipeline.counters.lastIndexedAt,
      pending: rt.progress.pending,
      errors: rt.pipeline.counters.errors,
    };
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
    async search(slug: string, query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
      const rt = runtimes.get(slug);
      if (rt === undefined) return [];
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
      const fused = await rt.store.searchHybrid(vec, query, {
        limit,
        mode,
        perArmCandidates: topK,
        ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
      });
      const diversified = applyMmr(fused, { lambda, maxPerPath, topK });
      const filtered = applyThreshold(diversified, threshold);
      return filtered.slice(0, limit);
    },
    async reindex(slug: string, path: string): Promise<{ indexed: boolean }> {
      const rt = runtimes.get(slug);
      if (rt === undefined) return { indexed: false };
      const { abs, rel } = resolveVaultPath(slug, path);
      return rt.pipeline.upsert(abs, rel);
    },
    async drop(slug: string, path: string, opts?: DropOptions): Promise<void> {
      const rt = runtimes.get(slug);
      if (rt === undefined) return;
      const { rel } = resolveVaultPath(slug, path);
      await rt.pipeline.remove(rel, opts);
    },
    async dropHidden(slug: string, path: string): Promise<void> {
      const rt = runtimes.get(slug);
      if (rt === undefined) return;
      const rel = assertHiddenRowPath(path);
      await rt.pipeline.upsert(join(cfg.dataDir, "vaults", slug, rel), rel);
    },
    async tags(slug: string, opts: TagListingOptions = {}): Promise<TagListing> {
      const rt = runtimes.get(slug);
      if (rt === undefined) return { items: [], total: 0 };
      const counts = await rt.store.tagCounts(opts.pathPrefix);
      const items = Array.from(counts, ([tag, count]) => ({ tag, count }));
      items.sort((a, b) => b.count - a.count || compareCodePoints(a.tag, b.tag));
      return { items: items.slice(0, opts.limit ?? DEFAULT_TAG_LIMIT), total: items.length };
    },
    async indexedPaths(slug: string, prefix: string): Promise<string[]> {
      const rt = runtimes.get(slug);
      if (rt === undefined) return [];
      return rt.store.indexedPaths(prefix);
    },
    async isIndexable(slug: string, path: string): Promise<boolean> {
      if (!runtimes.has(slug)) return false;
      return isIndexablePath(join(cfg.dataDir, "vaults", slug), path);
    },
    stop(): Promise<void> {
      if (stopPromise !== undefined) return stopPromise;
      stopPromise = (async () => {
        for (const rt of runtimes.values()) rt.pipeline.markStopped();
        await withTimeout(
          Promise.allSettled(
            Array.from(runtimes.values(), async (rt) => {
              await rt.watcher.stop();
              await Promise.allSettled(Array.from(rt.inFlight));
              await rt.readyPromise;
              await rt.store.close();
            }),
          ),
          stopTimeoutMs,
        );
      })();
      return stopPromise;
    },
  };

  return indexer;
}

export type { DropOptions } from "./pipeline.ts";
export type { SearchHit } from "./store.ts";
export {
  EmbeddingModelReadError,
  PipelineVersionMismatchError,
  StoreDimensionMismatchError,
} from "./store.ts";
export { InvalidPathError } from "../errors.ts";
