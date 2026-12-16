import type { SyncConfigEnv } from "../config/index.ts";
import { type Backoff, DEFAULT_BACKOFF, runWithBackoff } from "./backoff.ts";
import { NEVER_ABORTED, type OneShotDeps, runOneShot } from "./oneshot.ts";
import { redactingLogger, secretsOf } from "./redact.ts";
import type { SetupVault } from "./setup.ts";

export class SyncConfigPermanentError extends Error {
  readonly attempts: number;
  readonly lastError?: string;
  constructor(attempts: number, vaultName: string, lastExit: number, lastError?: string) {
    const tail = lastError !== undefined ? `: ${lastError}` : "";
    super(
      `sync-config for "${vaultName}" failed permanently after ${attempts} attempts (last exit ${lastExit})${tail}`,
    );
    this.name = "SyncConfigPermanentError";
    this.attempts = attempts;
    if (lastError !== undefined) this.lastError = lastError;
  }
}

export interface SyncConfigDeps extends OneShotDeps {
  readonly sleep: (ms: number) => Promise<void>;
  readonly backoff?: Backoff;
}

export function buildSyncConfigArgs(env: SyncConfigEnv, vaultPath: string): string[] | null {
  const args: string[] = [];
  if (env.fileTypes !== undefined) args.push("--file-types", env.fileTypes);
  if (env.excludedFolders !== undefined) args.push("--excluded-folders", env.excludedFolders);
  if (env.mode !== undefined) args.push("--mode", env.mode);
  if (env.conflictStrategy !== undefined) args.push("--conflict-strategy", env.conflictStrategy);
  if (env.deviceName !== undefined) args.push("--device-name", env.deviceName);
  if (env.configs !== undefined) args.push("--configs", env.configs);
  if (args.length === 0) return null;
  return ["sync-config", "--path", vaultPath, ...args];
}

export async function applyVaultSyncConfig(
  vault: SetupVault,
  configDeps: SyncConfigDeps,
  env: SyncConfigEnv,
): Promise<void> {
  const secrets = secretsOf(vault);
  const deps: SyncConfigDeps = {
    ...configDeps,
    logger: redactingLogger(configDeps.logger, secrets),
  };
  const argv = buildSyncConfigArgs(env, vault.path);
  if (argv === null) {
    deps.logger.info("skipping sync-config (no OB_SYNC_* vars set)", { vault: vault.slug });
    return;
  }

  const backoff = deps.backoff ?? DEFAULT_BACKOFF;

  const result = await runWithBackoff({
    opName: "sync-config",
    vaultSlug: vault.slug,
    attempt: () => runOneShot({ vault: vault.slug, args: argv, secrets }, deps),
    backoff,
    sleep: deps.sleep,
    logger: deps.logger,
    signal: deps.signal ?? NEVER_ABORTED,
    secrets,
  });

  if (result.ok === true || result.ok === "cancelled") return;
  throw new SyncConfigPermanentError(
    backoff.maxAttempts,
    vault.name,
    result.lastExit,
    result.lastError,
  );
}
