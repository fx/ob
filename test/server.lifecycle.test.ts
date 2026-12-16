import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config/index.ts";
import { buildHashEmbedder } from "../src/embeddings/fake.ts";
import type { Embedder } from "../src/embeddings/index.ts";
import { type Indexer, type SearchHit, startIndexer } from "../src/indexer/index.ts";
import { createLogger } from "../src/log.ts";
import { MCP_SSE_KEEP_ALIVE_MS } from "../src/mcp/index.ts";
import type { Supervisor } from "../src/obsidian/index.ts";
import {
  HTTP_IDLE_TIMEOUT_S,
  SHUTDOWN_TIMEOUT_MS,
  type ServeImpl,
  installSignalHandlers,
  startServer,
} from "../src/server.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "./helpers/vaultStatus.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const supervisor: Supervisor = {
  list: () => [],
  get: () => null,
  stop: async () => undefined,
};

function indexer(
  reindex: () => Promise<{ indexed: boolean }> = async () => ({ indexed: false }),
): Indexer {
  return {
    list: () => [],
    status: () => null,
    search: async (): Promise<SearchHit[]> => [],
    reindex,
    drop: async () => undefined,
    tags: async () => ({ items: [], total: 0 }),
    indexedPaths: async () => [],
    isIndexable: async () => true,
    dropHidden: async () => undefined,
    stop: async () => undefined,
  };
}

function config(): Config {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-lifecycle-"));
  mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return {
    obsidianAuthToken: "tk",
    vaults: [{ name: "v", slug: "v" }],
    dataDir,
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "x",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
  };
}

const logger = createLogger({ level: "error", write: () => undefined });

async function openStream(base: string): Promise<ReadableStream<Uint8Array>> {
  const init = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    }),
  });
  expect(init.status).toBe(200);
  await init.json();
  const sid = init.headers.get("mcp-session-id") ?? "";
  const stream = await fetch(`${base}/mcp`, {
    headers: { accept: "text/event-stream", "mcp-session-id": sid },
  });
  expect(stream.status).toBe(200);
  expect(stream.body).not.toBeNull();
  return stream.body as ReadableStream<Uint8Array>;
}

