import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import { startIndexer } from "../../src/indexer/index.ts";
import { scanVault } from "../../src/indexer/scanner.ts";
import { type VaultStore, openVaultStore } from "../../src/indexer/store.ts";
import { startWatcher } from "../../src/indexer/watcher.ts";
import { createLogger } from "../../src/log.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";

const logger = createLogger({ level: "error", write: () => undefined });
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function config(): Config {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-indexer-stop-"));
  mkdirSync(join(dataDir, "vaults", "v"), { recursive: true });
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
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

function trackedStore(
  closed: string[],
): (cfg: Config, vault: { slug: string }, dim: number) => Promise<VaultStore> {
  return async (cfg, vault, dim) => {
    const store = await openVaultStore({ dataDir: cfg.dataDir, slug: vault.slug, dim, logger });
    return {
      ...store,
      close: async (): Promise<void> => {
        await store.close();
        closed.push(vault.slug);
      },
    };
  };
}

const neverReady = (() => ({
  on: (): void => undefined,
  once: (): void => undefined,
  close: async (): Promise<void> => undefined,
})) as unknown as typeof import("chokidar").watch;

test("stop before the watcher is ready resolves at once and closes the store", async () => {
  const closed: string[] = [];
  const indexer = await startIndexer(config(), {
    logger,
    embedder: buildHashEmbedder(4),
    openStore: trackedStore(closed),
    startWatcher: (root, onEvent, opts) =>
      startWatcher(root, onEvent, { ...opts, watchImpl: neverReady }),
  });
  expect(indexer.status("v")?.state).toBe("starting");
  const began = performance.now();
  await indexer.stop();
  expect(performance.now() - began).toBeLessThan(2_000);
  expect(closed).toEqual(["v"]);
  expect(indexer.status("v")?.state).toBe("starting");
}, 20_000);

test("stop during the initial scan ends it after the file in progress and closes the store", async () => {
  const cfg = config();
  const root = join(cfg.dataDir, "vaults", "v");
  for (let i = 0; i < 8; i++) writeFileSync(join(root, `n${i}.md`), `# N${i}\n\nbody ${i}\n`);
  const closed: string[] = [];
  let inScan!: () => void;
  const scanning = new Promise<void>((r) => {
    inScan = r;
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const processed: string[] = [];
  const indexer = await startIndexer(cfg, {
    logger,
    embedder: buildHashEmbedder(4),
    openStore: trackedStore(closed),
    scanVault: (scanRoot, processFile, opts) =>
      scanVault(
        scanRoot,
        async (file, content, sha) => {
          processed.push(file.relPath);
          inScan();
          await gate;
          await processFile(file, content, sha);
        },
        { ...opts, concurrency: 1 },
      ),
  });
  await scanning;
  const stopped = indexer.stop();
  release();
  await stopped;
  expect(processed).toHaveLength(1);
  expect(closed).toEqual(["v"]);
  expect(indexer.status("v")?.state).toBe("scanning");
}, 20_000);
