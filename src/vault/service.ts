import { createHash } from "node:crypto";
import { VaultNotFoundError } from "../errors.ts";
import type { Indexer } from "../indexer/index.ts";
import type { Logger } from "../log.ts";
import type { GrepWorkerHandle } from "./grepProtocol.ts";
import type { PathOpHooks } from "./hooks.ts";
import type { VaultPath } from "./path.ts";

export interface VaultDescriptor {
  readonly slug: string;
  readonly name: string;
  readonly root: string;
}

export interface VaultServiceDeps {
  vault(slug: string): VaultDescriptor | null;
  readonly indexer: Pick<
    Indexer,
    "reindex" | "drop" | "dropHidden" | "search" | "tags" | "indexedPaths" | "isIndexable"
  >;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly randomUUID?: () => string;
  readonly logger?: Logger;
  readonly hooks?: PathOpHooks;
  readonly linkScope?: (slug: string) => LinkScope | null;
  readonly spawnGrepWorker?: () => GrepWorkerHandle;
}

export interface LinkScope {
  readonly root: string;
  readonly prefix: string;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function monotonicNow(): number {
  return performance.now();
}

export function resolveVault(deps: VaultServiceDeps, slug: string): VaultDescriptor {
  const v = deps.vault(slug);
  if (v === null) throw new VaultNotFoundError(slug);
  return v;
}

export async function tryReindexResult(
  deps: VaultServiceDeps,
  slug: string,
  path: VaultPath,
): Promise<{ ok: boolean; indexed: boolean }> {
  try {
    return { ok: true, indexed: (await deps.indexer.reindex(slug, path)).indexed };
  } catch (e) {
    deps.logger?.warn("indexer.reindex failed; chokidar will reconcile", {
      vault: slug,
      path,
      error: e instanceof Error ? e.message : String(e),
    });
    return { ok: false, indexed: false };
  }
}
