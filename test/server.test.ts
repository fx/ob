import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Config } from "../src/config/index.ts";
import type { Indexer, IndexerStatus, SearchHit } from "../src/indexer/index.ts";
import { type Logger, createLogger } from "../src/log.ts";
import {
  AuthMissingError,
  type Supervisor,
  type VaultStatus,
  startSupervisor,
} from "../src/obsidian/index.ts";
import {
  HTTP_IDLE_TIMEOUT_S,
  SHUTDOWN_TIMEOUT_MS,
  STARTUP_STOP_BUDGET_MS,
  type ServeImpl,
  cliExit,
  installSignalHandlers,
  main,
  startServer,
  withTimeout,
} from "../src/server.ts";
import { createFakeSpawner } from "./helpers/fakeSpawner.ts";
import { createScriptedOb, processAlive } from "./helpers/scriptedOb.ts";
import { tempDir } from "./helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF, makeVaultStatus } from "./helpers/vaultStatus.ts";

const TOKEN = "tk";
const VAULTS = '[{"name":"v"}]';

function silentLogger(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function fakeSupervisor(
  statuses: VaultStatus[] = [],
  stop: () => Promise<void> = async () => undefined,
): Supervisor {
  return {
    list: () => statuses.slice(),
    get: (slug) => statuses.find((s) => s.slug === slug) ?? null,
    stop,
  };
}

function fakeIndexer(
  statuses: IndexerStatus[] = [],
  stop: () => Promise<void> = async () => undefined,
): Indexer {
  return {
    list: () => statuses.slice(),
    status: (slug) => statuses.find((s) => s.slug === slug) ?? null,
    search: async (): Promise<SearchHit[]> => [],
    reindex: async () => ({ indexed: false }),
    drop: async () => undefined,
    tags: async () => ({ items: [], total: 0 }),
    indexedPaths: async () => [],
    isIndexable: async () => false,
    dropHidden: async () => undefined,
    stop,
  };
}

function readyIndexer(slugs: string[] = ["v"]): Indexer {
  return fakeIndexer(
    slugs.map(
      (slug): IndexerStatus => ({
        slug,
        state: "ready",
        documents: 0,
        chunks: 0,
        lastIndexedAt: null,
        pending: 0,
        errors: 0,
        unindexed: 0,
        watcherError: null,
      }),
    ),
  );
}

function tmpEnv(): Record<string, string> {
  const dir = tempDir("server-test");
  return { XDG_CONFIG_HOME: dir, HOME: dir };
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  const cfg: Config = {
    obsidianAuthToken: TOKEN,
    vaults: [{ name: "v", slug: "v" }],
    dataDir: "/tmp/ob-test",
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "Xenova/all-MiniLM-L6-v2",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
    ...overrides,
  };
  return cfg;
}

describe("startServer", () => {
  test("listens, /healthz responds 200, shutdown resolves", async () => {
    const running = startServer({
      config: baseConfig(),
      supervisor: fakeSupervisor(),
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    try {
      const url = `http://${running.server.hostname}:${running.server.port}/healthz`;
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(running.server.pendingRequests).toBe(0);
    } finally {
      await running.shutdown();
    }
  });

  test("shutdown is idempotent", async () => {
    const running = startServer({
      config: baseConfig(),
      supervisor: fakeSupervisor(),
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    const a = running.shutdown();
    const b = running.shutdown();
    expect(a).toBe(b);
    await a;
  });

  test("uses default logger when none supplied", async () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    const lines: string[] = [];
    process.stdout.write = ((chunk: string) => {
      lines.push(String(chunk));
      return true;
    }) as unknown as typeof process.stdout.write;
    try {
      const running = startServer({
        config: baseConfig({ logLevel: "info" }),
        supervisor: fakeSupervisor(),
        indexer: readyIndexer(),
      });
      await running.shutdown();
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(lines.some((l) => l.includes('"server listening"'))).toBe(true);
  });

  test("uses injected serveImpl when provided", async () => {
    let observed: { port: number; hostname: string; idleTimeout: number } | undefined;
    const stubServer = {
      port: 12345,
      hostname: "stub-host",
      pendingRequests: 0,
      stop: async () => undefined,
    };
    const injected: ServeImpl = (options) => {
      observed = {
        port: options.port,
        hostname: options.hostname,
        idleTimeout: options.idleTimeout,
      };
      return stubServer as unknown as ReturnType<typeof Bun.serve>;
    };
    const running = startServer({
      config: baseConfig({ httpPort: 9999, httpHost: "test-host" }),
      supervisor: fakeSupervisor(),
      indexer: readyIndexer(),
      logger: silentLogger(),
      serveImpl: injected,
    });
    expect(observed).toEqual({
      port: 9999,
      hostname: "test-host",
      idleTimeout: HTTP_IDLE_TIMEOUT_S,
    });
    expect(running.server).toBe(stubServer as unknown as ReturnType<typeof Bun.serve>);
    await running.shutdown();
  });

  test("propagates synchronous throw from underlying serve impl", () => {
    const throwingServe: ServeImpl = () => {
      throw new Error("listen failed");
    };
    expect(() =>
      startServer({
        config: baseConfig(),
        supervisor: fakeSupervisor(),
        indexer: readyIndexer(),
        logger: silentLogger(),
        serveImpl: throwingServe,
      }),
    ).toThrow(/listen failed/);
  });
});

describe("withTimeout", () => {
  test("resolves with promise value when fast", async () => {
    const v = await withTimeout(Promise.resolve(42), 1000, "nope");
    expect(v).toBe(42);
  });

  test("rejects with provided message when slow", async () => {
    const slow = new Promise<number>((resolve) => setTimeout(() => resolve(1), 50));
    let err: unknown;
    try {
      await withTimeout(slow, 5, "timed out");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("timed out");
  });

  test("re-throws underlying rejection", async () => {
    const failing = Promise.reject(new Error("inner"));
    let err: unknown;
    try {
      await withTimeout(failing, 1000, "should not surface");
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toBe("inner");
  });

  test("SHUTDOWN_TIMEOUT_MS is exported as 10s", () => {
    expect(SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });
});

describe("installSignalHandlers", () => {
  function deferred<T>(): {
    promise: Promise<T>;
    resolve: (v: T) => void;
  } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  test("invokes shutdown and exits 0 on SIGTERM, then ignores second signal", async () => {
    let calls = 0;
    const shutdownGate = deferred<void>();
    const shutdown = async (): Promise<void> => {
      calls++;
      await shutdownGate.promise;
    };
    const exitGate = deferred<number>();
    const dispose = installSignalHandlers(shutdown, (c) => {
      exitGate.resolve(c);
    });
    try {
      process.emit("SIGTERM");
      process.emit("SIGTERM");
      shutdownGate.resolve();
      const exitCode = await exitGate.promise;
      expect(calls).toBe(1);
      expect(exitCode).toBe(0);
    } finally {
      dispose();
    }
  });

  test("invokes shutdown on SIGINT", async () => {
    let called = false;
    const shutdown = async (): Promise<void> => {
      called = true;
    };
    const exitGate = deferred<number>();
    const dispose = installSignalHandlers(shutdown, (c) => {
      exitGate.resolve(c);
    });
    try {
      process.emit("SIGINT");
      const exitCode = await exitGate.promise;
      expect(called).toBe(true);
      expect(exitCode).toBe(0);
    } finally {
      dispose();
    }
  });

  test("exits 1 when shutdown rejects", async () => {
    const shutdown = (): Promise<void> => Promise.reject(new Error("bad"));
    const exitGate = deferred<number>();
    const dispose = installSignalHandlers(shutdown, (c) => {
      exitGate.resolve(c);
    });
    try {
      process.emit("SIGTERM");
      expect(await exitGate.promise).toBe(1);
    } finally {
      dispose();
    }
  });

  test("dispose removes listeners (no further calls)", async () => {
    let calls = 0;
    const shutdown = async (): Promise<void> => {
      calls++;
    };
    const dispose = installSignalHandlers(shutdown, () => undefined);
    dispose();
    process.emit("SIGTERM");
    process.emit("SIGINT");
    await new Promise<void>((r) => queueMicrotask(r));
    await new Promise<void>((r) => queueMicrotask(r));
    expect(calls).toBe(0);
  });

  test("default exit argument falls through to process.exit (verified by stub)", async () => {
    const original = process.exit.bind(process) as (code?: number) => never;
    const exitGate = deferred<number | undefined>();
    process.exit = ((c?: number) => {
      exitGate.resolve(c);
    }) as unknown as typeof process.exit;
    let dispose: (() => void) | undefined;
    try {
      dispose = installSignalHandlers(async () => undefined);
      process.emit("SIGTERM");
      expect(await exitGate.promise).toBe(0);
    } finally {
      if (dispose !== undefined) dispose();
      process.exit = original as unknown as typeof process.exit;
    }
  });
});

describe("main", () => {
  test("exits with code 78 on ConfigError and returns undefined", async () => {
    let exitCode: number | undefined;
    const result = await main(
      {},
      (c) => {
        exitCode = c;
      },
      silentLogger(),
    );
    expect(result).toBeUndefined();
    expect(exitCode).toBe(78);
  });

  test("starts the server and returns running handle on valid config", async () => {
    const env: Record<string, string | undefined> = {
      OBSIDIAN_AUTH_TOKEN: TOKEN,
      VAULTS_JSON: VAULTS,
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      ...tmpEnv(),
    };
    let exitCode: number | undefined;
    const running = await main(
      env,
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => fakeSupervisor(),
      async () => readyIndexer(),
    );
    expect(exitCode).toBeUndefined();
    expect(running).toBeDefined();
    if (running !== undefined) {
      try {
        const url = `http://${running.server.hostname}:${running.server.port}/healthz`;
        const res = await fetch(url);
        expect(res.status).toBe(200);
      } finally {
        await running.shutdown();
      }
    }
  });

  test("readyz returns 503 with vaults when not all running", async () => {
    const env: Record<string, string | undefined> = {
      OBSIDIAN_AUTH_TOKEN: TOKEN,
      VAULTS_JSON: VAULTS,
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      ...tmpEnv(),
    };
    const sup = fakeSupervisor([makeVaultStatus({ slug: "v", state: "starting", pid: null })]);
    const running = await main(
      env,
      () => undefined,
      silentLogger(),
      undefined,
      async () => sup,
      async () => readyIndexer(),
    );
    expect(running).toBeDefined();
    if (running === undefined) return;
    try {
      const res = await fetch(`http://${running.server.hostname}:${running.server.port}/readyz`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { vaults: VaultStatus[] };
      expect(body.vaults).toHaveLength(1);
      expect(body.vaults[0]?.state).toBe("starting");
    } finally {
      await running.shutdown();
    }
  });

  test("readyz returns 200 when all vaults are running", async () => {
    const env: Record<string, string | undefined> = {
      OBSIDIAN_AUTH_TOKEN: TOKEN,
      VAULTS_JSON: VAULTS,
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      ...tmpEnv(),
    };
    const sup = fakeSupervisor([makeVaultStatus({ slug: "v", pid: 1234 })]);
    const running = await main(
      env,
      () => undefined,
      silentLogger(),
      undefined,
      async () => sup,
      async () => readyIndexer(),
    );
    expect(running).toBeDefined();
    if (running === undefined) return;
    try {
      const res = await fetch(`http://${running.server.hostname}:${running.server.port}/readyz`);
      expect(res.status).toBe(200);
    } finally {
      await running.shutdown();
    }
  });

  test("supervisor.stop is invoked on shutdown", async () => {
    let stopped = false;
    const sup = fakeSupervisor([], async () => {
      stopped = true;
    });
    const running = await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      () => undefined,
      silentLogger(),
      undefined,
      async () => sup,
      async () => readyIndexer(),
    );
    if (running === undefined) throw new Error("expected running");
    await running.shutdown();
    expect(stopped).toBe(true);
  });

  test("AuthMissingError from supervisor exits 78", async () => {
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => {
        throw new AuthMissingError("token missing");
      },
    );
    expect(exitCode).toBe(78);
  });

  test("non-AuthMissingError from supervisor exits 1 (Error path)", async () => {
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => {
        throw new Error("supervisor exploded");
      },
    );
    expect(exitCode).toBe(1);
  });

  test("non-Error thrown from supervisor stringifies", async () => {
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => {
        throw "supervisor string failure";
      },
    );
    expect(exitCode).toBe(1);
  });

  test("uses default logger path when no override given (config error branch)", async () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
    let exitCode: number | undefined;
    try {
      await main({}, (c) => {
        exitCode = c;
      });
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(exitCode).toBe(78);
  });

  test("uses default logger path when no override given (success branch)", async () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
    let exitCode: number | undefined;
    const running = await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      undefined,
      undefined,
      async () => fakeSupervisor(),
      async () => readyIndexer(),
    );
    try {
      expect(running).toBeDefined();
      expect(exitCode).toBeUndefined();
    } finally {
      if (running !== undefined) await running.shutdown();
      process.stdout.write = originalWrite;
    }
  });

  test("non-ConfigError thrown from loadConfig path exits 1", async () => {
    const env = new Proxy(
      {},
      {
        ownKeys(): never {
          throw new TypeError("synthetic non-config error");
        },
      },
    ) as Record<string, string | undefined>;
    let exitCode: number | undefined;
    const result = await main(
      env,
      (c) => {
        exitCode = c;
      },
      silentLogger(),
    );
    expect(result).toBeUndefined();
    expect(exitCode).toBe(1);
  });

  test("non-ConfigError uses default logger when no override (covers fallback logger branch)", async () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
    const env = new Proxy(
      {},
      {
        ownKeys(): never {
          throw new TypeError("synthetic — not a string");
        },
      },
    ) as Record<string, string | undefined>;
    let exitCode: number | undefined;
    try {
      await main(env, (c) => {
        exitCode = c;
      });
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(exitCode).toBe(1);
  });

  test("non-Error thrown from loader is stringified", async () => {
    const env = new Proxy(
      {},
      {
        ownKeys(): never {
          throw "raw string error";
        },
      },
    ) as Record<string, string | undefined>;
    let exitCode: number | undefined;
    await main(
      env,
      (c) => {
        exitCode = c;
      },
      silentLogger(),
    );
    expect(exitCode).toBe(1);
  });

  test("exits 1 (NOT 78) when startServer throws — Error instance", async () => {
    const failingServe: ServeImpl = () => {
      throw new Error("EADDRINUSE 127.0.0.1:3000");
    };
    let exitCode: number | undefined;
    let supStopped = false;
    const result = await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      failingServe,
      async () =>
        fakeSupervisor([], async () => {
          supStopped = true;
        }),
      async () => readyIndexer(),
    );
    expect(result).toBeUndefined();
    expect(exitCode).toBe(1);
    expect(supStopped).toBe(true);
  });

  test("exits 1 when startServer throws a non-Error value (covers stringify branch)", async () => {
    const failingServe: ServeImpl = () => {
      throw "raw listen failure";
    };
    let exitCode: number | undefined;
    const result = await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      failingServe,
      async () => fakeSupervisor(),
      async () => readyIndexer(),
    );
    expect(result).toBeUndefined();
    expect(exitCode).toBe(1);
  });

  test("StoreDimensionMismatchError from startIndexer exits 78 and stops supervisor", async () => {
    const { StoreDimensionMismatchError } = await import("../src/indexer/index.ts");
    let exitCode: number | undefined;
    let supStopped = false;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () =>
        fakeSupervisor([], async () => {
          supStopped = true;
        }),
      async () => {
        throw new StoreDimensionMismatchError(384, 1536);
      },
    );
    expect(exitCode).toBe(78);
    expect(supStopped).toBe(true);
  });

  test("non-mismatch indexer error exits 1 (Error) and stops supervisor", async () => {
    let exitCode: number | undefined;
    let supStopped = false;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () =>
        fakeSupervisor([], async () => {
          supStopped = true;
        }),
      async () => {
        throw new Error("indexer boom");
      },
    );
    expect(exitCode).toBe(1);
    expect(supStopped).toBe(true);
  });

  test("non-Error from startIndexer is stringified", async () => {
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => fakeSupervisor(),
      async () => {
        throw "string indexer error";
      },
    );
    expect(exitCode).toBe(1);
  });

  test("dim-mismatch path swallows supervisor.stop rejection", async () => {
    const { StoreDimensionMismatchError } = await import("../src/indexer/index.ts");
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => fakeSupervisor([], () => Promise.reject(new Error("sup stop fail"))),
      async () => {
        throw new StoreDimensionMismatchError(384, 1536);
      },
    );
    expect(exitCode).toBe(78);
  });

  test("indexer-failure path swallows supervisor.stop rejection", async () => {
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => fakeSupervisor([], () => Promise.reject(new Error("sup stop fail"))),
      async () => {
        throw new Error("indexer boom");
      },
    );
    expect(exitCode).toBe(1);
  });

  test("startServer-throws path swallows supervisor.stop rejection", async () => {
    const failingServe: ServeImpl = () => {
      throw new Error("listen failed");
    };
    let exitCode: number | undefined;
    const result = await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      failingServe,
      async () => fakeSupervisor([], () => Promise.reject(new Error("stop failed"))),
      async () => readyIndexer(),
    );
    expect(result).toBeUndefined();
    expect(exitCode).toBe(1);
  });

  test("dim-mismatch path is bounded by the shutdown timeout (LDn2)", async () => {
    const { StoreDimensionMismatchError } = await import("../src/indexer/index.ts");
    let exitCode: number | undefined;
    const start = Date.now();
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => fakeSupervisor([], () => new Promise<void>(() => undefined)),
      async () => {
        throw new StoreDimensionMismatchError(384, 1536);
      },
      { cleanupTimeoutMs: 50 },
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2_000);
    expect(exitCode).toBe(78);
  }, 5_000);

  test("indexer-failure path is bounded by the shutdown timeout (LDn2)", async () => {
    let exitCode: number | undefined;
    const start = Date.now();
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      undefined,
      async () => fakeSupervisor([], () => new Promise<void>(() => undefined)),
      async () => {
        throw new Error("indexer boom");
      },
      { cleanupTimeoutMs: 50 },
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2_000);
    expect(exitCode).toBe(1);
  }, 5_000);

  test("startServer-throws path is bounded by the shutdown timeout (LDn2)", async () => {
    const failingServe: ServeImpl = () => {
      throw new Error("listen failed");
    };
    const hangingIndexer: Indexer = {
      list: () => [],
      status: () => null,
      search: async (): Promise<SearchHit[]> => [],
      reindex: async () => ({ indexed: false }),
      drop: async () => undefined,
      tags: async () => ({ items: [], total: 0 }),
      indexedPaths: async () => [],
      isIndexable: async () => false,
      dropHidden: async () => undefined,
      stop: () => new Promise<void>(() => undefined),
    };
    let exitCode: number | undefined;
    const start = Date.now();
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      failingServe,
      async () => fakeSupervisor([], () => new Promise<void>(() => undefined)),
      async () => hangingIndexer,
      { cleanupTimeoutMs: 50 },
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2_000);
    expect(exitCode).toBe(1);
  }, 5_000);
});

