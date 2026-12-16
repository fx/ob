import { describe, expect, test } from "bun:test";
import type { SyncConfigEnv } from "../../src/config/index.ts";
import { createLogger } from "../../src/log.ts";
import {
  applyVaultSyncConfig,
  buildSyncConfigArgs,
  SyncConfigPermanentError,
} from "../../src/obsidian/syncconfig.ts";
import { createFakeSpawner } from "../helpers/fakeSpawner.ts";

const silentLog = createLogger({ level: "error", write: () => undefined });

const FAKE_VAULT = { name: "v", slug: "v", path: "/p" };
const noSleep = async (_ms: number): Promise<void> => undefined;

describe("buildSyncConfigArgs — no-op", () => {
  test("returns null when every field is undefined", () => {
    expect(buildSyncConfigArgs({}, "/p")).toBeNull();
  });

  test("returns null when env is the literal {} (extra-defensive check)", () => {
    const env: SyncConfigEnv = Object.freeze({});
    expect(buildSyncConfigArgs(env, "/p")).toBeNull();
  });
});

describe("buildSyncConfigArgs — single-flag cases", () => {
  test("file-types (single var)", () => {
    expect(buildSyncConfigArgs({ fileTypes: "image,audio" }, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--file-types",
      "image,audio",
    ]);
  });

  test("excluded-folders empty string is forwarded verbatim ('empty to clear')", () => {
    expect(buildSyncConfigArgs({ excludedFolders: "" }, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--excluded-folders",
      "",
    ]);
  });

  test("mode", () => {
    expect(buildSyncConfigArgs({ mode: "bidirectional" }, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--mode",
      "bidirectional",
    ]);
  });

  test("conflict-strategy", () => {
    expect(buildSyncConfigArgs({ conflictStrategy: "merge" }, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--conflict-strategy",
      "merge",
    ]);
  });

  test("device-name", () => {
    expect(buildSyncConfigArgs({ deviceName: "pod-1" }, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--device-name",
      "pod-1",
    ]);
  });

  test("configs", () => {
    expect(buildSyncConfigArgs({ configs: "app" }, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--configs",
      "app",
    ]);
  });
});

describe("buildSyncConfigArgs — multi-flag ordering", () => {
  test("emits flags in spec table order regardless of object insertion order", () => {
    const env: SyncConfigEnv = {
      configs: "app",
      mode: "bidirectional",
      fileTypes: "image,audio",
      deviceName: "pod-7",
    };
    expect(buildSyncConfigArgs(env, "/data/vaults/v")).toEqual([
      "sync-config",
      "--path",
      "/data/vaults/v",
      "--file-types",
      "image,audio",
      "--mode",
      "bidirectional",
      "--device-name",
      "pod-7",
      "--configs",
      "app",
    ]);
  });

  test("all six flags set", () => {
    const env: SyncConfigEnv = {
      fileTypes: "image,audio,pdf,video,unsupported",
      excludedFolders: "trash",
      mode: "bidirectional",
      conflictStrategy: "merge",
      deviceName: "pod-1",
      configs: "app",
    };
    expect(buildSyncConfigArgs(env, "/p")).toEqual([
      "sync-config",
      "--path",
      "/p",
      "--file-types",
      "image,audio,pdf,video,unsupported",
      "--excluded-folders",
      "trash",
      "--mode",
      "bidirectional",
      "--conflict-strategy",
      "merge",
      "--device-name",
      "pod-1",
      "--configs",
      "app",
    ]);
  });
});

describe("applyVaultSyncConfig — no-op path", () => {
  test("returns immediately and does NOT spawn when no vars are set", async () => {
    const sp = createFakeSpawner();
    await applyVaultSyncConfig(FAKE_VAULT, { spawner: sp, logger: silentLog, sleep: noSleep }, {});
    expect(sp.calls).toHaveLength(0);
  });
});

describe("applyVaultSyncConfig — happy paths", () => {
  test("spawns once with the built argv on first-try success", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    await applyVaultSyncConfig(
      FAKE_VAULT,
      { spawner: sp, logger: silentLog, sleep: noSleep },
      {
        fileTypes: "image",
      },
    );
    expect(sp.calls).toHaveLength(1);
    expect(sp.calls[0]?.cmd).toBe("ob");
    expect(sp.calls[0]?.args).toEqual(["sync-config", "--path", "/p", "--file-types", "image"]);
  });

  test("respects custom obBin", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 0 });
    await applyVaultSyncConfig(
      FAKE_VAULT,
      { spawner: sp, logger: silentLog, sleep: noSleep, obBin: "/custom/ob" },
      { mode: "bidirectional" },
    );
    expect(sp.calls[0]?.cmd).toBe("/custom/ob");
  });
});

