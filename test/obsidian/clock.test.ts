import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { createLogger } from "../../src/log.ts";
import { startSupervisor } from "../../src/obsidian/index.ts";
import type { WatchdogFs } from "../../src/obsidian/watchdog.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";
import { createFakeWatchdogFs } from "../helpers/fakeWatchdogFs.ts";
import { tempDir } from "../helpers/tmp.ts";
import { TEST_SYNC_HEALTH } from "../helpers/vaultStatus.ts";
import { waitFor } from "../helpers/wait.ts";

const realDateNow = Date.now;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  Date.now = realDateNow;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

test("a wall-clock jump of an hour either way never reads as sync-log silence", async () => {
  const dataDir = tempDir("clock");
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
  let polls = 0;
  const counted: WatchdogFs = {
    ...fs,
    stat: (path) => {
      polls++;
      return fs.stat(path);
    },
  };
  const pollsAfter = async (): Promise<void> => {
    const from = polls;
    await waitFor(() => polls >= from + 2);
  };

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
    watchdogFs: counted,
    stopGraceMs: 1,
  });
  cleanups.push(() => sup.stop());
  await waitFor(() => sup.get("v")?.watchdog.state === "armed");

  wallClockOffsetMs = 3_600_000;
  await pollsAfter();
  wallClockOffsetMs = -3_600_000;
  await pollsAfter();

  expect(kills).toEqual([]);
  expect(sup.get("v")?.watchdog.stallKills).toBe(0);
  expect(sup.get("v")?.state).toBe("running");
  await sup.stop();
  expect(kills).toEqual(["SIGTERM"]);
});
