import { type Backoff, DEFAULT_BACKOFF, runWithBackoff } from "./backoff.ts";
import { NEVER_ABORTED, type OneShotDeps, runOneShot } from "./oneshot.ts";
import { redact, redactingLogger, secretsOf } from "./redact.ts";
import { checkSetupStatus } from "./status.ts";

export { DEFAULT_BACKOFF, backoffDelay } from "./backoff.ts";
export type { Backoff } from "./backoff.ts";
export type SetupBackoff = Backoff;

export class SetupTransientError extends Error {
  readonly attempt: number;
  readonly exitCode: number;
  constructor(attempt: number, exitCode: number, vaultName: string) {
    super(`sync-setup for "${vaultName}" failed on attempt ${attempt} with exit ${exitCode}`);
    this.name = "SetupTransientError";
    this.attempt = attempt;
    this.exitCode = exitCode;
  }
}

export class SetupPermanentError extends Error {
  readonly attempts: number;
  readonly lastError?: string;
  constructor(attempts: number, vaultName: string, lastExit: number, lastError?: string) {
    const tail = lastError !== undefined ? `: ${lastError}` : "";
    super(
      `sync-setup for "${vaultName}" failed permanently after ${attempts} attempts (last exit ${lastExit})${tail}`,
    );
    this.name = "SetupPermanentError";
    this.attempts = attempts;
    if (lastError !== undefined) this.lastError = lastError;
  }
}

export interface SetupVault {
  readonly name: string;
  readonly slug: string;
  readonly path: string;
  readonly e2eePassword?: string;
}

export interface SetupDeps extends OneShotDeps {
  readonly sleep: (ms: number) => Promise<void>;
  readonly backoff?: Backoff;
}

function setupArgs(vault: SetupVault): string[] {
  const args = ["sync-setup", "--vault", vault.name, "--path", vault.path];
  if (vault.e2eePassword !== undefined) {
    args.push("--password", vault.e2eePassword);
  }
  return args;
}

async function probeStatus(
  vault: SetupVault,
  deps: SetupDeps,
  secrets: readonly string[],
): Promise<"configured" | "not-configured"> {
  try {
    return await checkSetupStatus({ vault: vault.slug, path: vault.path, secrets }, deps);
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e), secrets);
    deps.logger.warn("sync-status threw — treating as transient launch failure", {
      vault: vault.slug,
      error: msg,
    });
    return "not-configured";
  }
}

export async function ensureVaultSetup(vault: SetupVault, setupDeps: SetupDeps): Promise<void> {
  if (setupDeps.signal?.aborted === true) return;
  const secrets = secretsOf(vault);
  const deps: SetupDeps = { ...setupDeps, logger: redactingLogger(setupDeps.logger, secrets) };
  const backoff = deps.backoff ?? DEFAULT_BACKOFF;

  const status = await probeStatus(vault, deps, secrets);
  if (status === "configured") {
    deps.logger.info("vault already configured", { vault: vault.slug });
    return;
  }

  const result = await runWithBackoff({
    opName: "sync-setup",
    vaultSlug: vault.slug,
    attempt: () => runOneShot({ vault: vault.slug, args: setupArgs(vault), secrets }, deps),
    backoff,
    sleep: deps.sleep,
    logger: deps.logger,
    signal: deps.signal ?? NEVER_ABORTED,
    secrets,
  });

  if (result.ok === true || result.ok === "cancelled") return;
  throw new SetupPermanentError(backoff.maxAttempts, vault.name, result.lastExit, result.lastError);
}
