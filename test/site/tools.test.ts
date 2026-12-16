import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { TOOL_COUNT, TOOL_GROUPS } from "../../site/src/tools.ts";
import { type McpFixture, makeMcpFixture } from "../mcp/helpers.ts";

const ACCEPT = "application/json, text/event-stream";

async function post(app: Hono, path: string, body: object, session?: string): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: {
      accept: ACCEPT,
      "content-type": "application/json",
      ...(session !== undefined && { "mcp-session-id": session }),
    },
    body: JSON.stringify(body),
  });
}

async function registeredTools(app: Hono, path: string): Promise<string[]> {
  const init = await post(app, path, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "site", version: "0" },
    },
  });
  const session = init.headers.get("mcp-session-id");
  if (session === null) throw new Error(`${path} opened no session (${init.status})`);
  const listed = await post(app, path, { jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
  expect(listed.status).toBe(200);
  const body = (await listed.json()) as { result: { tools: { name: string }[] } };
  return body.result.tools.map((t) => t.name);
}

const pageTools = TOOL_GROUPS.flatMap((group) => group.tools);

describe("the landing page's MCP tool list", () => {
  let fx: McpFixture;

  beforeAll(async () => {
    fx = await makeMcpFixture({ label: "site-tools" });
  });

  afterAll(async () => {
    await fx.stop();
  });

  test("names exactly the tools the server registers", async () => {
    const registered = await registeredTools(fx.app, "/mcp");
    expect([...pageTools].sort()).toEqual([...registered].sort());
  });

  test("names the same tools a scoped session registers", async () => {
    const scoped = await registeredTools(fx.app, `/mcp/${fx.slug}`);
    expect([...pageTools].sort()).toEqual([...scoped].sort());
  });

  test("states the number of tools it lists, with no name twice", async () => {
    const registered = await registeredTools(fx.app, "/mcp");
    expect(new Set(pageTools).size).toBe(pageTools.length);
    expect(TOOL_COUNT).toBe(pageTools.length);
    expect(TOOL_COUNT).toBe(registered.length);
  });
});
