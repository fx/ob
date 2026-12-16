import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import type { Config } from "../../src/config/index.ts";
import { buildOpenAIEmbedder } from "../../src/embeddings/openai.ts";
import { buildHttpApp } from "../../src/http/index.ts";
import { startIndexer } from "../../src/indexer/index.ts";
import type { Logger } from "../../src/log.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF, makeVaultStatus } from "../helpers/vaultStatus.ts";
import { fakeSupervisor } from "../http/helpers.ts";
import { waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const MARKER = "PROVIDER-BODY-MARKER-7f3a";
const ACCEPT = "application/json, text/event-stream";

interface Provider {
  failWith: number | null;
}

interface Logged {
  readonly level: string;
  readonly msg: string;
  readonly fields: Record<string, unknown>;
}

async function fixture(): Promise<{ app: Hono; provider: Provider; logged: Logged[] }> {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-p-embedder-"));
  mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
  const provider: Provider = { failWith: null };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    if (provider.failWith !== null) {
      return new Response(JSON.stringify({ error: { message: MARKER } }), {
        status: provider.failWith,
      });
    }
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    return Response.json({ data: input.map(() => ({ embedding: [1, 0, 0, 0] })) });
  }) as typeof fetch;
  const embedder = buildOpenAIEmbedder(
    { apiKey: "sk-test", model: "m" },
    { fetch: fetchImpl, sleep: async () => undefined },
  );
  const logged: Logged[] = [];
  const record =
    (level: string) =>
    (msg: string, fields: Record<string, unknown> = {}): void => {
      logged.push({ level, msg, fields });
    };
  const logger: Logger = {
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
  const cfg: Config = {
    obsidianAuthToken: undefined,
    vaults: [{ name: "v", slug: "v" }],
    dataDir,
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "openai",
    embeddingModel: "m",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
  };
  const indexer = await startIndexer(cfg, { logger, embedder });
  cleanup.push(() => indexer.stop());
  await waitFor(() => indexer.status("v")?.state === "ready");
  const app = buildHttpApp({
    supervisor: fakeSupervisor([makeVaultStatus({ slug: "v" })]),
    indexer,
    config: cfg,
    logger,
  });
  return { app, provider, logged };
}

async function mcpSearch(app: Hono): Promise<string> {
  const post = async (body: unknown, sid?: string): Promise<Response> =>
    app.request("/mcp", {
      method: "POST",
      headers: {
        accept: ACCEPT,
        "content-type": "application/json",
        ...(sid !== undefined && { "mcp-session-id": sid }),
      },
      body: JSON.stringify(body),
    });
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    },
  });
  const sid = init.headers.get("mcp-session-id") ?? "";
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  const res = await post(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search", arguments: { vault: "v", query: "anything" } },
    },
    sid,
  );
  return res.text();
}

for (const status of [400, 500]) {
  test(`a provider ${status} body reaches the log and no client, REST and MCP`, async () => {
    const { app, provider, logged } = await fixture();
    provider.failWith = status;

    const res = await app.request("/v1/vaults/v/search", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "rid-embed" },
      body: JSON.stringify({ query: "anything" }),
    });
    const restText = await res.text();
    expect(res.status).toBe(502);
    expect(JSON.parse(restText)).toEqual({
      error: {
        code: "embedder_failed",
        message: "the embedding provider failed",
        details: { requestId: "rid-embed" },
      },
    });

    const mcpText = await mcpSearch(app);
    const result = (JSON.parse(mcpText) as { result: { content: { text: string }[] } }).result;
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "embedder_failed",
      message: "the embedding provider failed",
    });

    expect(restText).not.toContain(MARKER);
    expect(mcpText).not.toContain(MARKER);
    const causes = logged.filter(
      (l) => l.level === "error" && String(l.fields.error).includes(MARKER),
    );
    expect(causes.map((l) => l.fields.requestId ?? l.fields.tool)).toEqual(["rid-embed", "search"]);
  });
}
