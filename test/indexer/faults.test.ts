import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import { buildHttpApp } from "../../src/http/index.ts";
import { type Indexer, VaultIndexUnavailableError, startIndexer } from "../../src/indexer/index.ts";
import { scanVault } from "../../src/indexer/scanner.ts";
import {
  StoreDimensionMismatchError,
  type VaultStore,
  openVaultStore,
} from "../../src/indexer/store.ts";
import { startWatcher } from "../../src/indexer/watcher.ts";
import { type Logger, createLogger } from "../../src/log.ts";
import type { Supervisor } from "../../src/obsidian/index.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF, makeVaultStatus } from "../helpers/vaultStatus.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function makeConfig(dataDir: string): Config {
  return {
    obsidianAuthToken: undefined,
    vaults: [
      { name: "a", slug: "a" },
      { name: "b", slug: "b" },
    ],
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

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 25));
  }
}

function runningSupervisor(): Supervisor {
  const statuses = ["a", "b"].map((slug) => makeVaultStatus({ slug, state: "running" }));
  return {
    list: () => statuses.slice(),
    get: (slug) => statuses.find((s) => s.slug === slug) ?? null,
    stop: async () => undefined,
  };
}

async function seededDataDir(label: string): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), `ob-faults-${label}-`));
  for (const slug of ["a", "b"]) {
    mkdirSync(join(dataDir, "vaults", slug), { recursive: true });
    writeFileSync(
      join(dataDir, "vaults", slug, `${slug}.md`),
      `# ${slug}\n\nnote of vault ${slug}\n`,
    );
  }
  const first = await startIndexer(makeConfig(dataDir), {
    logger: silent(),
    embedder: buildHashEmbedder(4),
  });
  await waitFor(() => first.list().every((s) => s.state === "ready" && s.documents === 1));
  await first.stop();
  return dataDir;
}

function tableDir(dataDir: string, slug: string): string {
  return join(dataDir, "lancedb", `${slug}.lance`);
}

type StoreMethod = "fingerprints" | "chunkCount" | "fingerprint" | "sweep";

interface Recorder {
  watching: boolean;
  late: string[];
  closed: boolean;
}

function failing(store: VaultStore, method: StoreMethod, rec: Recorder): VaultStore {
  let listings = 0;
  const fail = (name: string): boolean => {
    if (name === method) return true;
    if (method === "sweep" && name === "fingerprints") return ++listings === 2;
    return false;
  };
  const target = store as unknown as Record<string, unknown>;
  const wrapped: Record<string, unknown> = { dim: store.dim };
  for (const name of Object.keys(target)) {
    const value = target[name];
    if (typeof value !== "function") continue;
    wrapped[name] = (...args: unknown[]) => {
      if (name === "close") rec.closed = true;
      else if (rec.watching) rec.late.push(name);
      if (fail(name)) return Promise.reject(new Error(`${name} unreadable`));
      return (value as (...a: unknown[]) => unknown)(...args);
    };
  }
  return wrapped as unknown as VaultStore;
}

async function expectRefused(indexer: Indexer): Promise<void> {
  const status = indexer.status("a");
  expect(status?.documents).toBe(0);
  expect(status?.unindexed).toBe(0);
  expect(status?.pending).toBe(0);
  await expect(indexer.search("a", "note")).rejects.toBeInstanceOf(VaultIndexUnavailableError);
  await expect(indexer.search("a", "note", { mode: "fts" })).rejects.toBeInstanceOf(
    VaultIndexUnavailableError,
  );
  await expect(indexer.tags("a")).rejects.toBeInstanceOf(VaultIndexUnavailableError);
  await expect(indexer.indexedPaths("a", "")).rejects.toBeInstanceOf(VaultIndexUnavailableError);
  await expect(indexer.reindex("a", vaultPath("a.md"))).rejects.toBeInstanceOf(
    VaultIndexUnavailableError,
  );
  await expect(indexer.drop("a", vaultPath("a.md"))).rejects.toBeInstanceOf(
    VaultIndexUnavailableError,
  );
  await expect(indexer.dropHidden("a", vaultPath(".x/a.md"))).rejects.toBeInstanceOf(
    VaultIndexUnavailableError,
  );
}

