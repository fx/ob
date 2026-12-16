import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config/index.ts";
import type { Indexer, SearchHit } from "../src/indexer/index.ts";
import { createLogger } from "../src/log.ts";
import { MCP_SSE_KEEP_ALIVE_MS } from "../src/mcp/index.ts";
import type { Supervisor } from "../src/obsidian/index.ts";
import {
  HTTP_IDLE_TIMEOUT_S,
  SHUTDOWN_TIMEOUT_MS,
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
    const idleTimeoutS = 1;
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
    while (frames * keepAliveMs < 3 * idleTimeoutS * 1000) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      frames += decoder.decode(chunk.value).split(": keepalive").length - 1;
    }
    expect(Date.now() - started).toBeGreaterThan(2 * idleTimeoutS * 1000);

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
  }, 20_000);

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
});
