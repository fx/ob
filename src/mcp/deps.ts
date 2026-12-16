import type { Indexer } from "../indexer/index.ts";
import type { Logger } from "../log.ts";
import type { Supervisor } from "../obsidian/index.ts";
import type { VaultServiceDeps } from "../vault/service.ts";

export type SweepScheduler = (sweep: () => void, intervalMs: number) => () => void;

export interface McpRoutesDeps extends VaultServiceDeps {
  readonly supervisor: Supervisor;
  readonly indexer: Indexer;
  readonly logger?: Logger;
  readonly randomUUID?: () => string;
  readonly keepAliveMs?: number;
  readonly sweepScheduler?: SweepScheduler;
  readonly sessionClock?: () => number;
}
