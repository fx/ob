import { afterEach, expect, test } from "bun:test";
import { makeMcpFixture } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

test("tools/call without session id is a 4xx with JSON-RPC error", async () => {
  const fx = await makeMcpFixture({ label: "missing-sid" });
  cleanup.push(fx.stop);
  const init = await fx.app.request("/mcp", {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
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
  expect(init.status).toBe(200);

  const res = await fx.app.request("/mcp", {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_vaults", arguments: {} },
    }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: { code: number; message: string } };
  expect(body.error.code).toBe(-32000);
  expect(body.error.message.toLowerCase()).toContain("not initialized");
});