describe("applyVaultSyncConfig — retries", () => {
  test("retries once on a transient non-zero exit, then succeeds", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 0 });
    const sleeps: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sleeps.push(ms);
    };
    await applyVaultSyncConfig(
      FAKE_VAULT,
      { spawner: sp, logger: silentLog, sleep },
      {
        fileTypes: "image",
      },
    );
    expect(sp.calls).toHaveLength(2);
    expect(sleeps).toEqual([1_000]);
  });

  test("treats spawner throws as transient (-1 exit) and continues to retry", async () => {
    let throws = 1;
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const empty = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(c): void {
          c.close();
        },
      });
    const customSpawner = {
      run: (cmd: string, args: readonly string[]) => {
        calls.push({ cmd, args });
        if (throws > 0) {
          throws--;
          throw new Error("ENOENT: ob not on PATH");
        }
        return {
          pid: 1,
          stdout: empty(),
          stderr: empty(),
          exited: Promise.resolve(0),
          kill: (): void => undefined,
        };
      },
    };
    await applyVaultSyncConfig(
      FAKE_VAULT,
      { spawner: customSpawner, logger: silentLog, sleep: noSleep },
      { mode: "bidirectional" },
    );
    expect(calls).toHaveLength(2);
  });

  test("throws SyncConfigPermanentError after 5 consecutive failures", async () => {
    const sp = createFakeSpawner();
    for (let i = 0; i < 5; i++) sp.enqueue({ exitCode: 1 });
    let err: unknown;
    try {
      await applyVaultSyncConfig(
        FAKE_VAULT,
        { spawner: sp, logger: silentLog, sleep: noSleep },
        {
          fileTypes: "image",
        },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SyncConfigPermanentError);
    expect((err as SyncConfigPermanentError).attempts).toBe(5);
    expect(sp.calls).toHaveLength(5);
  });

  test("respects a custom backoff (maxAttempts=2)", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    sp.enqueue({ exitCode: 1 });
    let err: unknown;
    try {
      await applyVaultSyncConfig(
        FAKE_VAULT,
        {
          spawner: sp,
          logger: silentLog,
          sleep: noSleep,
          backoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 2 },
        },
        { fileTypes: "image" },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SyncConfigPermanentError);
    expect(sp.calls).toHaveLength(2);
  });
});

describe("applyVaultSyncConfig — cancellation", () => {
  test("an aborted signal short-circuits before the first attempt", async () => {
    const sp = createFakeSpawner();
    await applyVaultSyncConfig(
      FAKE_VAULT,
      { spawner: sp, logger: silentLog, sleep: noSleep, signal: AbortSignal.abort() },
      { fileTypes: "image" },
    );
    expect(sp.calls).toHaveLength(0);
  });

  test("an abort during the backoff stops further attempts", async () => {
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1 });
    const ctrl = new AbortController();
    const sleep = async (): Promise<void> => {
      ctrl.abort();
    };
    await applyVaultSyncConfig(
      FAKE_VAULT,
      { spawner: sp, logger: silentLog, sleep, signal: ctrl.signal },
      { fileTypes: "image" },
    );
    expect(sp.calls).toHaveLength(1);
  });
});

describe("applyVaultSyncConfig — the vault password never reaches the log", () => {
  test("output and a permanent failure are redacted, each line of the password too", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "trace", write: (l) => lines.push(l) });
    const sp = createFakeSpawner();
    sp.enqueue({ exitCode: 1, stdout: ["using alpha"], stderr: ["beta rejected"] });
    let calls = 0;
    const spawner = {
      run: (cmd: string, args: readonly string[]) => {
        calls++;
        if (calls === 1) return sp.run(cmd, args);
        throw new Error("could not start with alpha\nbeta");
      },
    };
    let err: unknown;
    try {
      await applyVaultSyncConfig(
        { ...FAKE_VAULT, e2eePassword: "alpha\nbeta" },
        {
          spawner,
          logger,
          sleep: async () => undefined,
          backoff: { initialMs: 0, factor: 1, capMs: 0, maxAttempts: 2 },
        },
        { fileTypes: "image" },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SyncConfigPermanentError);
    expect((err as Error).message).not.toMatch(/alpha|beta/);
    expect(lines.join("\n")).toContain("using [redacted]");
    expect(lines.join("\n")).not.toMatch(/alpha|beta/);
  });
});