describe("main — configuration strictness", () => {
  function capturingLogger(lines: string[]): Logger {
    return createLogger({ level: "trace", write: (l) => lines.push(l) });
  }

  test("an unknown OB_SYNC_ variable is logged as a warning and startup goes on", async () => {
    const lines: string[] = [];
    let supervisorStarted = false;
    let exitCode: number | undefined;
    await main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        OB_SYNC_MODDE: "pull-only",
        OB_SYNC_MODE: "pull-only",
        ...tmpEnv(),
      },
      (c) => {
        exitCode = c;
      },
      capturingLogger(lines),
      undefined,
      async () => {
        supervisorStarted = true;
        throw new Error("stop here");
      },
    );
    expect(supervisorStarted).toBe(true);
    expect(exitCode).toBe(1);
    const warnings = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      msg: "unknown environment variable ignored",
      variable: "OB_SYNC_MODDE",
    });
  });

  test("an empty unknown OB_SYNC_ variable logs nothing", async () => {
    const lines: string[] = [];
    await main(
      { OBSIDIAN_AUTH_TOKEN: TOKEN, VAULTS_JSON: VAULTS, OB_SYNC_TYPO: "", ...tmpEnv() },
      () => undefined,
      capturingLogger(lines),
      undefined,
      async () => {
        throw new Error("stop here");
      },
    );
    const warnings = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.level === "warn");
    expect(warnings).toEqual([]);
  });

  test("empty XDG_CONFIG_HOME and HOME reach the supervisor as unset", async () => {
    let seen: Record<string, unknown> | undefined;
    await main(
      { OBSIDIAN_AUTH_TOKEN: TOKEN, VAULTS_JSON: VAULTS, XDG_CONFIG_HOME: "", HOME: "" },
      () => undefined,
      silentLogger(),
      undefined,
      async (_cfg, deps) => {
        seen = { ...deps };
        throw new Error("stop here");
      },
    );
    expect(seen).toBeDefined();
    expect(seen).not.toHaveProperty("xdgConfigHome");
    expect(seen).not.toHaveProperty("homeDir");
  });

  test("no output of a failed start contains a password from a broken VAULTS_JSON", async () => {
    const marker = "hunter2secret";
    const broken = [
      `[{"name":"v","e2eePassword":${marker}}]`,
      `[{"name":"v","e2eePassword":"${marker}}]`,
      `[{"name":"v","e2eePassword":"${marker}\\q"}]`,
      `[{"name":"v","e2eePassword":["${marker}"]}]`,
      `[{"name":"v","e2eePasword":"${marker}"}]`,
    ];
    for (const raw of broken) {
      const lines: string[] = [];
      let exitCode: number | undefined;
      await main(
        { OBSIDIAN_AUTH_TOKEN: TOKEN, VAULTS_JSON: raw, ...tmpEnv() },
        (c) => {
          exitCode = c;
        },
        capturingLogger(lines),
      );
      expect(exitCode).toBe(78);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).not.toContain(marker);
    }
  });

  test("the unknown key's name reaches the startup error", async () => {
    const lines: string[] = [];
    await main(
      { OBSIDIAN_AUTH_TOKEN: TOKEN, VAULTS_JSON: '[{"name":"v","e2eePasword":"x"}]', ...tmpEnv() },
      () => undefined,
      capturingLogger(lines),
    );
    expect(lines.join("\n")).toContain("e2eePasword");
  });
});

