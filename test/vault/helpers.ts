import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  SearchHit,
  SearchOptions,
  TagListing,
  TagListingOptions,
} from "../../src/indexer/index.ts";
import { isIndexablePath } from "../../src/indexer/scanner.ts";
import type { LogFields, Logger } from "../../src/log.ts";
import type { GrepWorkerHandle, WorkerMessage } from "../../src/vault/grepProtocol.ts";
import { type ScanHooks, scan } from "../../src/vault/grepWorker.ts";
import { guardContext } from "../../src/vault/guarded.ts";
import type { GuardContext, PathOpHooks } from "../../src/vault/hooks.ts";
import type { VaultDescriptor, VaultServiceDeps } from "../../src/vault/service.ts";
import { tempDir } from "../helpers/tmp.ts";

export interface FakeIndexerCalls {
  readonly reindex: { slug: string; path: string }[];
  readonly drop: { slug: string; path: string }[];
  readonly search: { slug: string; query: string; opts?: SearchOptions }[];
  readonly tags: { slug: string; opts: TagListingOptions | undefined }[];
  readonly indexedPaths: { slug: string; prefix: string }[];
  readonly isIndexable: { slug: string; path: string }[];
}

export interface LogCall {
  readonly msg: string;
  readonly fields?: LogFields;
}

export interface CapturedLogs {
  readonly trace: LogCall[];
  readonly debug: LogCall[];
  readonly info: LogCall[];
  readonly warn: LogCall[];
  readonly error: LogCall[];
}

export interface VaultFixture {
  readonly deps: VaultServiceDeps;
  readonly root: string;
  readonly slug: string;
  readonly calls: FakeIndexerCalls;
  readonly logCalls: CapturedLogs;
  setHits(hits: SearchHit[]): void;
  setTags(listing: TagListing): void;
  failNextReindex(error: unknown): void;
  failNextDrop(error: unknown): void;
  failNextIndexedPaths(error: unknown): void;
  readonly indexed: Set<string>;
  readonly events: string[];
}

export function makeVaultFixture(): VaultFixture {
  const dir = tempDir("vault");
  const slug = "v";
  const root = join(dir, "vaults", slug);
  mkdirSync(root, { recursive: true });

  const calls: FakeIndexerCalls = {
    reindex: [],
    drop: [],
    search: [],
    tags: [],
    indexedPaths: [],
    isIndexable: [],
  };
  const indexed = new Set<string>();
  const events: string[] = [];
  let nextIndexedPathsError: unknown = null;
  let indexedPathsErrorPending = false;
  let nextHits: SearchHit[] = [];
  let nextTags: TagListing = { items: [], total: 0 };
  let nextReindexError: unknown = null;
  let reindexErrorPending = false;
  let nextDropError: unknown = null;
  let dropErrorPending = false;

  const logCalls: CapturedLogs = {
    trace: [],
    debug: [],
    info: [],
    warn: [],
    error: [],
  };
  const make = (bucket: LogCall[]) => (msg: string, fields?: LogFields) => {
    bucket.push(fields !== undefined ? { msg, fields } : { msg });
  };
  const logger: Logger = {
    trace: make(logCalls.trace),
    debug: make(logCalls.debug),
    info: make(logCalls.info),
    warn: make(logCalls.warn),
    error: make(logCalls.error),
  };

  const descriptor: VaultDescriptor = { slug, name: slug, root };

  const deps: VaultServiceDeps = {
    vault: (s): VaultDescriptor | null => (s === slug ? descriptor : null),
    indexer: {
      reindex: async (s, p): Promise<{ indexed: boolean }> => {
        calls.reindex.push({ slug: s, path: p });
        events.push(`reindex:${p}`);
        if (reindexErrorPending) {
          const e = nextReindexError;
          reindexErrorPending = false;
          nextReindexError = null;
          throw e;
        }
        if (await isIndexablePath(root, p)) {
          indexed.add(p);
          return { indexed: true };
        }
        indexed.delete(p);
        return { indexed: false };
      },
      drop: async (s, p, opts): Promise<void> => {
        if (opts?.unlessIndexable === true) {
          calls.isIndexable.push({ slug: s, path: p });
          events.push(`isIndexable:${p}`);
          if (await isIndexablePath(root, p)) return;
        }
        calls.drop.push({ slug: s, path: p });
        events.push(`drop:${p}`);
        if (dropErrorPending) {
          const e = nextDropError;
          dropErrorPending = false;
          nextDropError = null;
          throw e;
        }
        indexed.delete(p);
      },
      dropHidden: async (s, p): Promise<void> => {
        calls.drop.push({ slug: s, path: p });
        events.push(`dropHidden:${p}`);
        indexed.delete(p);
      },
      indexedPaths: async (s, prefix): Promise<string[]> => {
        calls.indexedPaths.push({ slug: s, prefix });
        events.push(`indexedPaths:${prefix}`);
        if (indexedPathsErrorPending) {
          const e = nextIndexedPathsError;
          indexedPathsErrorPending = false;
          nextIndexedPathsError = null;
          throw e;
        }
        return [...indexed].filter((p) => p.startsWith(prefix)).sort();
      },
      isIndexable: async (s, p): Promise<boolean> => {
        calls.isIndexable.push({ slug: s, path: p });
        events.push(`isIndexable:${p}`);
        return isIndexablePath(root, p);
      },
      search: async (s, q, opts): Promise<SearchHit[]> => {
        calls.search.push(opts === undefined ? { slug: s, query: q } : { slug: s, query: q, opts });
        return nextHits;
      },
      tags: async (s, opts): Promise<TagListing> => {
        calls.tags.push({ slug: s, opts });
        return nextTags;
      },
    },
    logger,
  };

  return {
    deps,
    root,
    slug,
    calls,
    logCalls,
    setHits(hits): void {
      nextHits = hits;
    },
    setTags(listing): void {
      nextTags = listing;
    },
    failNextReindex(err): void {
      nextReindexError = err;
      reindexErrorPending = true;
    },
    failNextDrop(err): void {
      nextDropError = err;
      dropErrorPending = true;
    },
    failNextIndexedPaths(err): void {
      nextIndexedPathsError = err;
      indexedPathsErrorPending = true;
    },
    indexed,
    events,
  };
}

export function guardAt(root: string, hooks?: PathOpHooks): GuardContext {
  const descriptor: VaultDescriptor = { slug: "g", name: "g", root };
  const deps: VaultServiceDeps = {
    vault: (s) => (s === "g" ? descriptor : null),
    indexer: makeVaultFixture().deps.indexer,
    ...(hooks !== undefined ? { hooks } : {}),
  };
  return guardContext(deps, "g");
}

export function permissionDenied(path: string, syscall = "open"): NodeJS.ErrnoException {
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), {
    code: "EACCES",
    errno: -13,
    syscall,
    path,
  });
}

export function inProcessGrep(hooks: ScanHooks): () => GrepWorkerHandle {
  return () => {
    let deliver = (_m: WorkerMessage): void => {};
    let exit = (): void => {};
    let stopped = false;
    return {
      exited: new Promise<void>((r) => {
        exit = r;
      }),
      onMessage: (cb) => {
        deliver = cb;
      },
      onError: () => {},
      terminate: () => {
        stopped = true;
        exit();
      },
      start: (params) => {
        const post = (m: WorkerMessage): void => {
          if (!stopped) deliver(m);
        };
        scan(params, post, hooks).catch((e: unknown) => {
          post({ type: "error", message: (e as Error).message });
        });
      },
    };
  };
}
