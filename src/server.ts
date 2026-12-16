import {
  type Config,
  ConfigError,
  loadConfig,
  unknownSyncVariables,
  withoutEmptyValues,
} from "./config/index.ts";
import { buildHttpService } from "./http/index.ts";
import { type Indexer, StoreDimensionMismatchError, startIndexer } from "./indexer/index.ts";
import { type Logger, createLogger } from "./log.ts";
import { AuthMissingError, type Supervisor, startSupervisor } from "./obsidian/index.ts";

export const SHUTDOWN_TIMEOUT_MS = 10_000;
export const STARTUP_STOP_BUDGET_MS = 9_000;
export const HTTP_IDLE_TIMEOUT_S = 60;
export const HTTP_MAX_REQUEST_BODY_SIZE = Number.MAX_SAFE_INTEGER;

type BunServer = ReturnType<typeof Bun.serve>;

interface RunningServer {
  readonly server: BunServer;
  readonly supervisor: Supervisor;
  readonly indexer: Indexer;
  readonly shutdown: () => Promise<void>;
}

export type ServeImpl = (options: {
  port: number;
  hostname: string;
  idleTimeout: number;
  maxRequestBodySize: number;
  fetch: (req: Request) => Response | Promise<Response>;
}) => BunServer;

export interface StartOptions {
  readonly config: Config;
  readonly supervisor: Supervisor;
  readonly indexer: Indexer;
  readonly logger?: Logger;
  readonly serveImpl?: ServeImpl;
  readonly idleTimeoutS?: number;
  readonly mcpKeepAliveMs?: number;
  readonly shutdownTimeoutMs?: number;
}

export function startServer(opts: StartOptions): RunningServer {
  const log = opts.logger ?? createLogger({ level: opts.config.logLevel });
  const http = buildHttpService({
    supervisor: opts.supervisor,
    indexer: opts.indexer,
    config: opts.config,
    logger: log,
    ...(opts.mcpKeepAliveMs !== undefined && { mcpKeepAliveMs: opts.mcpKeepAliveMs }),
  });
  const serve = opts.serveImpl ?? Bun.serve;

  const server = serve({
    port: opts.config.httpPort,
    hostname: opts.config.httpHost,
    idleTimeout: opts.idleTimeoutS ?? HTTP_IDLE_TIMEOUT_S,
    maxRequestBodySize: HTTP_MAX_REQUEST_BODY_SIZE,
    fetch: http.app.fetch,
  });

  log.info("server listening", {
    host: opts.config.httpHost,
    port: server.port,
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdownTimeoutMs = opts.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) return shutdownPromise;
    log.info("server shutting down");
    const attempt = withTimeout(
      (async (): Promise<void> => {
        const drained = http.close().then(() => server.stop());
        const drainedOrLate = withTimeout(
          drained,
          shutdownTimeoutMs / 2,
          "listener did not drain within half the shutdown timeout",
        ).then(
          () => undefined,
          () => undefined,
        );
        const results = await Promise.allSettled([
          drained,
          opts.supervisor.stop(),
          drainedOrLate.then(() => opts.indexer.stop()),
        ]);
        const errors: unknown[] = [];
        for (const r of results) {
          if (r.status === "rejected") errors.push(r.reason);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors as Error[], "shutdown failures");
        }
      })(),
      shutdownTimeoutMs,
      "shutdown did not resolve within timeout",
    ).then(
      () => {
        log.info("server stopped");
      },
      (e: unknown) => {
        shutdownPromise = undefined;
        const msg = e instanceof Error ? e.message : String(e);
        log.error("server shutdown failed", { error: msg });
        throw e;
      },
    );
    shutdownPromise = attempt;
    return attempt;
  };

  return { server, supervisor: opts.supervisor, indexer: opts.indexer, shutdown };
}

