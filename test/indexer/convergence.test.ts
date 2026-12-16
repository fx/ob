import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHashEmbedder } from "../../src/embeddings/fake.ts";
import type { Embedder } from "../../src/embeddings/index.ts";
import { type Indexer, startIndexer } from "../../src/indexer/index.ts";
import { readIndexable, scanVault, walkVault } from "../../src/indexer/scanner.ts";
import { openVaultStore } from "../../src/indexer/store.ts";
import { type Logger, createLogger } from "../../src/log.ts";
import { startSupervisor } from "../../src/obsidian/index.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";

function silent(): Logger {
  return createLogger({ level: "error", write: () => undefined });
}

function tmpDataDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `ob-converge-${label}-`));
}

function makeConfig(over: Partial<Config> = {}): Config {
  return {
    obsidianAuthToken: undefined,
    vaults: [{ name: "v", slug: "v" }],
    dataDir: "/tmp/will-be-overridden",
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "x",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
    ...over,
  };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  pollMs = 25,
): Promise<void> {
  const start = Date.now();
  while (true) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, pollMs));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function sha(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function diskHashes(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of walkVault(root)) out.set(f.relPath, sha(readFileSync(f.absPath, "utf8")));
  return out;
}

async function storedHashes(dataDir: string, slug: string): Promise<Map<string, string>> {
  const store = await openVaultStore({ dataDir, slug, dim: 4 });
  try {
    const out = new Map<string, string>();
    for (const [path, fp] of await store.fingerprints()) out.set(path, fp.sha256);
    return out;
  } finally {
    store.close();
  }
}

function sameMap(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PATHS = ["a.md", "b.md", "sub/c.md", "sub/d.md", "e.md", "sub/deep/f.md"];
const DAY_S = 24 * 60 * 60;

async function editFromOutside(root: string, seed: number, ops: number): Promise<void> {
  const rand = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const existing = (): string[] => PATHS.filter((p) => existsSync(join(root, p)));
  const write = (rel: string, i: number): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), `# Note ${seed}-${i}\n\nbody ${rand().toString(36)}\n`);
  };
  const ageBy = (rel: string): void => {
    const t = Date.now() / 1000 - DAY_S * (1 + rand() * 30);
    utimesSync(join(root, rel), t, t);
  };
  for (let i = 0; i < ops; i++) {
    const r = rand();
    const have = existing();
    if (r < 0.35 || have.length === 0) {
      write(pick(PATHS), i);
    } else if (r < 0.6) {
      const rel = pick(PATHS);
      write(rel, i);
      ageBy(rel);
    } else if (r < 0.72) {
      rmSync(join(root, pick(have)));
    } else if (r < 0.88) {
      const from = pick(have);
      const to = pick(PATHS);
      if (from !== to) {
        mkdirSync(dirname(join(root, to)), { recursive: true });
        renameSync(join(root, from), join(root, to));
      }
    } else {
      ageBy(pick(have));
    }
    await sleep(Math.floor(rand() * 60));
  }
}

