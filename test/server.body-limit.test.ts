import { afterEach, expect, test } from "bun:test";
import type { Config } from "../src/config/index.ts";
import { REST_MAX_BODY_BYTES } from "../src/http/middleware/bodyLimit.ts";
import type { Indexer } from "../src/indexer/index.ts";
import { createLogger } from "../src/log.ts";
import type { Supervisor } from "../src/obsidian/index.ts";
import { HTTP_MAX_REQUEST_BODY_SIZE, startServer } from "../src/server.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF, makeVaultStatus } from "./helpers/vaultStatus.ts";

const BUN_DEFAULT_LIMIT = 128 * 1024 * 1024;
const DECLARED = 300 * 1024 * 1024;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const supervisor: Supervisor = {
  list: () => [makeVaultStatus({ slug: "v" })],
  get: (slug) => (slug === "v" ? makeVaultStatus({ slug: "v" }) : null),
  stop: async () => undefined,
};

function refuse(): Promise<never> {
  return Promise.reject(new Error("the body limit must answer before any route runs"));
}

const indexer: Indexer = {
  list: () => [],
  status: () => null,
  search: refuse,
  reindex: refuse,
  drop: refuse,
  tags: refuse,
  indexedPaths: refuse,
  isIndexable: refuse,
  dropHidden: refuse,
  stop: async () => undefined,
};

const config: Config = {
  obsidianAuthToken: undefined,
  vaults: [{ name: "v", slug: "v" }],
  dataDir: "/nonexistent-ob-body-limit",
  httpPort: 0,
  httpHost: "127.0.0.1",
  embeddingProvider: "transformers",
  embeddingModel: "x",
  logLevel: "error",
  syncConfigEnv: {},
  syncWatchdog: TEST_WATCHDOG_OFF,
  syncHealth: TEST_SYNC_HEALTH,
};

function serve(): { host: string; port: number } {
  const running = startServer({
    config,
    supervisor,
    indexer,
    logger: createLogger({ level: "error", write: () => undefined }),
  });
  cleanup.push(running.shutdown);
  return { host: running.server.hostname ?? "127.0.0.1", port: running.server.port ?? 0 };
}

async function rawExchange(host: string, port: number, request: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let received = "";
  const socket = await Bun.connect({
    hostname: host,
    port,
    socket: {
      data(_s, chunk): void {
        received += chunk.toString("latin1");
        const head = received.indexOf("\r\n\r\n");
        if (head < 0) return;
        const length = /content-length: *([0-9]+)/i.exec(received.slice(0, head));
        if (length === null) return;
        if (received.length - head - 4 >= Number(length[1])) resolve(received);
      },
      close(): void {
        resolve(received);
      },
      error(_s, e): void {
        reject(e);
      },
    },
  });
  socket.write(request);
  try {
    return await promise;
  } finally {
    socket.end();
  }
}

test("the runtime's own limit is lifted above its default", () => {
  expect(HTTP_MAX_REQUEST_BODY_SIZE).toBe(Number.MAX_SAFE_INTEGER);
  expect(REST_MAX_BODY_BYTES).toBeLessThanOrEqual(BUN_DEFAULT_LIMIT);
});

test("a body declared larger than the runtime's default gets the envelope, with Content-Length", async () => {
  const { host, port } = serve();
  const answer = await rawExchange(
    host,
    port,
    [
      "PUT /v1/vaults/v/files/big.bin HTTP/1.1",
      `Host: ${host}:${port}`,
      "Content-Type: application/octet-stream",
      `Content-Length: ${DECLARED}`,
      "",
      "partial",
    ].join("\r\n"),
  );
  const [head = "", body = ""] = answer.split("\r\n\r\n");
  expect(head.split("\r\n")[0]).toBe("HTTP/1.1 413 Payload Too Large");
  expect(JSON.parse(body)).toEqual({
    error: {
      code: "payload_too_large",
      message: `request body exceeds ${REST_MAX_BODY_BYTES} bytes`,
      details: { limit: REST_MAX_BODY_BYTES },
    },
  });
});

test("a body larger than the runtime's default gets the envelope, without Content-Length", async () => {
  const { host, port } = serve();
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctrl): void {
      if (sent > BUN_DEFAULT_LIMIT + chunk.byteLength) {
        ctrl.close();
        return;
      }
      sent += chunk.byteLength;
      ctrl.enqueue(chunk);
    },
  });
  const res = await fetch(`http://${host}:${port}/v1/vaults/v/files/big.bin`, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body,
    duplex: "half",
    keepalive: false,
  } as RequestInit);
  expect(res.status).toBe(413);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("payload_too_large");
});
