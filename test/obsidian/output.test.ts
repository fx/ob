import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import { forwardOutput } from "../../src/obsidian/output.ts";
import type { SpawnHandle } from "../../src/obsidian/spawn.ts";

function captureLog(): {
  logger: ReturnType<typeof createLogger>;
  records: Record<string, unknown>[];
} {
  const records: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: "trace",
    write: (line) => records.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { logger, records };
}

function streamOf(chunks: readonly string[], close = true): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c): void {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      if (close) c.close();
    },
  });
}

function handleOf(
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array>,
): SpawnHandle {
  return { pid: 1, stdout, stderr, exited: Promise.resolve(0), kill: () => undefined };
}

describe("forwardOutput — a password that spans lines", () => {
  test("no line of it reaches the log from stdout or stderr, however the reads split it", async () => {
    const { logger, records } = captureLog();
    const out = forwardOutput(
      handleOf(streamOf(["pw al", "pha\nbe", "ta end\n"]), streamOf(["alpha\nbeta\n"])),
      { vault: "v", logger, secrets: ["alpha\nbeta"] },
    );
    await out.settle(1_000);
    const text = records.map((r) => JSON.stringify(r)).join("\n");
    expect(text).not.toContain("alpha");
    expect(text).not.toContain("beta");
    expect(records.filter((r) => r.msg === "ob output").map((r) => r.line)).toContain(
      "pw [redacted]",
    );
  });
});

describe("forwardOutput", () => {
  test("forwards lines tagged with vault and stream, stderr as warn, and a final partial line", async () => {
    const { logger, records } = captureLog();
    const out = forwardOutput(handleOf(streamOf(["one\ntw", "o\n\nlast"]), streamOf(["bad\n"])), {
      vault: "v",
      logger,
      command: "sync-setup",
      secrets: ["tw"],
    });
    await out.settle(1_000);
    const lines = records.filter((r) => r.msg === "ob output");
    const byStream = (name: string): unknown[][] =>
      lines.filter((r) => r.stream === name).map((r) => [r.level, r.line]);
    expect(byStream("stdout")).toEqual([
      ["info", "one"],
      ["info", "[redacted]o"],
      ["info", "last"],
    ]);
    expect(byStream("stderr")).toEqual([["warn", "bad"]]);
    expect(
      lines.every((r) => r.vault === "v" && r.source === "ob" && r.command === "sync-setup"),
    ).toBe(true);
  });

  test("a read error is logged and ends forwarding without a rejection", async () => {
    const { logger, records } = captureLog();
    const failing = new ReadableStream<Uint8Array>({
      pull(c): void {
        c.error(new Error("pipe broke"));
      },
    });
    const out = forwardOutput(handleOf(failing, streamOf([])), { vault: "v", logger, secrets: [] });
    await out.done;
    const failure = records.find((r) => r.msg === "ob output read failed");
    expect(failure).toMatchObject({
      level: "warn",
      vault: "v",
      stream: "stdout",
      error: "pipe broke",
    });
  });

  test("a non-Error read failure is stringified", async () => {
    const { logger, records } = captureLog();
    const failing = new ReadableStream<Uint8Array>({
      pull(c): void {
        c.error("raw");
      },
    });
    await forwardOutput(handleOf(streamOf([]), failing), { vault: "v", logger, secrets: [] }).done;
    expect(records.find((r) => r.msg === "ob output read failed")?.error).toBe("raw");
  });

  test("output still open after the drain time is cancelled, keeping what was read", async () => {
    const { logger, records } = captureLog();
    const out = forwardOutput(handleOf(streamOf(["kept\n", "tail"], false), streamOf([], false)), {
      vault: "v",
      logger,
      secrets: [],
      command: "sync",
    });
    const began = performance.now();
    await out.settle(50);
    expect(performance.now() - began).toBeLessThan(1_000);
    const lines = records.filter((r) => r.msg === "ob output").map((r) => r.line);
    expect(lines).toEqual(["kept", "tail"]);
    expect(
      records.find((r) => r.msg === "ob output still open after exit; stopped reading"),
    ).toMatchObject({
      vault: "v",
      command: "sync",
      drainMs: 50,
    });
  });

  test("the drain warning carries no command for the continuous child", async () => {
    const { logger, records } = captureLog();
    await forwardOutput(handleOf(streamOf([], false), streamOf([])), {
      vault: "v",
      logger,
      secrets: [],
    }).settle(1);
    const warn = records.find((r) => r.msg === "ob output still open after exit; stopped reading");
    expect(warn).toBeDefined();
    expect(warn?.command).toBeUndefined();
  });
});

describe("forwardOutput — a read error that carries the password", () => {
  test("is logged redacted", async () => {
    const { logger, records } = captureLog();
    const failing = new ReadableStream<Uint8Array>({
      pull(c): void {
        c.error(new Error("read failed near alpha\nbeta"));
      },
    });
    await forwardOutput(handleOf(failing, streamOf([])), {
      vault: "v",
      logger,
      secrets: ["alpha\nbeta"],
    }).done;
    const failure = records.find((r) => r.msg === "ob output read failed");
    expect(failure?.error).toBe("read failed near [redacted]");
    expect(JSON.stringify(records)).not.toMatch(/alpha|beta/);
  });
});
