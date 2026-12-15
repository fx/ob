import type { Indexer } from "../../indexer/index.ts";
import type { Supervisor } from "../../obsidian/index.ts";
import type { VaultServiceDeps } from "../../vault/files.ts";

export interface RouteDeps extends VaultServiceDeps {
  readonly supervisor: Supervisor;
  readonly indexer: Indexer;
}
