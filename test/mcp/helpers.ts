import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import { buildHttpApp } from "../../src/http/index.ts";
import { type Indexer, startIndexer } from "../../src/indexer/index.ts";
import type { Logger } from "../../src/log.ts";
import { buildToolRegistry } from "../../src/mcp/index.ts";
import { type ResourceHandler, buildResourceHandler } from "../../src/mcp/resources.ts";
import { type ToolRegistry, buildMcpServer } from "../../src/mcp/server.ts";
import type { ToolDefinition } from "../../src/mcp/tool.ts";
import type { Supervisor, VaultStatus } from "../../src/obsidian/index.ts";
import type { PathOpHooks, VaultDescriptor, VaultServiceDeps } from "../../src/vault/files.ts";
import type { GrepWorkerHandle } from "../../src/vault/grep.ts";
import { stopWhenSettled } from "../helpers/indexer.ts";
import { tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF, makeVaultStatus } from "../helpers/vaultStatus.ts";

function silent(): Logger {
  return {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function fakeSupervisor(statuses: VaultStatus[]): Supervisor {
  return {
    list: () => statuses.slice(),
    get: (slug) => statuses.find((s) => s.slug === slug) ?? null,
    stop: async () => undefined,
  };
}

export interface McpFixture {
  readonly app: Hono;
  readonly indexer: Indexer;
  readonly dataDir: string;
  readonly slug: string;
  readonly vaultRoot: string;
  readonly registry: ToolRegistry;
  readonly resources: ResourceHandler;
  readonly serviceDeps: VaultServiceDeps;
  readonly stop: () => Promise<void>;
  callTool(name: string, args: unknown): Promise<{ isError?: boolean; parsed: unknown }>;
}

export interface McpFixtureOptions {
  readonly label?: string;
  readonly slugs?: readonly string[];
  readonly clock?: () => number;
  readonly hooks?: PathOpHooks;
  readonly logger?: Logger;
  readonly spawnGrepWorker?: () => GrepWorkerHandle;
}

export async function makeMcpFixture(opts: McpFixtureOptions = {}): Promise<McpFixture> {
  const label = opts.label ?? "mcp";
  const dataDir = tempDir(label);
  const slugs = opts.slugs ?? ["v"];
  const slug = slugs[0] ?? "";
  for (const s of slugs) mkdirSync(join(dataDir, "vaults", s), { recursive: true });
  const vaultRoot = slug === "" ? dataDir : join(dataDir, "vaults", slug);

  const cfg: Config = {
    obsidianAuthToken: undefined,
    vaults: slugs.map((s) => ({ name: s, slug: s })),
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

  const indexer = await startIndexer(cfg, {
    logger: silent(),
    embedder: buildHashEmbedder(8),
  });

  const supervisor = fakeSupervisor(
    slugs.map((s) =>
      makeVaultStatus({
        slug: s,
        consecutiveFailures: 2,
        lastSyncActivityAt: 1_700_000_000_000,
        watchdog: {
          state: "tailing",
          logPath: `/cfg/obsidian-headless/sync/${s}/sync.log`,
          thresholdMs: 300_000,
          pollIntervalMs: 30_000,
          stallKills: 0,
        },
      }),
    ),
  );

  const logger = opts.logger ?? silent();
  const app = buildHttpApp({
    supervisor,
    indexer,
    config: cfg,
    logger,
    ...(opts.clock !== undefined && { clock: opts.clock }),
    ...(opts.hooks !== undefined && { hooks: opts.hooks }),
    ...(opts.spawnGrepWorker !== undefined && { spawnGrepWorker: opts.spawnGrepWorker }),
  });

  const lookup = (s: string): VaultDescriptor | null => {
    if (!slugs.includes(s)) return null;
    return { slug: s, name: s, root: join(dataDir, "vaults", s) };
  };
  const serviceDeps: VaultServiceDeps = {
    vault: lookup,
    indexer,
    logger,
    ...(opts.hooks !== undefined && { hooks: opts.hooks }),
    ...(opts.spawnGrepWorker !== undefined && { spawnGrepWorker: opts.spawnGrepWorker }),
  };
  const registry = buildToolRegistry({
    ...serviceDeps,
    supervisor,
    indexer,
    logger,
  });
  const resources = buildResourceHandler(serviceDeps, () => slugs);

  return {
    app,
    indexer,
    dataDir,
    slug,
    vaultRoot,
    registry,
    resources,
    serviceDeps,
    stop: (): Promise<void> => stopWhenSettled(indexer, slugs),
    callTool: async (
      name: string,
      args: unknown,
    ): Promise<{ isError?: boolean; parsed: unknown }> => {
      const t = registry.get(name);
      if (t === undefined) throw new Error(`tool ${name} not registered`);
      const r = (await t.call(args)) as {
        isError?: boolean;
        content: readonly { type: string; text: string }[];
      };
      const text = r.content[0]?.text ?? "";
      return r.isError === true
        ? { isError: true, parsed: JSON.parse(text) }
        : { parsed: JSON.parse(text) };
    },
  };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  pollMs = 25,
): Promise<void> {
  const start = Date.now();
  while (true) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, pollMs));
  }
}

export function serverFor(fx: McpFixture): ReturnType<typeof buildMcpServer> {
  return buildMcpServer(fx.registry, fx.resources);
}

export type { ToolDefinition };
