import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import { buildHttpApp } from "../../src/http/index.ts";
import { type Indexer, startIndexer } from "../../src/indexer/index.ts";
import type { Logger } from "../../src/log.ts";
import type { Supervisor, VaultStatus } from "../../src/obsidian/index.ts";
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

export function fakeSupervisor(statuses: VaultStatus[]): Supervisor {
  return {
    list: () => statuses.slice(),
    get: (slug) => statuses.find((s) => s.slug === slug) ?? null,
    stop: async () => undefined,
  };
}

export interface HttpFixture {
  readonly app: Hono;
  readonly indexer: Indexer;
  readonly dataDir: string;
  readonly slug: string;
  readonly vaultRoot: string;
  readonly stop: () => Promise<void>;
}

export async function makeHttpFixture(
  label = "http",
  status: Partial<VaultStatus> = {},
  opts: {
    readonly clock?: () => number;
    readonly seed?: (vaultRoot: string) => void;
    readonly embedder?: Embedder;
  } = {},
): Promise<HttpFixture> {
  const dataDir = tempDir(label);
  const slug = "v";
  const vaultRoot = join(dataDir, "vaults", slug);
  mkdirSync(vaultRoot, { recursive: true });
  opts.seed?.(vaultRoot);

  const cfg: Config = {
    obsidianAuthToken: undefined,
    vaults: [{ name: slug, slug }],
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
    embedder: opts.embedder ?? buildHashEmbedder(8),
  });

  const supervisor = fakeSupervisor([makeVaultStatus({ ...status, slug })]);

  const app = buildHttpApp({
    supervisor,
    indexer,
    config: cfg,
    logger: silent(),
    ...(opts.clock !== undefined && { clock: opts.clock }),
  });

  return {
    app,
    indexer,
    dataDir,
    slug,
    vaultRoot,
    stop: (): Promise<void> => stopWhenSettled(indexer, [slug]),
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