describe("startServer — shutdown failure path", () => {
  test("shutdown rejection is logged and re-thrown", async () => {
    const running = startServer({
      config: baseConfig(),
      supervisor: fakeSupervisor(),
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    const orig = running.server.stop.bind(running.server);
    try {
      (running.server as unknown as { stop: () => Promise<void> }).stop = (): Promise<void> =>
        Promise.reject(new Error("stop failed"));
      let err: unknown;
      try {
        await running.shutdown();
      } catch (e) {
        err = e;
      }
      expect((err as Error).message).toBe("stop failed");
    } finally {
      (running.server as unknown as { stop: typeof orig }).stop = orig;
      await orig();
    }
  });

  test("shutdown rejection with non-Error stringifies", async () => {
    const running = startServer({
      config: baseConfig(),
      supervisor: fakeSupervisor(),
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    const orig = running.server.stop.bind(running.server);
    try {
      (running.server as unknown as { stop: () => Promise<void> }).stop = (): Promise<void> =>
        Promise.reject("plain string");
      let err: unknown;
      try {
        await running.shutdown();
      } catch (e) {
        err = e;
      }
      expect(err).toBe("plain string");
    } finally {
      (running.server as unknown as { stop: typeof orig }).stop = orig;
      await orig();
    }
  });

  test("supervisor.stop() runs even when server.stop() rejects (Promise.allSettled)", async () => {
    let supStopped = false;
    const sup = fakeSupervisor([], async () => {
      supStopped = true;
    });
    const running = startServer({
      config: baseConfig(),
      supervisor: sup,
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    const orig = running.server.stop.bind(running.server);
    try {
      (running.server as unknown as { stop: () => Promise<void> }).stop = (): Promise<void> =>
        Promise.reject(new Error("server stop failed"));
      let err: unknown;
      try {
        await running.shutdown();
      } catch (e) {
        err = e;
      }
      expect((err as Error).message).toBe("server stop failed");
      expect(supStopped).toBe(true);
    } finally {
      (running.server as unknown as { stop: typeof orig }).stop = orig;
      await orig();
    }
  });

  test("AggregateError when both server.stop() and supervisor.stop() reject", async () => {
    const sup = fakeSupervisor([], () => Promise.reject(new Error("supervisor stop failed")));
    const running = startServer({
      config: baseConfig(),
      supervisor: sup,
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    const orig = running.server.stop.bind(running.server);
    try {
      (running.server as unknown as { stop: () => Promise<void> }).stop = (): Promise<void> =>
        Promise.reject(new Error("server stop failed"));
      let err: unknown;
      try {
        await running.shutdown();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AggregateError);
      const ae = err as AggregateError;
      const messages = ae.errors.map((x: unknown) => (x as Error).message).sort();
      expect(messages).toEqual(["server stop failed", "supervisor stop failed"]);
    } finally {
      (running.server as unknown as { stop: typeof orig }).stop = orig;
      await orig();
    }
  });

  test("after a failed shutdown, a retry calls server.stop() again", async () => {
    const running = startServer({
      config: baseConfig(),
      supervisor: fakeSupervisor(),
      indexer: readyIndexer(),
      logger: silentLogger(),
    });
    const orig = running.server.stop.bind(running.server);
    let calls = 0;
    let stopped = false;
    try {
      (running.server as unknown as { stop: () => Promise<void> }).stop = (): Promise<void> => {
        calls++;
        if (calls === 1) return Promise.reject(new Error("first attempt failed"));
        stopped = true;
        return orig();
      };
      let firstErr: unknown;
      try {
        await running.shutdown();
      } catch (e) {
        firstErr = e;
      }
      expect((firstErr as Error).message).toBe("first attempt failed");

      await running.shutdown();
      expect(calls).toBe(2);
    } finally {
      (running.server as unknown as { stop: typeof orig }).stop = orig;
      if (!stopped) await orig();
    }
  });
});

describe("cliExit", () => {
  test("delegates to process.exit with the given code", () => {
    const original = process.exit.bind(process) as (code?: number) => never;
    let captured: number | undefined;
    process.exit = ((c?: number) => {
      captured = c;
    }) as unknown as typeof process.exit;
    try {
      cliExit(42);
    } finally {
      process.exit = original as unknown as typeof process.exit;
    }
    expect(captured).toBe(42);
  });
});

describe("main — a signal during startup", () => {
  function startupEnv(): Record<string, string | undefined> {
    return {
      OBSIDIAN_AUTH_TOKEN: TOKEN,
      VAULTS_JSON: VAULTS,
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      ...tmpEnv(),
    };
  }

  function exitWithin(ms: number): {
    exit: (code: number) => void;
    code: Promise<number | "none">;
  } {
    let exit!: (code: number) => void;
    const code = new Promise<number | "none">((resolve) => {
      exit = resolve;
      setTimeout(() => resolve("none"), ms);
    });
    return { exit, code };
  }

  const refuseToServe: ServeImpl = () => {
    throw new Error("no port may be opened");
  };

  test("SIGTERM while the indexer loads stops the supervisor, opens no port and exits 0", async () => {
    const { exit, code } = exitWithin(5_000);
    let supervisorStops = 0;
    let indexerStarted!: () => void;
    const loading = new Promise<void>((r) => {
      indexerStarted = r;
    });
    const result = main(
      startupEnv(),
      exit,
      silentLogger(),
      refuseToServe,
      async () =>
        fakeSupervisor([], async () => {
          supervisorStops++;
        }),
      () => {
        indexerStarted();
        return new Promise<Indexer>(() => undefined);
      },
      { cleanupTimeoutMs: 50 },
    );
    await loading;
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    expect(await result).toBeUndefined();
    expect(supervisorStops).toBe(1);
  });

  test("an indexer that finishes loading during the stop is stopped too", async () => {
    const { exit, code } = exitWithin(5_000);
    let finishLoading!: (idx: Indexer) => void;
    let indexerStarted!: () => void;
    const loading = new Promise<void>((r) => {
      indexerStarted = r;
    });
    let releaseSupervisor!: () => void;
    let indexerStops = 0;
    const result = main(
      startupEnv(),
      exit,
      silentLogger(),
      refuseToServe,
      async () =>
        fakeSupervisor(
          [],
          () =>
            new Promise<void>((r) => {
              releaseSupervisor = r;
            }),
        ),
      () => {
        indexerStarted();
        return new Promise<Indexer>((r) => {
          finishLoading = r;
        });
      },
    );
    await loading;
    process.emit("SIGINT");
    await Bun.sleep(1);
    finishLoading(
      fakeIndexer([], async () => {
        indexerStops++;
      }),
    );
    await Bun.sleep(1);
    releaseSupervisor();
    expect(await code).toBe(0);
    expect(await result).toBeUndefined();
    expect(indexerStops).toBe(1);
  });

  test("SIGTERM while the supervisor starts stops it once started and never starts the indexer", async () => {
    const { exit, code } = exitWithin(5_000);
    let supervisorStops = 0;
    let indexerStarts = 0;
    let started!: () => void;
    const starting = new Promise<void>((r) => {
      started = r;
    });
    let finishStart!: (sup: Supervisor) => void;
    const result = main(
      startupEnv(),
      exit,
      silentLogger(),
      refuseToServe,
      () => {
        started();
        return new Promise<Supervisor>((r) => {
          finishStart = r;
        });
      },
      async () => {
        indexerStarts++;
        return readyIndexer();
      },
    );
    await starting;
    process.emit("SIGTERM");
    finishStart(
      fakeSupervisor([], async () => {
        supervisorStops++;
      }),
    );
    expect(await code).toBe(0);
    expect(await result).toBeUndefined();
    expect(supervisorStops).toBe(1);
    expect(indexerStarts).toBe(0);
  });

  test("SIGTERM while the supervisor is still starting ends its one-shots at once", async () => {
    const ob = createScriptedOb();
    ob.plan("sync-status", null, ["hang"]);
    const { exit, code } = exitWithin(10_000);
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    try {
      const result = main(
        { ...startupEnv(), DATA_DIR: mkdtempSync(join(tmpdir(), "ob-server-data-")) },
        exit,
        silentLogger(),
        refuseToServe,
        async (cfg, deps) => {
          const sup = await startSupervisor(cfg, {
            ...deps,
            obBin: ob.bin,
            skipAuthBootstrap: true,
            stopGraceMs: 200,
            outputDrainMs: 50,
          });
          await held;
          return sup;
        },
        async () => readyIndexer(),
      );
      const deadline = Date.now() + 5_000;
      while (ob.invocations().length === 0 && Date.now() < deadline) await Bun.sleep(10);
      const status = ob.invocations()[0];
      expect(status?.command).toBe("sync-status");
      process.emit("SIGTERM");
      const stopBy = Date.now() + 2_000;
      while (processAlive(status?.pid ?? 0) && Date.now() < stopBy) await Bun.sleep(10);
      expect(processAlive(status?.pid ?? 0)).toBe(false);
      release();
      expect(await code).toBe(0);
      expect(await result).toBeUndefined();
      for (const pid of ob.pids()) expect(processAlive(pid)).toBe(false);
    } finally {
      release();
      ob.cleanup();
    }
  });

  test("a signal after the indexer has loaded but before the listener opens stops both", async () => {
    const { exit, code } = exitWithin(5_000);
    let finishLoading!: (idx: Indexer) => void;
    let indexerStarted!: () => void;
    const loading = new Promise<void>((r) => {
      indexerStarted = r;
    });
    let served = 0;
    let supervisorStops = 0;
    let indexerStops = 0;
    const result = main(
      startupEnv(),
      exit,
      silentLogger(),
      () => {
        served++;
        const stub = { port: 0, hostname: "stub", pendingRequests: 0, stop: async () => undefined };
        return stub as unknown as ReturnType<typeof Bun.serve>;
      },
      async () =>
        fakeSupervisor([], async () => {
          supervisorStops++;
        }),
      () => {
        indexerStarted();
        return new Promise<Indexer>((r) => {
          finishLoading = r;
        });
      },
    );
    await loading;
    finishLoading(
      fakeIndexer([], async () => {
        indexerStops++;
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    expect(await result).toBeUndefined();
    expect(served).toBe(0);
    expect(supervisorStops).toBe(1);
    expect(indexerStops).toBe(1);
  });

  test("a start that fails after the signal still exits 0", async () => {
    const { exit, code } = exitWithin(5_000);
    let started!: () => void;
    const starting = new Promise<void>((r) => {
      started = r;
    });
    let failStart!: (e: Error) => void;
    const result = main(startupEnv(), exit, silentLogger(), refuseToServe, () => {
      started();
      return new Promise<Supervisor>((_, reject) => {
        failStart = reject;
      });
    });
    await starting;
    process.emit("SIGTERM");
    failStart(new Error("bootstrap failed"));
    expect(await code).toBe(0);
    expect(await result).toBeUndefined();
  });

  test("a failed start removes the signal handlers it installed", async () => {
    const before = process.listenerCount("SIGTERM");
    let exitCode: number | undefined;
    await main(
      startupEnv(),
      (c) => {
        exitCode = c;
      },
      silentLogger(),
      refuseToServe,
      async () => fakeSupervisor(),
      async () => readyIndexer(),
    );
    expect(exitCode).toBe(1);
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });
});

describe("main — startup cleanup waits for what it started", () => {
  test("an indexer that finishes loading during the stop has finished stopping before exit", async () => {
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      exit = r;
    });
    let indexerStarted!: () => void;
    const loading = new Promise<void>((r) => {
      indexerStarted = r;
    });
    let finishLoading!: (idx: Indexer) => void;
    let releaseSupervisor!: () => void;
    let storeClosed = false;
    const result = main(
      {
        OBSIDIAN_AUTH_TOKEN: TOKEN,
        VAULTS_JSON: VAULTS,
        HTTP_PORT: "0",
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
        ...tmpEnv(),
      },
      exit,
      silentLogger(),
      () => {
        throw new Error("no port may be opened");
      },
      async () =>
        fakeSupervisor(
          [],
          () =>
            new Promise<void>((r) => {
              releaseSupervisor = r;
            }),
        ),
      () => {
        indexerStarted();
        return new Promise<Indexer>((r) => {
          finishLoading = r;
        });
      },
    );
    await loading;
    process.emit("SIGTERM");
    await Bun.sleep(1);
    finishLoading(
      fakeIndexer([], async () => {
        await Bun.sleep(50);
        storeClosed = true;
      }),
    );
    await Bun.sleep(1);
    releaseSupervisor();
    expect(await exited).toBe(0);
    expect(storeClosed).toBe(true);
    expect(await result).toBeUndefined();
  });
});

describe("main — startup cleanup failures still exit 0 after a signal", () => {
  function env(): Record<string, string | undefined> {
    return {
      OBSIDIAN_AUTH_TOKEN: TOKEN,
      VAULTS_JSON: VAULTS,
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      ...tmpEnv(),
    };
  }

  test("an indexer that fails to load during the stop is not waited for", async () => {
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      exit = r;
    });
    let indexerStarted!: () => void;
    const loading = new Promise<void>((r) => {
      indexerStarted = r;
    });
    let failLoading!: (e: Error) => void;
    let releaseSupervisor!: () => void;
    const result = main(
      env(),
      exit,
      silentLogger(),
      undefined,
      async () =>
        fakeSupervisor(
          [],
          () =>
            new Promise<void>((r) => {
              releaseSupervisor = r;
            }),
        ),
      () => {
        indexerStarted();
        return new Promise<Indexer>((_, reject) => {
          failLoading = reject;
        });
      },
    );
    await loading;
    process.emit("SIGTERM");
    await Bun.sleep(1);
    failLoading(new Error("model download failed"));
    await Bun.sleep(1);
    releaseSupervisor();
    expect(await exited).toBe(0);
    expect(await result).toBeUndefined();
  });

  test("a supervisor whose stop fails still lets the startup stop finish", async () => {
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      exit = r;
    });
    let indexerStarted!: () => void;
    const loading = new Promise<void>((r) => {
      indexerStarted = r;
    });
    const result = main(
      env(),
      exit,
      silentLogger(),
      undefined,
      async () => fakeSupervisor([], () => Promise.reject(new Error("stop failed"))),
      () => {
        indexerStarted();
        return new Promise<Indexer>(() => undefined);
      },
      { cleanupTimeoutMs: 50 },
    );
    await loading;
    process.emit("SIGTERM");
    expect(await exited).toBe(0);
    expect(await result).toBeUndefined();
  });
});

describe("main — what a cancelled startup leaves behind", () => {
  function env(): Record<string, string | undefined> {
    return {
      OBSIDIAN_AUTH_TOKEN: TOKEN,
      VAULTS_JSON: VAULTS,
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      ...tmpEnv(),
    };
  }

  function listeners(): [number, number] {
    return [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
  }

  function exitCode(): { exit: (code: number) => void; code: Promise<number> } {
    let exit!: (code: number) => void;
    const code = new Promise<number>((resolve) => {
      exit = resolve;
    });
    return { exit, code };
  }

  const noServe: ServeImpl = () => {
    throw new Error("no port may be opened");
  };

  function pendingIndexer(): {
    start: () => Promise<Indexer>;
    started: Promise<void>;
    load: (idx: Indexer) => void;
    fail: (e: Error) => void;
  } {
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    let load!: (idx: Indexer) => void;
    let fail!: (e: Error) => void;
    const loading = new Promise<Indexer>((resolve, reject) => {
      load = resolve;
      fail = reject;
    });
    return {
      start: () => {
        markStarted();
        return loading;
      },
      started,
      load,
      fail,
    };
  }

  test("an indexer that loads after the supervisor stopped has stopped before startup exits", async () => {
    const { exit, code } = exitCode();
    const indexer = pendingIndexer();
    let stopSettled = false;
    let settledAtExit: boolean | undefined;
    const exited = code.then((c) => {
      settledAtExit = stopSettled;
      return c;
    });
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () => fakeSupervisor(),
      indexer.start,
    );
    await indexer.started;
    process.emit("SIGTERM");
    await Bun.sleep(20);
    indexer.load(
      fakeIndexer([], async () => {
        await Bun.sleep(50);
        stopSettled = true;
      }),
    );
    expect(await exited).toBe(0);
    expect(await result).toBeUndefined();
    expect(settledAtExit).toBe(true);
  });

  test("the startup stop budget leaves the exit inside the 10-second contract", () => {
    expect(STARTUP_STOP_BUDGET_MS).toBe(9_000);
    expect(STARTUP_STOP_BUDGET_MS).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
  });

  test("an indexer that never loads holds the exit only until the startup stop budget", async () => {
    const { exit, code } = exitCode();
    const indexer = pendingIndexer();
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () => fakeSupervisor(),
      indexer.start,
      { startupStopBudgetMs: 150 },
    );
    await indexer.started;
    const began = performance.now();
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    const elapsed = performance.now() - began;
    expect(await result).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("a supervisor start that never finishes holds the exit only for the startup budget", async () => {
    const { exit, code } = exitCode();
    let markStarted!: () => void;
    const starting = new Promise<void>((r) => {
      markStarted = r;
    });
    let finishStart!: (sup: Supervisor) => void;
    let indexerStarts = 0;
    let supervisorStops = 0;
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      () => {
        markStarted();
        return new Promise<Supervisor>((r) => {
          finishStart = r;
        });
      },
      async () => {
        indexerStarts++;
        return readyIndexer();
      },
      { startupStopBudgetMs: 150 },
    );
    await starting;
    const began = performance.now();
    process.emit("SIGTERM");
    const settled = await Promise.race([code, Bun.sleep(2_000).then(() => "none" as const)]);
    expect(settled).toBe(0);
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(await result).toBeUndefined();
    finishStart(
      fakeSupervisor([], async () => {
        supervisorStops++;
      }),
    );
    await Bun.sleep(5);
    expect(supervisorStops).toBe(1);
    expect(indexerStarts).toBe(0);
  });

  test("a supervisor start that fails after the deadline raises nothing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { exit, code } = exitCode();
      let markStarted!: () => void;
      const starting = new Promise<void>((r) => {
        markStarted = r;
      });
      let failStart!: (e: Error) => void;
      const result = main(
        env(),
        exit,
        silentLogger(),
        noServe,
        () => {
          markStarted();
          return new Promise<Supervisor>((_, reject) => {
            failStart = reject;
          });
        },
        async () => readyIndexer(),
        { startupStopBudgetMs: 50 },
      );
      await starting;
      process.emit("SIGTERM");
      const settled = await Promise.race([code, Bun.sleep(2_000).then(() => "none" as const)]);
      expect(settled).toBe(0);
      await result;
      failStart(new AuthMissingError("token missing"));
      await Bun.sleep(5);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("SIGTERM while the auth bootstrap waits exits 0 at once and starts no vault", async () => {
    const { exit, code } = exitCode();
    const sp = createFakeSpawner();
    let reach!: () => void;
    const reached = new Promise<void>((r) => {
      reach = r;
    });
    let finishBootstrap!: () => void;
    const bootstrapGate = new Promise<void>((r) => {
      finishBootstrap = r;
    });
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      (cfg, deps) =>
        startSupervisor(cfg, {
          ...deps,
          spawner: sp,
          authFs: {
            mkdir: async () => undefined,
            readFile: async () => {
              reach();
              await bootstrapGate;
              return "tk";
            },
            writeFile: async () => undefined,
            chmod: async () => undefined,
            stat: async () => ({ mode: 0o100600 }),
          },
        }),
      async () => readyIndexer(),
    );
    await reached;
    const began = performance.now();
    process.emit("SIGTERM");
    const settled = await Promise.race([code, Bun.sleep(3_000).then(() => "none" as const)]);
    expect(settled).toBe(0);
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(await result).toBeUndefined();
    finishBootstrap();
    await Bun.sleep(20);
    expect(sp.calls).toHaveLength(0);
  });

  test("the startup stop budget counts from the signal, not from the cleanup", async () => {
    const { exit, code } = exitCode();
    let markStarted!: () => void;
    const starting = new Promise<void>((r) => {
      markStarted = r;
    });
    let finishStart!: (sup: Supervisor) => void;
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      () => {
        markStarted();
        return new Promise<Supervisor>((r) => {
          finishStart = r;
        });
      },
      async () => readyIndexer(),
      { startupStopBudgetMs: 300 },
    );
    await starting;
    const began = performance.now();
    process.emit("SIGTERM");
    await Bun.sleep(200);
    finishStart(fakeSupervisor([], () => new Promise<void>(() => undefined)));
    expect(await code).toBe(0);
    const elapsed = performance.now() - began;
    expect(await result).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(450);
  });

  test("a signal during the cleanup of a failed start shortens it to the startup stop budget", async () => {
    const { exit, code } = exitCode();
    let stopping!: () => void;
    const inStop = new Promise<void>((r) => {
      stopping = r;
    });
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () =>
        fakeSupervisor([], () => {
          stopping();
          return new Promise<void>(() => undefined);
        }),
      async () => {
        throw new Error("indexer broke");
      },
      { startupStopBudgetMs: 100 },
    );
    await inStop;
    const began = performance.now();
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    const elapsed = performance.now() - began;
    expect(await result).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("an indexer that never loads holds the exit only until the cleanup timeout", async () => {
    const { exit, code } = exitCode();
    const indexer = pendingIndexer();
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () => fakeSupervisor(),
      indexer.start,
      { cleanupTimeoutMs: 150 },
    );
    await indexer.started;
    const began = performance.now();
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    const elapsed = performance.now() - began;
    expect(await result).toBeUndefined();
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("an indexer that loads after the startup cleanup is still stopped", async () => {
    const { exit, code } = exitCode();
    const indexer = pendingIndexer();
    let indexerStops = 0;
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () => fakeSupervisor(),
      indexer.start,
      { cleanupTimeoutMs: 50 },
    );
    await indexer.started;
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    expect(await result).toBeUndefined();
    indexer.load(
      fakeIndexer([], async () => {
        indexerStops++;
      }),
    );
    await Bun.sleep(5);
    expect(indexerStops).toBe(1);
  });

  test("an indexer start that fails after the startup cleanup raises nothing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { exit, code } = exitCode();
      const indexer = pendingIndexer();
      await Promise.all([
        main(env(), exit, silentLogger(), noServe, async () => fakeSupervisor(), indexer.start, {
          cleanupTimeoutMs: 50,
        }),
        (async (): Promise<void> => {
          await indexer.started;
          process.emit("SIGTERM");
        })(),
      ]);
      expect(await code).toBe(0);
      indexer.fail(new Error("model download failed"));
      await Bun.sleep(5);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a late indexer whose stop fails raises nothing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { exit, code } = exitCode();
      const indexer = pendingIndexer();
      await Promise.all([
        main(env(), exit, silentLogger(), noServe, async () => fakeSupervisor(), indexer.start, {
          cleanupTimeoutMs: 50,
        }),
        (async (): Promise<void> => {
          await indexer.started;
          process.emit("SIGTERM");
        })(),
      ]);
      expect(await code).toBe(0);
      indexer.load(
        fakeIndexer([], async () => {
          throw new Error("store close failed");
        }),
      );
      await Bun.sleep(5);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a signal while the indexer loads removes the handlers", async () => {
    const before = listeners();
    const { exit, code } = exitCode();
    const indexer = pendingIndexer();
    const result = main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () => fakeSupervisor(),
      indexer.start,
      { cleanupTimeoutMs: 50 },
    );
    await indexer.started;
    process.emit("SIGTERM");
    expect(await code).toBe(0);
    await result;
    expect(listeners()).toEqual(before);
  });

  test("a signal while the supervisor starts removes the handlers", async () => {
    const before = listeners();
    const { exit, code } = exitCode();
    let finishStart!: (sup: Supervisor) => void;
    let markStarted!: () => void;
    const starting = new Promise<void>((r) => {
      markStarted = r;
    });
    const result = main(env(), exit, silentLogger(), noServe, () => {
      markStarted();
      return new Promise<Supervisor>((r) => {
        finishStart = r;
      });
    });
    await starting;
    process.emit("SIGINT");
    finishStart(fakeSupervisor());
    expect(await code).toBe(0);
    await result;
    expect(listeners()).toEqual(before);
  });

  test("an indexer that fails to start removes the handlers", async () => {
    const before = listeners();
    const { exit, code } = exitCode();
    await main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () => fakeSupervisor(),
      async () => {
        throw new Error("indexer broke");
      },
    );
    expect(await code).toBe(1);
    expect(listeners()).toEqual(before);
  });

  test("a cleanup that fails after a failed start removes the handlers", async () => {
    const before = listeners();
    const { exit, code } = exitCode();
    await main(
      env(),
      exit,
      silentLogger(),
      noServe,
      async () =>
        fakeSupervisor([], async () => {
          throw new Error("stop failed");
        }),
      async () => readyIndexer(),
    );
    expect(await code).toBe(1);
    expect(listeners()).toEqual(before);
  });

  test("a started server keeps exactly one handler per signal for its shutdown", async () => {
    const before = listeners();
    const running = await main(
      env(),
      () => undefined,
      silentLogger(),
      undefined,
      async () => fakeSupervisor(),
      async () => readyIndexer(),
    );
    expect(listeners()).toEqual([before[0] + 1, before[1] + 1]);
    await running?.shutdown();
  });
});
