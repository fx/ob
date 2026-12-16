import { describe, expect, test } from "bun:test";
import { createLogger } from "../../src/log.ts";
import { redact, redactingLogger, secretsOf } from "../../src/obsidian/redact.ts";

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

describe("redact", () => {
  test("replaces every occurrence of each secret and ignores empty ones", () => {
    expect(redact("pw=abc and abc", ["abc", ""])).toBe("pw=[redacted] and [redacted]");
  });

  test("replaces each line of a secret that spans lines, the longest first", () => {
    expect(redact("pw alpha", ["alpha\r\nbeta"])).toBe("pw [redacted]");
    expect(redact("beta end", ["alpha\nbeta"])).toBe("[redacted] end");
    expect(redact("x alphabet", ["alpha\nalphabet"])).toBe("x [redacted]");
    expect(redact("axb a.b (c)", ["a.b", "(c)"])).toBe("axb [redacted] [redacted]");
  });
});

describe("secretsOf", () => {
  test("is the vault password, or nothing without one", () => {
    expect(secretsOf({ e2eePassword: "pw" })).toEqual(["pw"]);
    expect(secretsOf({})).toEqual([]);
  });
});

describe("redactingLogger", () => {
  test("redacts the message and every field at every level", () => {
    const { logger, records } = captureLog();
    const log = redactingLogger(logger, ["alpha\nbeta"]);
    log.trace("t alpha");
    log.debug("d beta", { a: "alpha" });
    log.info("i", { list: ["x beta", 3], nested: { deep: { s: "alpha\nbeta" } } });
    log.warn("w", { error: new Error("failed with beta") });
    const when = new Date(0);
    log.error("e", { count: 2, ok: true, none: null, when });
    expect(records.map((r) => r.msg)).toEqual(["t [redacted]", "d [redacted]", "i", "w", "e"]);
    expect(records[1]?.a).toBe("[redacted]");
    expect(records[2]?.list).toEqual(["x [redacted]", 3]);
    expect(records[2]?.nested).toEqual({ deep: { s: "[redacted]" } });
    expect(records[3]?.error).toBe("failed with [redacted]");
    expect(records[4]).toMatchObject({ count: 2, ok: true, none: null, when: when.toISOString() });
    expect(JSON.stringify(records)).not.toMatch(/alpha|beta/);
  });

  test("is the logger itself when there is nothing to redact", () => {
    const { logger } = captureLog();
    expect(redactingLogger(logger, [])).toBe(logger);
    expect(redactingLogger(logger, [""])).toBe(logger);
  });
});
