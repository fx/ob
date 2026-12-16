import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { makeMcpFixture } from "./helpers.ts";

const ACCEPT = "application/json, text/event-stream";
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function initialize(app: import("hono").Hono): Promise<string> {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("mcp-session-id") ?? "";
}

describe("MCP session removal", () => {
  test("DELETE ends the session: its server is closed and its id is unknown after", async () => {
    const fx = await makeMcpFixture({ label: "mcp-session-removal" });
    cleanup.push(fx.stop);
    const close = spyOn(Server.prototype, "close");
    cleanup.push(() => close.mockRestore());
    const sid = await initialize(fx.app);
    const kept = await initialize(fx.app);
    expect(close).toHaveBeenCalledTimes(0);

    const del = await fx.app.request("/mcp", {
      method: "DELETE",
      headers: { "mcp-session-id": sid },
    });
    expect(del.status).toBe(200);
    const closedByDelete = close.mock.calls.length;
    expect(closedByDelete).toBeGreaterThan(0);

    for (const method of ["POST", "GET", "DELETE"]) {
      const res = await fx.app.request("/mcp", {
        method,
        headers: { accept: ACCEPT, "content-type": "application/json", "mcp-session-id": sid },
        ...(method === "POST"
          ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) }
          : {}),
      });
      expect([method, res.status]).toEqual([method, 404]);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Session not found" },
        id: null,
      });
    }
    expect(close).toHaveBeenCalledTimes(closedByDelete);

    const still = await fx.app.request("/mcp", {
      method: "POST",
      headers: { accept: ACCEPT, "content-type": "application/json", "mcp-session-id": kept },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(still.status).toBe(200);
  });
});
