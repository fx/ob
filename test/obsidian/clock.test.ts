import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { createLogger } from "../../src/log.ts";
import { startSupervisor } from "../../src/obsidian/index.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";
import { createFakeWatchdogFs } from "../helpers/fakeWatchdogFs.ts";
import { TEST_SYNC_HEALTH } from "../helpers/vaultStatus.ts";

const realDateNow = Date.now;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  Date.now = realDateNow;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("a wall-clock jump of an hour either way never reads as sync-log silence", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-clock-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const cfg: Config = {
    obsidianAuthToken: "tk",
    vaults: [{ name: "v", slug: "v" }],
    dataDir,
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "x",
    logLevel: "error",
    syncConfigEnv: {},
    syncWatchdog: { stallTimeoutMs: 60_000, pollIntervalMs: 10, logTail: false },
    syncHealth: TEST_SYNC_HEALTH,
  };
  const syncDir = "/cfg/obsidian-headless/sync";
  const fs = createFakeWatchdogFs();
  fs.addDir(syncDir, ["aaa"]);
  fs.write(
    join(syncDir, "aaa", "config.json"),
    JSON.stringify({ vaultPath: join(dataDir, "vaults", "v") }),
    1,
  );
  fs.write(join(syncDir, "aaa", "sync.log"), "", 1_000);

  const kills: NodeJS.Signals[] = [];
  const sp = createFakeSpawner();
  sp.enqueue({ exitCode: 0 });
  let release!: (code: number) => void;
  sp.enqueue({
    exitWhen: new Promise<number>((r) => {
      release = r;
    }),
    onKill: (signal) => {
      kills.push(signal);
      release(143);
    },
  });
  let wallClockOffsetMs = 0;
  Date.now = (): number => realDateNow() + wallClockOffsetMs;
  const sup = await startSupervisor(cfg, {
    logger: createLogger({ level: "error", write: () => undefined }),
    spawner: sp,
    skipAuthBootstrap: true,
    xdgConfigHome: "/cfg",
    watchdogFs: fs,
    stopGraceMs: 1,
  });
  cleanups.push(() => sup.stop());
  await waitUntil(() => sup.get("v")?.watchdog.state === "armed", "watchdog armed");

  wallClockOffsetMs = 3_600_000;
  await Bun.sleep(150);
  wallClockOffsetMs = -3_600_000;
  await Bun.sleep(150);

  expect(kills).toEqual([]);
  expect(sup.get("v")?.watchdog.stallKills).toBe(0);
  expect(sup.get("v")?.state).toBe("running");
  await sup.stop();
  expect(kills).toEqual(["SIGTERM"]);
});