async function expectOnlyAFails(dataDir: string, indexer: Indexer): Promise<void> {
  await waitFor(() => {
    const a = indexer.status("a")?.state;
    const b = indexer.status("b")?.state;
    return (a === "failed" || a === "ready") && b === "ready";
  });
  expect(indexer.status("a")?.state).toBe("failed");
  await expectRefused(indexer);
  expect(indexer.status("b")?.state).toBe("ready");
  expect(indexer.status("b")?.documents).toBe(1);
  const hits = await indexer.search("b", "note of vault b");
  expect(hits.map((h) => h.path)).toEqual(["b.md"]);
  writeFileSync(join(dataDir, "vaults", "b", "new.md"), "# new\n\nfresh in b\n");
  expect(await indexer.reindex("b", vaultPath("new.md"))).toEqual({ indexed: true });
  const app = buildHttpApp({ supervisor: runningSupervisor(), indexer });
  const res = await app.request("/readyz");
  expect(res.status).toBe(503);
}

describe("fault table: a store that cannot be read fails its vault and only its vault", () => {
  const injected: ("open" | StoreMethod)[] = [
    "open",
    "fingerprints",
    "chunkCount",
    "sweep",
    "fingerprint",
  ];
  for (const method of injected) {
    test(`store ${method} fails`, async () => {
      const dataDir = await seededDataDir(`inject-${method}`);
      writeFileSync(join(dataDir, "vaults", "a", "changed.md"), "# changed\n\nnew\n");
      const rec: Recorder = { watching: false, late: [], closed: false };
      const indexer = await startIndexer(makeConfig(dataDir), {
        logger: silent(),
        embedder: buildHashEmbedder(4),
        openStore: async (c, v, d) => {
          if (v.slug === "a" && method === "open") throw new Error("open unreadable");
          const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
          return v.slug === "a" && method !== "open" ? failing(store, method, rec) : store;
        },
      });
      cleanup.push(() => indexer.stop());
      await waitFor(() => indexer.status("a")?.state === "failed");
      if (method !== "open") await waitFor(() => rec.closed);
      rec.watching = true;
      await expectOnlyAFails(dataDir, indexer);
      expect(rec.late).toEqual([]);
      expect(rec.closed).toBe(method !== "open");
    }, 30_000);
  }

  test("an initial scan that fails tears its vault down", async () => {
    const dataDir = await seededDataDir("scan-throws");
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      scanVault: async (root, process, opts) => {
        if (root.endsWith(join("vaults", "a"))) throw new Error("scan unreadable");
        return scanVault(root, process, opts);
      },
    });
    cleanup.push(() => indexer.stop());
    await expectOnlyAFails(dataDir, indexer);
  }, 30_000);

  const damage: Record<string, (dataDir: string) => void> = {
    "truncated data": (dataDir) => {
      const data = join(tableDir(dataDir, "a"), "data");
      for (const f of readdirSync(data)) {
        const p = join(data, f);
        truncateSync(p, Math.floor(statSync(p).size / 2));
      }
    },
    "missing data": (dataDir) => {
      rmSync(join(tableDir(dataDir, "a"), "data"), { recursive: true });
    },
    "missing versions": (dataDir) => {
      rmSync(join(tableDir(dataDir, "a"), "_versions"), { recursive: true });
    },
  };
  for (const [label, harm] of Object.entries(damage)) {
    test(`a table with ${label}`, async () => {
      const dataDir = await seededDataDir(label.replace(/ /g, "-"));
      harm(dataDir);
      const indexer = await startIndexer(makeConfig(dataDir), {
        logger: silent(),
        embedder: buildHashEmbedder(4),
      });
      cleanup.push(() => indexer.stop());
      await expectOnlyAFails(dataDir, indexer);
    }, 30_000);
  }

  test("a vault folder that cannot be created fails that vault", async () => {
    const dataDir = await seededDataDir("mkdir");
    rmSync(join(dataDir, "vaults", "a"), { recursive: true });
    writeFileSync(join(dataDir, "vaults", "a"), "not a folder");
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    cleanup.push(() => indexer.stop());
    await expectOnlyAFails(dataDir, indexer);
  }, 30_000);
});

