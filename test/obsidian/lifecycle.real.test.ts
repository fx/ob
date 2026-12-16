import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config/index.ts";
import { buildHttpService } from "../../src/http/index.ts";
import { createLogger } from "../../src/log.ts";
import { type Supervisor, type SupervisorDeps, startSupervisor } from "../../src/obsidian/index.ts";
import { type ScriptedOb, createScriptedOb, processAlive } from "../helpers/scriptedOb.ts";
import { TEST_SYNC_HEALTH, TEST_WATCHDOG_OFF } from "../helpers/vaultStatus.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Captured {
  readonly lines: string[];
  readonly records: () => Record<string, unknown>[];
}

function capture(): Captured {
  const lines: string[] = [];
  return {
    lines,
    records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

function scripted(): ScriptedOb {
  const ob = createScriptedOb();
  cleanups.push(() => ob.cleanup());
  return ob;
}

function config(slugs: readonly string[], over: Partial<Config> = {}): Config {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-lifecycle-real-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return {
    obsidianAuthToken: "tk",
    vaults: slugs.map((slug) => ({ name: slug, slug })),
    dataDir,
    httpPort: 0,
    httpHost: "127.0.0.1",
    embeddingProvider: "transformers",
    embeddingModel: "x",
    logLevel: "info",
    syncConfigEnv: {},
    syncWatchdog: TEST_WATCHDOG_OFF,
    syncHealth: TEST_SYNC_HEALTH,
    ...over,
  };
}

async function start(
  cfg: Config,
  ob: ScriptedOb,
  deps: Partial<SupervisorDeps> = {},
  log: Captured = capture(),
): Promise<Supervisor> {
  const sup = await startSupervisor(cfg, {
    logger: createLogger({ level: "info", write: (l) => log.lines.push(l) }),
    obBin: ob.bin,
    skipAuthBootstrap: true,
    ...deps,
  });
  cleanups.push(() => sup.stop());
  return sup;
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function startedSync(ob: ScriptedOb, slug: string): boolean {
  return ob.invocations().some((i) => i.command === "sync" && i.slug === slug);
}

describe("one-shot commands against a scripted ob", () => {
  test("a hung sync-status for the second of three vaults delays the third only by the limit", async () => {
    const ob = scripted();
    ob.plan("sync-status", "b", ["hang"]);
    const sup = await start(config(["a", "b", "c"]), ob, { oneShotTimeoutMs: 400 });
    await waitUntil(() => sup.get("c")?.state === "running", "vault c running");
    expect(sup.get("a")?.state).toBe("running");
    expect(sup.get("b")?.state).toBe("running");
    const hung = ob.invocations().find((i) => i.command === "sync-status" && i.slug === "b");
    expect(hung).toBeDefined();
    expect(processAlive(hung?.pid ?? 0)).toBe(false);
  }, 15_000);

  test("stop during a hung sync-status ends every child inside its budget", async () => {
    const ob = scripted();
    ob.plan("sync-status", "b", ["ignore-term", "ready", "hang"]);
    ob.plan("sync", null, ["ignore-term", "ready", "hang"]);
    const sup = await start(config(["a", "b", "c"]), ob, { stopGraceMs: 500 });
    await waitUntil(
      () => ob.ready().some((i) => i.command === "sync-status" && i.slug === "b"),
      "sync-status b ignoring SIGTERM",
    );
    await waitUntil(
      () => ob.ready().some((i) => i.command === "sync" && i.slug === "a"),
      "sync a ignoring SIGTERM",
    );
    const began = performance.now();
    await sup.stop();
    expect(performance.now() - began).toBeLessThan(2_500);
    for (const pid of ob.pids()) expect(processAlive(pid)).toBe(false);
    expect(startedSync(ob, "c")).toBe(false);
  }, 15_000);

  test("a failed setup logs its reason with the vault and never the password", async () => {
    const ob = scripted();
    ob.plan("sync-status", null, [
      "stdout=status hunter2-secret",
      "stderr=second-line seen",
      "exit=1",
    ]);
    ob.plan("sync-setup", null, ["args", "args-out", "stderr=remote vault not found", "exit=2"]);
    const log = capture();
    const cfg = config(["v"]);
    const sup = await start(
      { ...cfg, vaults: [{ name: "v", slug: "v", e2eePassword: "hunter2-secret\nsecond-line" }] },
      ob,
      { setupBackoff: { initialMs: 1, factor: 1, capMs: 1, maxAttempts: 1 } },
      log,
    );
    await waitUntil(() => sup.get("v")?.state === "failed", "vault v failed");
    const reason = log
      .records()
      .find((r) => r.msg === "ob output" && r.line === "remote vault not found");
    expect(reason).toMatchObject({ vault: "v", command: "sync-setup", stream: "stderr" });
    expect(log.lines.filter((l) => l.includes("--vault v")).length).toBe(2);
    expect(log.lines.join("\n")).not.toContain("hunter2-secret");
    expect(log.lines.join("\n")).not.toContain("second-line");
  }, 15_000);
});

describe("a one-shot that exits 0 on the stop signal", () => {
  for (const command of ["sync-status", "sync-setup"]) {
    test(`${command} ended by stop is cancelled, not a success`, async () => {
      const ob = scripted();
      if (command === "sync-setup") ob.plan("sync-status", null, ["exit=1"]);
      ob.plan(command, null, ["term-exit=0", "ready", "idle"]);
      const log = capture();
      const sup = await start(config(["v"]), ob, {}, log);
      await waitUntil(
        () => ob.ready().some((i) => i.command === command),
        `${command} exiting 0 on SIGTERM`,
      );
      await sup.stop();
      const msgs = log.records().map((r) => r.msg);
      expect(msgs).not.toContain("vault already configured");
      expect(msgs).not.toContain("sync-setup succeeded");
      expect(msgs).not.toContain("ob sync started");
      if (command === "sync-setup") expect(msgs).toContain("sync-setup cancelled by stop signal");
      expect(ob.invocations().map((i) => i.command)).not.toContain("sync");
    });
  }
});

describe("a one-shot stopped while its output drains", () => {
  test("a sync-status that exited 0 with its output still open does not mark the vault configured", async () => {
    const ob = scripted();
    ob.plan("sync-status", null, ["grandchild", "exit=0"]);
    const log = capture();
    const sup = await start(config(["v"]), ob, { outputDrainMs: 1_000 }, log);
    await waitUntil(() => {
      const status = ob.invocations().find((i) => i.command === "sync-status");
      return status !== undefined && !processAlive(status.pid);
    }, "sync-status exited");
    await Bun.sleep(50);
    await sup.stop();
    const msgs = log.records().map((r) => r.msg);
    expect(msgs).not.toContain("vault already configured");
    expect(msgs).toContain("sync-setup cancelled by stop signal");
    expect(ob.invocations().map((i) => i.command)).not.toContain("sync");
  }, 15_000);
});

describe("the continuous child against a scripted ob", () => {
  test("a SIGKILL while the lock is held costs one failure and keeps /healthz at 200", async () => {
    const ob = scripted();
    ob.plan("sync", null, ["lock=1500"]);
    const sup = await start(config(["v"]), ob, {
      childBackoff: { initialMs: 100, factor: 2, capMs: 60_000 },
      killLockDelayMs: 2_000,
    });
    await waitUntil(() => ob.ready().some((i) => i.command === "sync"), "lock held");
    const first = sup.get("v")?.pid ?? 0;
    process.kill(first, "SIGKILL");
    await waitUntil(
      () => ob.invocations().filter((i) => i.command === "sync").length >= 2,
      "second sync attempt",
    );
    await waitUntil(() => sup.get("v")?.state === "running", "replacement running");
    await Bun.sleep(500);
    expect(sup.get("v")?.consecutiveFailures).toBe(1);
    expect(sup.get("v")?.restarts).toBe(1);
    const http = buildHttpService({ supervisor: sup });
    const res = await http.app.fetch(new Request("http://localhost/healthz"));
    expect(res.status).toBe(200);
  }, 15_000);

  test("a child that exits while its grandchild holds the output is seen as exited", async () => {
    const ob = scripted();
    ob.plan("sync", null, ["stdout=syncing", "grandchild", "exit=1"]);
    const sup = await start(config(["v"]), ob, {
      childBackoff: { initialMs: 60_000, factor: 2, capMs: 60_000 },
      outputDrainMs: 200,
    });
    await waitUntil(() => (sup.get("v")?.restarts ?? 0) >= 1, "exit noticed", 5_000);
    expect(sup.get("v")?.state).toBe("starting");
    expect(sup.get("v")?.pid).toBeNull();
  }, 15_000);
});
