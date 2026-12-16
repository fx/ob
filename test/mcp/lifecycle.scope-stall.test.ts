import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import * as scope from "../../src/mcp/scope.ts";
import { makeMcpFixture, waitFor } from "./helpers.ts";

const SCOPE_PATH = "../../src/mcp/scope.ts";
const REAL = { ...scope };

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

afterAll(() => {
  void mock.module(SCOPE_PATH, () => REAL);
});

const ACCEPT = "application/json, text/event-stream";
const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
});

interface Stalled {
  readonly app: Hono;
  readonly close: () => Promise<void>;
  readonly checks: () => number;
  readonly uuids: () => number;
  readonly release: () => void;
}

async function stalled(label: string): Promise<Stalled> {
  let entered = 0;
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  void mock.module(SCOPE_PATH, () => ({
    ...REAL,
    assertScopeRootSafe: async (): Promise<void> => {
      entered++;
      await gate;
    },
  }));
  const { buildMcpRoutes } = await import("../../src/mcp/index.ts");
  const fx = await makeMcpFixture({ label });
  cleanup.push(fx.stop);
  let uuids = 0;
  const mcp = buildMcpRoutes({
    ...fx.serviceDeps,
    indexer: fx.indexer,
    supervisor: { list: () => [], get: () => null, stop: async () => undefined },
    randomUUID: () => {
      uuids++;
      return crypto.randomUUID();
    },
  });
  cleanup.push(mcp.close);
  cleanup.push(open);
  const app = new Hono();
  app.route("/mcp", mcp.routes);
  return {
    app,
    close: mcp.close,
    checks: (): number => entered,
    uuids: (): number => uuids,
    release: open,
  };
}

function initialize(app: Hono, signal?: AbortSignal): Promise<Response> {
  return Promise.resolve(
    app.request("/mcp/v", {
      method: "POST",
      headers: { accept: ACCEPT, "content-type": "application/json" },
      body: INITIALIZE,
      ...(signal !== undefined && { signal }),
    }),
  );
}

test("shutdown answers an initialize stalled in its scope-root check at once", async () => {
  const s = await stalled("stall-close");
  const pending = initialize(s.app);
  await waitFor(() => s.checks() === 1);
  await s.close();
  const res = await pending;
  expect(res.status).toBe(503);
  expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32000);
  s.release();
  await Bun.sleep(0);
  expect(s.uuids()).toBe(0);
}, 5_000);

test("an initialize stalled in its scope-root check is answered at once when its client goes away", async () => {
  const s = await stalled("stall-abort");
  const abort = new AbortController();
  const pending = initialize(s.app, abort.signal);
  await waitFor(() => s.checks() === 1);
  abort.abort();
  expect((await pending).status).toBe(499);
  s.release();
  await Bun.sleep(0);
  expect(s.uuids()).toBe(0);
}, 5_000);