describe("listener lifecycle", () => {
  test("the listener's idle timeout is above the MCP stream keep-alive", () => {
    expect(HTTP_IDLE_TIMEOUT_S * 1000).toBeGreaterThan(MCP_SSE_KEEP_ALIVE_MS);
  });

  test("a quiet MCP stream outlives several idle periods, and shutdown ends it and exits 0", async () => {
    const idleTimeoutS = 5;
    const keepAliveMs = 200;
    const running = startServer({
      config: config(),
      supervisor,
      indexer: indexer(),
      logger,
      idleTimeoutS,
      mcpKeepAliveMs: keepAliveMs,
    });
    let stopped = false;
    cleanup.push(async () => {
      if (!stopped) await running.shutdown();
    });
    const reader = (await openStream(`http://127.0.0.1:${running.server.port}`)).getReader();
    const decoder = new TextDecoder();
    const started = Date.now();
    let frames = 0;
    while (frames * keepAliveMs < 2 * idleTimeoutS * 1000) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      frames += decoder.decode(chunk.value).split(": keepalive").length - 1;
    }
    expect(Date.now() - started).toBeGreaterThan(1.5 * idleTimeoutS * 1000);

    let exitCode: number | undefined;
    const exited = new Promise<void>((resolve) => {
      const dispose = installSignalHandlers(running.shutdown, (code) => {
        exitCode = code;
        dispose();
        resolve();
      });
    });
    const signalled = Date.now();
    process.emit("SIGTERM");
    let end = await reader.read();
    while (!end.done) end = await reader.read();
    await exited;
    stopped = true;
    expect(exitCode).toBe(0);
    expect(Date.now() - signalled).toBeLessThan(SHUTDOWN_TIMEOUT_MS / 4);
  }, 30_000);

  test("shutdown with a REST write in flight lets the write finish", async () => {
    let release = (): void => undefined;
    let entered = (): void => undefined;
    const reindexEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = startServer({
      config: config(),
      supervisor,
      indexer: indexer(async () => {
        entered();
        await gate;
        return { indexed: true };
      }),
      logger,
    });
    const base = `http://127.0.0.1:${running.server.port}`;
    const write = fetch(`${base}/v1/vaults/v/files/note.md`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "hello" }),
    });
    await reindexEntered;
    let shutdownDone = false;
    const shutdown = running.shutdown().then(() => {
      shutdownDone = true;
    });
    await Bun.sleep(0);
    expect(shutdownDone).toBe(false);
    release();
    const res = await write;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { indexed: boolean }).indexed).toBe(true);
    await shutdown;
    expect(shutdownDone).toBe(true);
  });

  test("shutdown with a REST write still embedding its note lets the reindex finish", async () => {
    const cfg = config();
    const hash = buildHashEmbedder(8);
    let held = false;
    let entered = (): void => undefined;
    let release = (): void => undefined;
    const embedding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const embedder: Embedder = {
      dim: hash.dim,
      embed: async (texts: string[]): Promise<Float32Array[]> => {
        if (held) {
          entered();
          await gate;
        }
        return hash.embed(texts);
      },
    };
    const realIndexer = await startIndexer(cfg, { logger, embedder });
    held = true;
    const running = startServer({ config: cfg, supervisor, indexer: realIndexer, logger });
    const write = fetch(`http://127.0.0.1:${running.server.port}/v1/vaults/v/files/note.md`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "# Title\n\nbody text" }),
    });
    await embedding;
    const shutdown = running.shutdown();
    release();
    const res = await write;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { indexed: boolean }).indexed).toBe(true);
    await shutdown;
  });

  function stubServe(stop: () => Promise<void>): ServeImpl {
    return () => ({ port: 1, hostname: "stub", stop }) as unknown as ReturnType<typeof Bun.serve>;
  }

  test("the indexer stops only after the listener has drained; the supervisor does not wait", async () => {
    let drain = (): void => undefined;
    const draining = new Promise<void>((resolve) => {
      drain = resolve;
    });
    const stopped: string[] = [];
    const running = startServer({
      config: config(),
      supervisor: {
        ...supervisor,
        stop: async (): Promise<void> => {
          stopped.push("supervisor");
        },
      },
      indexer: {
        ...indexer(),
        stop: async (): Promise<void> => {
          stopped.push("indexer");
        },
      },
      logger,
      serveImpl: stubServe(() => draining),
    });
    const shutdown = running.shutdown();
    await Bun.sleep(0);
    expect(stopped).toEqual(["supervisor"]);
    drain();
    await shutdown;
    expect(stopped).toEqual(["supervisor", "indexer"]);
  });

  test("the indexer still stops when the listener never drains, and shutdown keeps its budget", async () => {
    let indexerStopped = false;
    const running = startServer({
      config: config(),
      supervisor,
      indexer: {
        ...indexer(),
        stop: async (): Promise<void> => {
          indexerStopped = true;
        },
      },
      logger,
      serveImpl: stubServe(() => new Promise<void>(() => undefined)),
      shutdownTimeoutMs: 100,
    });
    let error: unknown;
    try {
      await running.shutdown();
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).toBe("shutdown did not resolve within timeout");
    expect(indexerStopped).toBe(true);
  });

  test("the indexer still stops when the listener fails to drain", async () => {
    let indexerStopped = false;
    const running = startServer({
      config: config(),
      supervisor,
      indexer: {
        ...indexer(),
        stop: async (): Promise<void> => {
          indexerStopped = true;
        },
      },
      logger,
      serveImpl: stubServe(() => Promise.reject(new Error("drain failed"))),
    });
    let error: unknown;
    try {
      await running.shutdown();
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).toBe("drain failed");
    expect(indexerStopped).toBe(true);
  });
});
