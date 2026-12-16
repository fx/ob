import type { Indexer, IndexerStatus } from "../indexer/index.ts";
import type { Supervisor, VaultStatus } from "../obsidian/index.ts";

export interface VaultSummary {
  readonly slug: string;
  readonly name: string;
  readonly sync: VaultStatus;
  readonly indexer: IndexerStatus;
}

export interface StatusDeps {
  readonly supervisor: Supervisor;
  readonly indexer: Pick<Indexer, "list" | "status">;
}

export function startingIndexerStatus(slug: string): IndexerStatus {
  return {
    slug,
    state: "starting",
    documents: 0,
    chunks: 0,
    lastIndexedAt: null,
    pending: 0,
    errors: 0,
    unindexed: 0,
    watcherError: null,
  };
}

export function listVaults(deps: StatusDeps): VaultSummary[] {
  const supStatuses = deps.supervisor.list();
  const idxStatuses = deps.indexer.list();
  const idxBySlug = new Map<string, IndexerStatus>();
  for (const i of idxStatuses) idxBySlug.set(i.slug, i);
  return supStatuses.map((sync) => ({
    slug: sync.slug,
    name: sync.name,
    sync,
    indexer: idxBySlug.get(sync.slug) ?? startingIndexerStatus(sync.slug),
  }));
}

export function vaultStatus(deps: StatusDeps, slug: string): VaultSummary | null {
  const sync = deps.supervisor.get(slug);
  if (sync === null) return null;
  const indexer = deps.indexer.status(slug) ?? startingIndexerStatus(slug);
  return { slug: sync.slug, name: sync.name, sync, indexer };
}
