import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import { checkSetupStatus } from "../../src/obsidian/status.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";

const silentLog = createLogger({ level: "error", write: () => undefined });

describe("checkSetupStatus", () => {
  test("exit 0 → 'configured'", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    const status = await checkSetupStatus(
      { vault: "v", path: "/tmp/v", secrets: [] },
      { spawner: sp, logger: silentLog },
    );
    expect(status).toBe("configured");
    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0]?.cmd).toBe("ob");
    expect(sp.calls[0]?.args).toEqual(["sync-status", "--path", "/tmp/v"]);
  });

  test("exit non-zero → 'not-configured'", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 2, stderr: ["not configured"] });
    const status = await checkSetupStatus(
      { vault: "v", path: "/tmp/v", secrets: [] },
      { spawner: sp, logger: silentLog },
    );
    expect(status).toBe("not-configured");
  });

  test("an already fired stop signal runs no sync-status", async () => {
    const sp = createFakeSpawner();
    const status = await checkSetupStatus(
      { vault: "v", path: "/tmp/v", secrets: [] },
      { spawner: sp, logger: silentLog, signal: AbortSignal.abort() },
    );
    expect(status).toBe("not-configured");
    expect(sp.calls).toHaveLength(0);
  });

  test("respects custom obBin", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    await checkSetupStatus(
      { vault: "v", path: "/tmp/v", secrets: [] },
      { spawner: sp, logger: silentLog, obBin: "/usr/local/bin/ob" },
    );
    expect(sp.calls[0]?.cmd).toBe("/usr/local/bin/ob");
  });

  test("a run that outlives the limit is ended and reads as not configured", async () => {
    const sp = createFakeSpawner();
    const signals: NodeJS.Signals[] = [];
    let release!: (code: number) => void;
    sp.enqueue({
      exitWhen: new Promise<number>((r) => {
        release = r;
      }),
      onKill: (signal) => {
        signals.push(signal);
        release(0);
      },
    });
    const status = await checkSetupStatus(
      { vault: "v", path: "/tmp/v", secrets: [] },
      { spawner: sp, logger: silentLog, timeoutMs: 5 },
    );
    expect(status).toBe("not-configured");
    expect(signals).toEqual(["SIGTERM"]);
  });
});
