import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { STARTUP_STOP_BUDGET_MS } from "../src/server.ts";
import { createScriptedOb, processAlive } from "./helpers/scriptedOb.ts";

const SERVER_ENTRY = resolve(import.meta.dir, "..", "src", "server.ts");

function tmpHomeEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ob-entry-"));
  return {
    XDG_CONFIG_HOME: dir,
    HOME: dir,
    DATA_DIR: join(dir, "data"),
  };
}

interface SpawnedServer {
  readonly proc: import("bun").Subprocess<"ignore", "pipe", "pipe">;
  readonly port: number;
  readonly stop: () => Promise<void>;
}

async function readUntilListening(
  proc: import("bun").Subprocess<"ignore", "pipe", "pipe">,
  timeoutMs = 5000,
): Promise<number> {
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  const deadline = Date.now() + timeoutMs;
  let buf = "";
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const line = buf.split("\n").find((l) => l.includes('"server listening"'));
      if (line !== undefined) {
        const parsed = JSON.parse(line) as { port?: number };
        if (typeof parsed.port === "number") return parsed.port;
      }
    }
  } finally {
    reader.releaseLock();
  }
  throw new Error(`server did not log "server listening" within ${timeoutMs}ms; got: ${buf}`);
}

async function spawnServer(env: Record<string, string>): Promise<SpawnedServer> {
  const proc = Bun.spawn(["bun", SERVER_ENTRY], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const port = await readUntilListening(proc);
  const stop = async (): Promise<void> => {
    if (proc.exitCode === null) proc.kill("SIGTERM");
    await proc.exited;
  };
  return { proc, port, stop };
}

describe("src/server.ts entrypoint (import.meta.main guard)", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const fn of cleanup) await fn();
  });

  test("boots when invoked directly and serves /healthz", async () => {
    const s = await spawnServer({
      OBSIDIAN_AUTH_TOKEN: "tk",
      VAULTS_JSON: '[{"name":"entry"}]',
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "info",
      ...tmpHomeEnv(),
    });
    cleanup.push(s.stop);
    const res = await fetch(`http://127.0.0.1:${s.port}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await s.stop();
    expect(s.proc.exitCode).toBe(0);
  }, 15_000);

  test("exits 78 when invoked directly with bad config", async () => {
    const proc = Bun.spawn(["bun", SERVER_ENTRY], {
      env: {
        ...process.env,
        OBSIDIAN_AUTH_TOKEN: "",
        VAULTS_JSON: "",
      },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    await proc.exited;
    expect(proc.exitCode).toBe(78);
  }, 15_000);

  test("SIGTERM while the embedder loads ends every ob child, opens no port and exits 0 within 10 s", async () => {
    const ob = createScriptedOb();
    cleanup.push(async () => ob.cleanup());
    let requested!: () => void;
    const embedRequested = new Promise<void>((r) => {
      requested = r;
    });
    const embeddings = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        requested();
        return new Promise<Response>(() => undefined);
      },
    });
    cleanup.push(async () => {
      embeddings.stop(true);
    });
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = probe.port;
    probe.stop(true);

    const proc = Bun.spawn(["bun", SERVER_ENTRY], {
      env: {
        ...process.env,
        PATH: `${ob.dir}:${process.env.PATH ?? ""}`,
        OBSIDIAN_AUTH_TOKEN: "tk",
        VAULTS_JSON: '[{"name":"entry"}]',
        HTTP_PORT: String(port),
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "info",
        EMBEDDING_PROVIDER: "openai",
        EMBEDDING_MODEL: "m",
        OPENAI_API_KEY: "k",
        OPENAI_BASE_URL: `http://127.0.0.1:${embeddings.port}`,
        ...tmpHomeEnv(),
      },
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const output = new Response(proc.stdout).text();
    cleanup.push(async () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      await proc.exited;
    });
    await embedRequested;
    const deadline = performance.now() + 10_000;
    while (!ob.invocations().some((i) => i.command === "sync")) {
      if (performance.now() > deadline) throw new Error("ob sync never started");
      await Bun.sleep(20);
    }

    const began = performance.now();
    proc.kill("SIGTERM");
    const childrenGone = performance.now() + 3_000;
    while (ob.pids().some(processAlive) && performance.now() < childrenGone) await Bun.sleep(20);
    expect(ob.pids().filter(processAlive)).toEqual([]);
    expect(proc.exitCode).toBeNull();
    await proc.exited;
    const elapsed = performance.now() - began;
    expect(elapsed).toBeGreaterThanOrEqual(STARTUP_STOP_BUDGET_MS - 100);
    expect(elapsed).toBeLessThan(10_000);
    expect(proc.signalCode).toBeNull();
    expect(proc.exitCode).toBe(0);
    for (const pid of ob.pids()) expect(processAlive(pid)).toBe(false);
    const events = (await output)
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => (JSON.parse(line) as { msg?: string }).msg);
    expect(events).toContain("stopped during startup");
    expect(events).not.toContain("server listening");
    const connected = await fetch(`http://127.0.0.1:${port}/healthz`).then(
      () => true,
      () => false,
    );
    expect(connected).toBe(false);
  }, 30_000);
});