export async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function installSignalHandlers(
  shutdown: () => Promise<void>,
  exit: (code: number) => void = (c) => process.exit(c),
): () => void {
  let firing = false;
  const handler = (signal: NodeJS.Signals): void => {
    if (firing) return;
    firing = true;
    shutdown().then(
      () => exit(0),
      () => exit(1),
    );
    void signal;
  };
  const onTerm = (): void => handler("SIGTERM");
  const onInt = (): void => handler("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  return (): void => {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  };
}

export type StartSupervisorImpl = typeof startSupervisor;
export type StartIndexerImpl = typeof startIndexer;

export interface MainOptions {
  readonly cleanupTimeoutMs?: number;
  readonly startupStopBudgetMs?: number;
}

export async function main(
  rawEnv: Record<string, string | undefined>,
  exit: (code: number) => void,
  loggerOverride?: Logger,
  serveImpl?: ServeImpl,
  startSupervisorImpl: StartSupervisorImpl = startSupervisor,
  startIndexerImpl: StartIndexerImpl = startIndexer,
  opts: MainOptions = {},
): Promise<RunningServer | undefined> {
  const cleanupTimeoutMs = opts.cleanupTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const startupStopBudgetMs = opts.startupStopBudgetMs ?? STARTUP_STOP_BUDGET_MS;
  let env: Record<string, string | undefined>;
  let cfg: Config;
  try {
    env = withoutEmptyValues(rawEnv);
    cfg = loadConfig(env);
  } catch (e) {
    const log = loggerOverride ?? createLogger({ level: "error" });
    if (e instanceof ConfigError) {
      log.error("invalid configuration", { error: e.message });
      exit(e.exitCode);
      return undefined;
    }
    log.error("unexpected configuration error", {
      error: e instanceof Error ? e.message : String(e),
    });
    exit(1);
    return undefined;
  }

  const logger = loggerOverride ?? createLogger({ level: cfg.logLevel });
  for (const variable of unknownSyncVariables(env)) {
    logger.warn("unknown environment variable ignored", { variable });
  }

  const startup = new AbortController();
  let signalAt = 0;
  let running: RunningServer | undefined;
  let stoppedDuringStartup!: () => void;
  const startupStopped = new Promise<void>((resolve) => {
    stoppedDuringStartup = resolve;
  });
  const disposeSignals = installSignalHandlers((): Promise<void> => {
    if (running !== undefined) return running.shutdown();
    signalAt = performance.now();
    startup.abort();
    return startupStopped;
  }, exit);
  const aborted = new Promise<"aborted">((resolve) => {
    startup.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const fail = (code: number): undefined => {
    disposeSignals();
    if (startup.signal.aborted) {
      logger.info("stopped during startup");
      stoppedDuringStartup();
      return undefined;
    }
    exit(code);
    return undefined;
  };
  const cleanup = async (stops: Promise<unknown>[]): Promise<void> => {
    const cleanupEnds = performance.now() + cleanupTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let arm!: () => void;
    const expired = new Promise<void>((resolve) => {
      arm = (): void => {
        clearTimeout(timer);
        const ends = startup.signal.aborted
          ? Math.min(cleanupEnds, signalAt + startupStopBudgetMs)
          : cleanupEnds;
        timer = setTimeout(resolve, Math.max(0, ends - performance.now()));
      };
    });
    arm();
    startup.signal.addEventListener("abort", arm, { once: true });
    try {
      await Promise.race([Promise.allSettled(stops), expired]);
    } finally {
      clearTimeout(timer);
      startup.signal.removeEventListener("abort", arm);
    }
  };

  const supDeps: Parameters<typeof startSupervisor>[1] = { logger, signal: startup.signal };
  if (env.XDG_CONFIG_HOME !== undefined) {
    (supDeps as { xdgConfigHome?: string }).xdgConfigHome = env.XDG_CONFIG_HOME;
  }
  if (env.HOME !== undefined) {
    (supDeps as { homeDir?: string }).homeDir = env.HOME;
  }
  const supervisorStart = (async (): Promise<Supervisor> => startSupervisorImpl(cfg, supDeps))();
  const supervisorStarted = await Promise.race([
    supervisorStart.then(
      (supervisor) => ({ supervisor }),
      (error: unknown) => ({ error }),
    ),
    aborted,
  ]);
  if (supervisorStarted === "aborted" || startup.signal.aborted) {
    await cleanup([supervisorStart.then((sup) => sup.stop()).catch(() => undefined)]);
    return fail(0);
  }
  if ("error" in supervisorStarted) {
    const e = supervisorStarted.error;
    if (e instanceof AuthMissingError) {
      logger.error("auth bootstrap failed", { error: e.message });
      return fail(e.exitCode);
    }
    logger.error("supervisor failed to start", {
      error: e instanceof Error ? e.message : String(e),
    });
    return fail(1);
  }
  const supervisor = supervisorStarted.supervisor;

  const indexerStart = startIndexerImpl(cfg, { logger });
  const started = await Promise.race([
    indexerStart.then(
      (indexer) => ({ indexer }),
      (error: unknown) => ({ error }),
    ),
    aborted,
  ]);
  if (started === "aborted" || startup.signal.aborted) {
    const supervisorStopped = supervisor.stop();
    const indexerStopped = indexerStart.then((idx) => idx.stop()).catch(() => undefined);
    await cleanup([supervisorStopped, indexerStopped]);
    return fail(0);
  }
  if ("error" in started) {
    const e = started.error;
    if (e instanceof StoreDimensionMismatchError) {
      logger.error("indexer dimension mismatch", {
        error: e.message,
        tableDim: e.tableDim,
        providerDim: e.providerDim,
      });
      await cleanup([supervisor.stop()]);
      return fail(78);
    }
    logger.error("indexer failed to start", {
      error: e instanceof Error ? e.message : String(e),
    });
    await cleanup([supervisor.stop()]);
    return fail(1);
  }
  const indexer = started.indexer;

  try {
    const startOpts: StartOptions =
      serveImpl !== undefined
        ? { config: cfg, supervisor, indexer, logger, serveImpl }
        : { config: cfg, supervisor, indexer, logger };
    running = startServer(startOpts);
  } catch (e) {
    logger.error("failed to start http listener", {
      error: e instanceof Error ? e.message : String(e),
    });
    await cleanup([supervisor.stop(), indexer.stop()]);
    return fail(1);
  }
  return running;
}

export const cliExit = (code: number): never => process.exit(code);

const isCliEntry: boolean = import.meta.main;
if (isCliEntry) await main(process.env, cliExit);