function convergenceSeeds(): number[] {
  const raw = process.env.CONVERGENCE_SEEDS;
  if (raw === undefined || raw.trim() === "") return [7];
  return raw
    .split(",")
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

async function startVault(label: string, embedder: Embedder = buildHashEmbedder(4)) {
  const dataDir = tmpDataDir(label);
  const root = join(dataDir, "vaults", "v");
  mkdirSync(root, { recursive: true });
  const indexer = await startIndexer(makeConfig({ dataDir }), {
    logger: silent(),
    embedder,
    retryBaseMs: 50,
    retryMaxMs: 400,
  });
  cleanup.push(async () => indexer.stop());
  await waitFor(() => indexer.status("v")?.state === "ready");
  return { dataDir, root, indexer };
}

async function expectConverged(dataDir: string, root: string): Promise<void> {
  let disk = new Map<string, string>();
  let stored = new Map<string, string>();
  try {
    await waitFor(
      async () => {
        disk = diskHashes(root);
        stored = await storedHashes(dataDir, "v");
        return sameMap(disk, stored);
      },
      15_000,
      200,
    );
  } catch {
    expect(Object.fromEntries(stored)).toEqual(Object.fromEntries(disk));
  }
}

function outage(): Embedder & { up: boolean } {
  const base = buildHashEmbedder(4);
  const e = {
    dim: 4,
    up: true,
    embed(texts: string[]): Promise<Float32Array[]> {
      if (!e.up) return Promise.reject(new Error("embedder down"));
      return base.embed(texts);
    },
  };
  return e;
}

describe("convergence: the index follows the files", () => {
  for (const seed of convergenceSeeds()) {
    test(`random outside edits converge without a restart (seed ${seed})`, async () => {
      const { dataDir, root } = await startVault(`seed-${seed}`);
      await editFromOutside(root, seed, 40);
      await expectConverged(dataDir, root);
    }, 60_000);

    test(`edits during an embedder outage longer than the edits converge (seed ${seed})`, async () => {
      const embedder = outage();
      const { dataDir, root, indexer } = await startVault(`outage-${seed}`, embedder);
      embedder.up = false;
      await editFromOutside(root, seed, 40);
      if (diskHashes(root).size > 0) {
        await waitFor(() => (indexer.status("v")?.unindexed ?? 0) > 0);
      }
      await sleep(500);
      expect(indexer.status("v")?.state).toBe("ready");
      embedder.up = true;
      await expectConverged(dataDir, root);
      await waitFor(() => indexer.status("v")?.unindexed === 0);
    }, 60_000);
  }

  test("scenario: older revision restored", async () => {
    const { root, indexer } = await startVault("restore");
    mkdirSync(join(root, "notes"), { recursive: true });
    writeFileSync(join(root, "notes/a.md"), "# A\n\nalpha original text\n");
    await waitFor(async () => {
      const hits = await indexer.search("v", "alpha");
      return hits.some((h) => h.text.includes("alpha"));
    });
    writeFileSync(join(root, "notes/a.md"), "# A\n\nbravo restored text\n");
    const dayAgo = Date.now() / 1000 - DAY_S;
    utimesSync(join(root, "notes/a.md"), dayAgo, dayAgo);
    await waitFor(async () => {
      const hits = await indexer.search("v", "bravo");
      return (
        hits.some((h) => h.text.includes("bravo")) && !hits.some((h) => h.text.includes("alpha"))
      );
    });
  }, 30_000);

  test("an API reindex of a restored revision stores the new content", async () => {
    const { dataDir, root, indexer } = await startVault("restore-api");
    writeFileSync(join(root, "a.md"), "# A\n\nfirst\n");
    expect(await indexer.reindex("v", vaultPath("a.md"))).toEqual({ indexed: true });
    writeFileSync(join(root, "a.md"), "# A\n\nsecond\n");
    const dayAgo = Date.now() / 1000 - DAY_S;
    utimesSync(join(root, "a.md"), dayAgo, dayAgo);
    expect(await indexer.reindex("v", vaultPath("a.md"))).toEqual({ indexed: true });
    const stored = await storedHashes(dataDir, "v");
    expect(stored.get("a.md")).toBe(sha("# A\n\nsecond\n"));
  }, 30_000);
});

describe("initial scan", () => {
  test("a restart of an unchanged vault with sub-millisecond times opens no note", async () => {
    const dataDir = tmpDataDir("restart");
    const root = join(dataDir, "vaults", "v");
    mkdirSync(join(root, "sub"), { recursive: true });
    const rels = ["a.md", "b.md", "sub/c.md"];
    rels.forEach((rel, i) => {
      writeFileSync(join(root, rel), `# ${rel}\n\nbody ${i}\n`);
      const t = 1_700_000_000.1234567 + i;
      utimesSync(join(root, rel), t, t);
    });
    expect(statSync(join(root, "a.md")).mtimeMs % 1).not.toBe(0);
    const first = await startIndexer(makeConfig({ dataDir }), {
      logger: silent(),
      embedder: buildHashEmbedder(4),
    });
    await waitFor(() => first.status("v")?.state === "ready");
    expect(first.status("v")?.documents).toBe(3);
    await first.stop();

    let reads = 0;
    let embeds = 0;
    const base = buildHashEmbedder(4);
    const second = await startIndexer(makeConfig({ dataDir }), {
      logger: silent(),
      embedder: {
        dim: 4,
        embed: (texts) => {
          embeds++;
          return base.embed(texts);
        },
      },
      scanVault: (r, process, opts) =>
        scanVault(r, process, {
          ...opts,
          readFile: (abs) => {
            reads++;
            return readIndexable(r, relative(r, abs));
          },
        }),
    });
    cleanup.push(async () => second.stop());
    await waitFor(() => second.status("v")?.state === "ready");
    expect(reads).toBe(0);
    expect(embeds).toBe(0);
    expect(second.status("v")?.documents).toBe(3);
  }, 30_000);

  test("two vaults, a slow sync-setup, an empty data folder: both notes are found without a restart", async () => {
    const dataDir = tmpDataDir("two-vaults");
    const home = tmpDataDir("two-vaults-home");
    const cfg = makeConfig({
      dataDir,
      obsidianAuthToken: "abc",
      vaults: [
        { name: "a", slug: "a" },
        { name: "b", slug: "b" },
      ],
    });
    let openSetup!: () => void;
    const setupGate = new Promise<number>((r) => {
      openSetup = () => r(0);
    });
    const sp = createFakeSpawner();
    for (let i = 0; i < 20; i++) {
      sp.enqueue((call) => {
        const verb = call.args[0];
        if (verb === "sync-status") return { exitCode: 1 };
        if (verb === "sync-setup" && call.args.includes("a")) return { exitWhen: setupGate };
        if (verb === "sync") {
          let exit!: (code: number) => void;
          const exited = new Promise<number>((r) => {
            exit = r;
          });
          return { exitWhen: exited, onKill: () => exit(0) };
        }
        return { exitCode: 0 };
      });
    }
    const supervisor = await startSupervisor(cfg, {
      logger: silent(),
      spawner: sp,
      sleep: async () => undefined,
      skipAuthBootstrap: true,
      xdgConfigHome: home,
      homeDir: home,
    });
    cleanup.push(async () => supervisor.stop());
    const indexer = await startIndexer(cfg, { logger: silent(), embedder: buildHashEmbedder(4) });
    cleanup.push(async () => indexer.stop());
    await waitFor(
      () => indexer.status("a")?.state === "ready" && indexer.status("b")?.state === "ready",
    );
    expect(statSync(join(dataDir, "vaults", "b")).mode & 0o777).toBe(0o700);
    openSetup();
    await waitFor(() =>
      sp.calls.some((c) => c.args[0] === "sync" && c.args.includes(join(dataDir, "vaults", "b"))),
    );
    writeFileSync(join(dataDir, "vaults", "a", "note-a.md"), "# A\n\nfrom vault a\n");
    writeFileSync(join(dataDir, "vaults", "b", "note-b.md"), "# B\n\nfrom vault b\n");
    await waitFor(async () => {
      const a = await indexer.search("a", "vault a");
      const b = await indexer.search("b", "vault b");
      return a.some((h) => h.path === "note-a.md") && b.some((h) => h.path === "note-b.md");
    });
  }, 30_000);
});
