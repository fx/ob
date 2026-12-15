import type { SyncHealthConfig, SyncWatchdogConfig } from "../../src/config/index.ts";
import type { VaultStatus } from "../../src/obsidian/index.ts";
import {
  DISABLED_SYNC_WATCHDOG,
  EMPTY_WATCHDOG_MEMORY,
  watchdogSnapshot,
} from "../../src/obsidian/watchdog.ts";

export const TEST_WATCHDOG_OFF: SyncWatchdogConfig = DISABLED_SYNC_WATCHDOG;

export const TEST_SYNC_HEALTH: SyncHealthConfig = {
  maxCrashes: 10,
  maxStallKills: 0,
  healthzFailureThreshold: 3,
};

const OFF = watchdogSnapshot(DISABLED_SYNC_WATCHDOG, EMPTY_WATCHDOG_MEMORY, false);

export function makeVaultStatus(over: Partial<VaultStatus> & { slug: string }): VaultStatus {
  return {
    name: over.slug,
    state: "running",
    pid: 1,
    restarts: 0,
    consecutiveFailures: 0,
    lastError: null,
    lastSyncActivityAt: OFF.lastSyncActivityAt,
    watchdog: OFF.watchdog,
    ...over,
  };
}