interface Held {
  readonly events: string[];
  readonly entered: Promise<void>;
  release(): void;
}

function holdingSearch(store: VaultStore): { store: VaultStore; held: Held } {
  const events: string[] = [];
  let enter = (): void => undefined;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  let release = (): void => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let closed = false;
  const afterClose = (name: string): void => {
    if (!closed) return;
    events.push(`${name} after close`);
    throw new Error("store closed");
  };
  const wrapped: VaultStore = {
    ...store,
    tagCounts: async (...args) => {
      afterClose("tags");
      return store.tagCounts(...args);
    },
    indexedPaths: async (...args) => {
      afterClose("paths");
      return store.indexedPaths(...args);
    },
    searchHybrid: async (...args) => {
      afterClose("search");
      events.push("search start");
      enter();
      await gate;
      const hits = await store.searchHybrid(...args);
      events.push("search end");
      return hits;
    },
    close: async () => {
      events.push("close");
      closed = true;
      await store.close();
    },
  };
  return { store: wrapped, held: { events, entered, release } };
}

async function expectStopped(indexer: Indexer, slug: string): Promise<void> {
  const refused = async (call: Promise<unknown>): Promise<void> => {
    await expect(call).rejects.toBeInstanceOf(VaultIndexUnavailableError);
  };
  await refused(indexer.search(slug, "note", { mode: "fts" }));
  await refused(indexer.tags(slug));
  await refused(indexer.indexedPaths(slug, ""));
  await refused(indexer.reindex(slug, vaultPath("a.md")));
  await refused(indexer.drop(slug, vaultPath("a.md")));
  await refused(indexer.dropHidden(slug, vaultPath(".x/a.md")));
}

