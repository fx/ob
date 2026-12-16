import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { STARTUP_STOP_BUDGET_MS } from "../src/server.ts";
import { createScriptedOb, processAlive } from "./helpers/scriptedOb.ts";
import { tempDir } from "./helpers/tmp.ts";

const SERVER_ENTRY = resolve(import.meta.dir, "..", "src", "server.ts");
const DIM = 4;

type ServerProc = import("bun").Subprocess<"ignore", "pipe", "pipe">;

interface EmbeddingStub {
  readonly url: string;
  readonly requests: () => number;
  readonly stop: () => Promise<void>;
}

function startEmbeddingStub(): EmbeddingStub {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests++;
      const body = (await req.json()) as { input: string[] };
      return Response.json({
        data: body.input.map((_, index) => ({
          index,
          embedding: Array.from({ length: DIM }, (_, i) => (i === index % DIM ? 1 : 0.5)),
        })),
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests: () => requests,
    stop: () => server.stop(true),
  };
}

function stubOb(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const ob = join(bin, "ob");
  writeFileSync(
    ob,
    [
      `#!${process.execPath} --no-env-file`,
      'if (process.argv[2] === "sync") {',
      "  setInterval(() => undefined, 60_000);",
      '  process.on("SIGTERM", () => process.exit(0));',
      "}",
      "",
    ].join("\n"),
  );
  chmodSync(ob, 0o755);
  return bin;
}

function isolatedEnv(extra: Record<string, string>): Record<string, string> {
  const dir = tempDir("entry");
  return {
    PATH: stubOb(dir),
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    DATA_DIR: join(dir, "data"),
    TMPDIR: dir,
    ...extra,
  };
}

function spawnEntry(env: Record<string, string>): ServerProc {
  return Bun.spawn([process.execPath, "--no-env-file", SERVER_ENTRY], {
    cwd: env.HOME,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
}

async function readUntilListening(proc: ServerProc): Promise<number> {
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  let buf = "";
  try {
    while (true) {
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
  throw new Error(`server exited before it logged "server listening"; got: ${buf}`);
}

describe("src/server.ts entrypoint (import.meta.main guard)", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  test("boots when invoked directly and serves /healthz, without network, .env or a real ob", async () => {
    const embeddings = startEmbeddingStub();
    cleanup.push(embeddings.stop);
    const env = isolatedEnv({
      OBSIDIAN_AUTH_TOKEN: "tk",
      VAULTS_JSON: '[{"name":"entry"}]',
      HTTP_PORT: "0",
      HTTP_HOST: "127.0.0.1",
      LOG_LEVEL: "info",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_API_KEY: "test-key",
      OPENAI_BASE_URL: embeddings.url,
    });
    writeFileSync(
      join(env.HOME as string, ".env"),
      "OB_HEALTHZ_SYNC_FAILURE_THRESHOLD=not-a-number\n",
    );
    const proc = spawnEntry(env);
    cleanup.push(async () => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
    });
    const port = await readUntilListening(proc);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(embeddings.requests()).toBeGreaterThan(0);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  }, 30_000);

  test("exits 78 when invoked directly with bad config", async () => {
    const proc = spawnEntry(isolatedEnv({ OBSIDIAN_AUTH_TOKEN: "", VAULTS_JSON: "" }));
    expect(await proc.exited).toBe(78);
  }, 30_000);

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

    const proc = spawnEntry(
      isolatedEnv({
        PATH: ob.dir,
        OBSIDIAN_AUTH_TOKEN: "tk",
        VAULTS_JSON: '[{"name":"entry"}]',
        HTTP_PORT: String(port),
        HTTP_HOST: "127.0.0.1",
        LOG_LEVEL: "info",
        EMBEDDING_PROVIDER: "openai",
        EMBEDDING_MODEL: "m",
        OPENAI_API_KEY: "k",
        OPENAI_BASE_URL: `http://127.0.0.1:${embeddings.port}`,
      }),
    );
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
