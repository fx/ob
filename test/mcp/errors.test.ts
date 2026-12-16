import { expect, test } from "bun:test";
import {
  AlreadyExistsError,
  EmbedderError,
  FAILURE_LOG_MESSAGE,
  InvalidInputError,
  OBError,
} from "../../src/errors.ts";
import { mapErrorToMcpResult, resourceFailure } from "../../src/mcp/errors.ts";

function recorder(): {
  readonly calls: { msg: string; fields?: Record<string, unknown> }[];
  error(msg: string, fields?: Record<string, unknown>): void;
} {
  const calls: { msg: string; fields?: Record<string, unknown> }[] = [];
  return { calls, error: (msg, fields) => calls.push({ msg, ...(fields && { fields }) }) };
}

function parse(r: ReturnType<typeof mapErrorToMcpResult>): Record<string, unknown> {
  return JSON.parse(r.content[0].text) as Record<string, unknown>;
}

test("OBError → typed code + details", () => {
  const r = mapErrorToMcpResult(new InvalidInputError("bad", { issues: [{ path: ["x"] }] }));
  const body = parse(r);
  expect(r.isError).toBe(true);
  expect(body.code).toBe("invalid_input");
  expect(body.message).toBe("bad");
  expect(body.details).toEqual({ issues: [{ path: ["x"] }] });
});

test("EmbedderError → embedder_failed with a fixed message, the cause only in the log", () => {
  const log = recorder();
  const r = mapErrorToMcpResult(new EmbedderError("network down"), log, { tool: "search" });
  const body = parse(r);
  expect(body.code).toBe("embedder_failed");
  expect(body.message).toBe("the embedding provider failed");
  expect(JSON.stringify(body)).not.toContain("network down");
  expect(body.details).toBeUndefined();
  expect(log.calls).toEqual([
    {
      msg: FAILURE_LOG_MESSAGE,
      fields: { tool: "search", code: "embedder_failed", error: "network down" },
    },
  ]);
});

test("an OBError carrying the internal code keeps its text out of the result", () => {
  const body = parse(mapErrorToMcpResult(new OBError("/data/vaults/v/secret")));
  expect(body).toEqual({ code: "internal", message: "internal server error" });
});

test("resourceFailure is an internal JSON-RPC error with a fixed message and a log entry", () => {
  const log = recorder();
  const err = resourceFailure(new Error("EACCES /data/vaults/v/x.md"), log, { vault: "v" });
  expect(err.code).toBe(-32603);
  expect(err.message).not.toContain("/data");
  expect(err.message).toContain("internal server error");
  expect(log.calls[0]?.fields).toEqual({
    vault: "v",
    code: "internal",
    error: "EACCES /data/vaults/v/x.md",
  });
  expect(resourceFailure("plain").code).toBe(-32603);
});

test("unknown error → internal", () => {
  const r = mapErrorToMcpResult(new Error("boom"));
  const body = parse(r);
  expect(body.code).toBe("internal");
  expect(body.message).toBe("internal server error");
});

test("non-Error thrown value → internal", () => {
  const r = mapErrorToMcpResult("nope");
  const body = parse(r);
  expect(body.code).toBe("internal");
});

test("OBError without details emits no details key", () => {
  const r = mapErrorToMcpResult(new InvalidInputError("bare"));
  const body = parse(r);
  expect(body.code).toBe("invalid_input");
  expect(body.details).toBeUndefined();
});

test("AlreadyExistsError → already_exists with the conflicting path", () => {
  const body = parse(mapErrorToMcpResult(new AlreadyExistsError("c.md")));
  expect(body.code).toBe("already_exists");
  expect(body.details).toEqual({ path: "c.md" });
});