describe("an index call in progress keeps its vault's store open", () => {
  test("a scan that fails closes the store only after a running search settles", async () => {
    const dataDir = await seededDataDir("held-scan");
    let held: Held | undefined;
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      openStore: async (c, v, d) => {
        const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
        if (v.slug !== "a") return store;
        const h = holdingSearch(store);
        held = h.held;
        return h.store;
      },
      scanVault: async (root, process, opts) => {
        if (!root.endsWith(join("vaults", "a"))) return scanVault(root, process, opts);
        await held?.entered;
        throw new Error("scan unreadable");
      },
    });
    cleanup.push(() => indexer.stop());
    const search = indexer.search("a", "note", { mode: "fts" });
    await waitFor(() => indexer.status("a")?.state === "failed");
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(held?.events).toEqual(["search start"]);
    await expect(indexer.search("a", "note")).rejects.toBeInstanceOf(VaultIndexUnavailableError);
    await expect(indexer.reindex("a", vaultPath("a.md"))).rejects.toBeInstanceOf(
      VaultIndexUnavailableError,
    );
    held?.release();
    await search;
    await waitFor(() => held?.events.includes("close") === true);
    expect(held?.events).toEqual(["search start", "search end", "close"]);
    await expectStopped(indexer, "a");
    expect(held?.events).toEqual(["search start", "search end", "close"]);
  }, 30_000);

  test("a call that arrives while shutdown waits for the initial scan is refused", async () => {
    const dataDir = await seededDataDir("held-stop-scan");
    let held: Held | undefined;
    let scanEntered = (): void => undefined;
    const entered = new Promise<void>((r) => {
      scanEntered = r;
    });
    let releaseScan = (): void => undefined;
    const scanGate = new Promise<void>((r) => {
      releaseScan = r;
    });
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      openStore: async (c, v, d) => {
        const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
        if (v.slug !== "a") return store;
        const h = holdingSearch(store);
        held = h.held;
        return h.store;
      },
      scanVault: async (root, process, opts) => {
        if (root.endsWith(join("vaults", "a"))) {
          scanEntered();
          await scanGate;
        }
        return scanVault(root, process, opts);
      },
    });
    await entered;
    const stopped = indexer.stop();
    await new Promise<void>((r) => setTimeout(r, 100));
    const late = indexer.search("a", "note", { mode: "fts" });
    const lateSettled = late.then(
      () => "resolved",
      (e: unknown) => e,
    );
    held?.release();
    releaseScan();
    await stopped;
    expect(await lateSettled).toBeInstanceOf(VaultIndexUnavailableError);
    expect(held?.events).toEqual(["close"]);
    await expectStopped(indexer, "a");
    expect(held?.events).toEqual(["close"]);
  }, 30_000);

  test("stopping the indexer closes the store only after a running search settles", async () => {
    const dataDir = await seededDataDir("held-stop");
    let held: Held | undefined;
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      openStore: async (c, v, d) => {
        const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
        if (v.slug !== "a") return store;
        const h = holdingSearch(store);
        held = h.held;
        return h.store;
      },
    });
    await waitFor(() => indexer.list().every((s) => s.state === "ready"));
    const search = indexer.search("a", "note", { mode: "fts" });
    await held?.entered;
    const stopped = indexer.stop();
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(held?.events).toEqual(["search start"]);
    await expect(indexer.tags("a")).rejects.toBeInstanceOf(VaultIndexUnavailableError);
    held?.release();
    await search;
    await stopped;
    expect(held?.events).toEqual(["search start", "search end", "close"]);
    await expectStopped(indexer, "a");
    await expectStopped(indexer, "b");
    expect(held?.events).toEqual(["search start", "search end", "close"]);
  }, 30_000);
});

describe("a startup that fails closes each started vault's store after its scan settles", () => {
  test("a watcher that cannot start fails only its vault and closes its store", async () => {
    const dataDir = await seededDataDir("watcher-throws");
    const closed: string[] = [];
    const indexer = await startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      openStore: async (c, v, d) => {
        const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
        return {
          ...store,
          close: async () => {
            closed.push(v.slug);
            await store.close();
            if (v.slug === "a") throw new Error("close failed");
          },
        };
      },
      startWatcher: (root, onEvent, opts) => {
        if (root.endsWith(join("vaults", "a"))) throw new Error("watch limit reached");
        return startWatcher(root, onEvent, opts);
      },
    });
    cleanup.push(() => indexer.stop());
    expect(closed).toEqual(["a"]);
    await expectOnlyAFails(dataDir, indexer);
    await indexer.stop();
    expect(closed).toEqual(["a", "b"]);
  }, 30_000);

  test("a later vault's dimension mismatch waits for an earlier vault's running lookup", async () => {
    const dataDir = await seededDataDir("startup-mismatch");
    const events: string[] = [];
    let enter = (): void => undefined;
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const starting = startIndexer(makeConfig(dataDir), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
      openStore: async (c, v, d) => {
        if (v.slug === "b") {
          await entered;
          throw new StoreDimensionMismatchError(8, d);
        }
        const store = await openVaultStore({ dataDir: c.dataDir, slug: v.slug, dim: d });
        return {
          ...store,
          fingerprint: async (path) => {
            events.push("lookup start");
            enter();
            await gate;
            const fp = await store.fingerprint(path);
            events.push("lookup end");
            return fp;
          },
          close: async () => {
            events.push("close");
            await store.close();
          },
        };
      },
    });
    const outcome = starting.then(
      () => "started",
      (e: unknown) => e,
    );
    await entered;
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(events).toEqual(["lookup start"]);
    release();
    expect(await outcome).toBeInstanceOf(StoreDimensionMismatchError);
    expect(events).toEqual(["lookup start", "lookup end", "close"]);
  }, 30_000);
});
