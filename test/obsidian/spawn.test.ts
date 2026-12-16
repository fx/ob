import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRealSpawner, realSpawner, spawnFailedHandle } from "../../src/obsidian/spawn.ts";
import { tempDir } from "../helpers/tmp.ts";

const BUN = process.execPath;

function script(source: string): [string, string[]] {
  return [BUN, ["--no-env-file", "-e", source]];
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const views = chunks.map((c) => new Uint8Array(c.buffer, c.byteOffset, c.byteLength));
  return Buffer.concat(views).toString("utf8");
}

describe("realSpawner", () => {
  test("runs a child that exits 0", async () => {
    const handle = realSpawner.run(...script("process.exit(0)"));
    expect(typeof handle.pid === "number" || handle.pid === null).toBe(true);
    const code = await handle.exited;
    expect(code).toBe(0);
    await readAll(handle.stdout);
    await readAll(handle.stderr);
  });

  test("runs a child that exits non-zero", async () => {
    const handle = realSpawner.run(...script("process.exit(1)"));
    const code = await handle.exited;
    expect(code).not.toBe(0);
    await readAll(handle.stdout);
    await readAll(handle.stderr);
  });

  test("captures the child's stdout", async () => {
    const handle = realSpawner.run(...script('process.stdout.write("hello")'));
    const out = await readAll(handle.stdout);
    await readAll(handle.stderr);
    await handle.exited;
    expect(out).toBe("hello");
  });

  test("merges and prunes opts.env (including undefined values)", async () => {
    const handle = realSpawner.run(
      ...script('process.stdout.write(process.env.OB_TEST_VAR ?? "")'),
      {
        env: { OB_TEST_VAR: "hello", OB_UNSET_VAR: undefined },
      },
    );
    const out = await readAll(handle.stdout);
    await readAll(handle.stderr);
    await handle.exited;
    expect(out.trim()).toBe("hello");
  });

  test("synthetic-fail path: spawn injection that throws maps to exit 127 + stderr message", async () => {
    const sp = buildRealSpawner({
      spawn: () => {
        throw new Error("ENOENT: no such binary");
      },
    });
    const handle = sp.run("nope", []);
    expect(handle.pid).toBeNull();
    const code = await handle.exited;
    expect(code).toBe(127);
    await readAll(handle.stdout);
    const err = await readAll(handle.stderr);
    expect(err).toContain("ENOENT");
    expect(() => handle.kill("SIGTERM")).not.toThrow();
  });

  test("synthetic-fail path: non-Error throw stringifies", async () => {
    const sp = buildRealSpawner({
      spawn: () => {
        throw "raw error";
      },
    });
    const handle = sp.run("nope", []);
    const code = await handle.exited;
    expect(code).toBe(127);
    await readAll(handle.stdout);
    const err = await readAll(handle.stderr);
    expect(err).toContain("raw error");
  });

  test("spawnFailedHandle exposes empty stdout and synthetic stderr", async () => {
    const handle = spawnFailedHandle("boom");
    expect(handle.pid).toBeNull();
    expect(await readAll(handle.stdout)).toBe("");
    expect(await readAll(handle.stderr)).toContain("boom");
    expect(await handle.exited).toBe(127);
    expect(() => handle.kill("SIGTERM")).not.toThrow();
  });

  test("kill is a no-op after exit and does not throw", async () => {
    const handle = realSpawner.run(...script("process.exit(0)"));
    await handle.exited;
    expect(() => handle.kill("SIGTERM")).not.toThrow();
    expect(() => handle.kill("SIGKILL")).not.toThrow();
  });

  test("kill swallows a throwing proc.kill (covers the catch branch)", async () => {
    const handle = realSpawner.run(...script("setInterval(() => undefined, 1000)"));
    expect(() => handle.kill("SIGBOGUS" as NodeJS.Signals)).not.toThrow();
    handle.kill("SIGKILL");
    await handle.exited;
    await readAll(handle.stdout);
    await readAll(handle.stderr);
  });

  test("kill while running terminates the child", async () => {
    const handle = realSpawner.run(...script("setInterval(() => undefined, 1000)"));
    handle.kill("SIGTERM");
    const code = await handle.exited;
    expect(code).not.toBe(0);
    await readAll(handle.stdout);
    await readAll(handle.stderr);
  });

  test("inherits process.env unless overridden", async () => {
    const previous = process.env.OB_INHERITED;
    process.env.OB_INHERITED = "yes";
    try {
      const handle = realSpawner.run(
        ...script('process.stdout.write(process.env.OB_INHERITED ?? "")'),
      );
      const out = await readAll(handle.stdout);
      await readAll(handle.stderr);
      await handle.exited;
      expect(out.trim()).toBe("yes");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "OB_INHERITED");
      else process.env.OB_INHERITED = previous;
    }
  });

  test("a scripted ob gets neither VAULTS_JSON nor OPENAI_API_KEY", async () => {
    const dir = tempDir("spawn-env");
    const ob = join(dir, "ob");
    writeFileSync(
      ob,
      `#!${BUN} --no-env-file\nfor (const [k, v] of Object.entries(process.env)) console.log(k + "=" + v);\n`,
      { mode: 0o755 },
    );
    const previous = {
      VAULTS_JSON: process.env.VAULTS_JSON,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    process.env.VAULTS_JSON = '[{"name":"v","e2eePassword":"hunter2secret"}]';
    process.env.OPENAI_API_KEY = "sk-marker";
    try {
      const handle = realSpawner.run(ob, ["sync", "--path", dir], {
        env: { OPENAI_API_KEY: "sk-explicit", XDG_CONFIG_HOME: dir },
      });
      const out = await readAll(handle.stdout);
      await readAll(handle.stderr);
      expect(await handle.exited).toBe(0);
      const names = out.split("\n").map((line) => line.split("=")[0]);
      expect(names).not.toContain("VAULTS_JSON");
      expect(names).not.toContain("OPENAI_API_KEY");
      expect(out).not.toContain("hunter2secret");
      expect(out).not.toContain("sk-marker");
      expect(out).not.toContain("sk-explicit");
      expect(out).toContain(`XDG_CONFIG_HOME=${dir}`);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    }
  });
});
