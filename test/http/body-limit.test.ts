import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { mapErrorToHttp } from "../../src/http/errors.ts";
import { REST_MAX_BODY_BYTES, restBodyLimit } from "../../src/http/middleware/bodyLimit.ts";
import { MCP_MAX_BODY_BYTES } from "../../src/mcp/index.ts";
import { makeHttpFixture } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function streamed(bytes: Uint8Array, chunk = 1024 * 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctrl): void {
      if (at >= bytes.byteLength) {
        ctrl.close();
        return;
      }
      ctrl.enqueue(bytes.subarray(at, at + chunk));
      at += chunk;
    },
  });
}

function limitedApp(limit: number): Hono {
  const app = new Hono();
  app.use("*", restBodyLimit(limit));
  app.post("/", async (c) => c.json({ size: (await c.req.arrayBuffer()).byteLength }));
  app.onError((err, c) => {
    const env = mapErrorToHttp(err);
    return c.json(env.body, env.status);
  });
  return app;
}

describe("restBodyLimit", () => {
  const sizes = [
    { size: 10, status: 200 },
    { size: 11, status: 413 },
  ];
  for (const { size, status } of sizes) {
    test(`${size} bytes against a limit of 10 is ${status}, with and without Content-Length`, async () => {
      const app = limitedApp(10);
      const bytes = new Uint8Array(size);
      const declared = await app.request("/", {
        method: "POST",
        headers: { "content-length": String(size) },
        body: bytes,
      });
      const chunked = await app.request("/", {
        method: "POST",
        body: streamed(bytes, 4),
        duplex: "half",
      } as RequestInit);
      for (const res of [declared, chunked]) {
        expect(res.status).toBe(status);
        const body = await res.json();
        if (status === 200) expect(body).toEqual({ size });
        else
          expect(body).toEqual({
            error: {
              code: "payload_too_large",
              message: "request body exceeds 10 bytes",
              details: { limit: 10 },
            },
          });
      }
    });
  }
});

describe("the REST and MCP body limits", () => {
  test("are 128 MiB for REST and 4 MiB for MCP", () => {
    expect(REST_MAX_BODY_BYTES).toBe(128 * 1024 * 1024);
    expect(MCP_MAX_BODY_BYTES).toBe(4 * 1024 * 1024);
  });

  test("one byte over on REST is 413 payload_too_large, with and without Content-Length", async () => {
    const fx = await makeHttpFixture("body-limit-rest");
    cleanup.push(fx.stop);
    const bytes = new Uint8Array(REST_MAX_BODY_BYTES + 1);
    const url = "/v1/vaults/v/files/big.bin";
    const declared = await fx.app.request(url, {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
      },
      body: bytes,
    });
    const chunked = await fx.app.request(url, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: streamed(bytes),
      duplex: "half",
    } as RequestInit);
    for (const res of [declared, chunked]) {
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "payload_too_large",
      );
    }
    expect(existsSync(join(fx.vaultRoot, "big.bin"))).toBe(false);
  });

  test("one byte over on MCP is 413 with a JSON-RPC error, with and without Content-Length", async () => {
    const fx = await makeHttpFixture("body-limit-mcp");
    cleanup.push(fx.stop);
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const init = await fx.app.request("/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      }),
    });
    const sid = init.headers.get("mcp-session-id") ?? "";
    const prefix = '{"jsonrpc":"2.0","id":2,"method":"ping","params":{"pad":"';
    const suffix = '"}}';
    const pad = "x".repeat(MCP_MAX_BODY_BYTES + 1 - prefix.length - suffix.length);
    const bytes = new TextEncoder().encode(`${prefix}${pad}${suffix}`);
    expect(bytes.byteLength).toBe(MCP_MAX_BODY_BYTES + 1);
    const withSession = { ...headers, "mcp-session-id": sid };
    const declared = await fx.app.request("/mcp", {
      method: "POST",
      headers: { ...withSession, "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    const chunked = await fx.app.request("/mcp", {
      method: "POST",
      headers: withSession,
      body: streamed(bytes),
      duplex: "half",
    } as RequestInit);
    for (const res of [declared, chunked]) {
      expect(res.status).toBe(413);
      const body = (await res.json()) as { jsonrpc: string; error: { code: number } };
      expect(body.jsonrpc).toBe("2.0");
      expect(body.error.code).toBe(-32000);
    }
  });
});
