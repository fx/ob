import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Hono } from "hono";
import type { Indexer, SearchHit } from "../../src/indexer/index.ts";
import {
  MCP_MAX_SESSIONS,
  MCP_SESSION_IDLE_MS,
  MCP_SESSION_SWEEP_MS,
  type McpRoutes,
  buildMcpRoutes,
  unrefSweepScheduler,
} from "../../src/mcp/index.ts";
import { makeMcpFixture, waitFor } from "./helpers.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const ACCEPT = "application/json, text/event-stream";
const DAY = MCP_SESSION_IDLE_MS;

interface Harness {
  readonly app: Hono;
  readonly mcp: McpRoutes;
  readonly sweep: () => void;
  readonly sweeping: () => boolean;
  readonly uuids: () => number;
  readonly releaseSearch: () => void;
  readonly searchEntered: () => number;
  advance(ms: number): void;
}

async function harness(label: string): Promise<Harness> {
  const fx = await makeMcpFixture({ label });
  cleanup.push(fx.stop);
  let now = 1_000_000;
  let sweepFn: (() => void) | undefined;
  let schedules = 0;
  let stops = 0;
  let uuidCount = 0;
  let entered = 0;
  let open: (() => void) | undefined;
  let gate = Promise.resolve();
  const closeGate = (): void => {
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
  };
  closeGate();
  const indexer: Indexer = {
    ...fx.indexer,
    search: async (): Promise<SearchHit[]> => {
      entered++;
      await gate;
      return [];
    },
  };
  const mcp = buildMcpRoutes({
    ...fx.serviceDeps,
    indexer,
    supervisor: { list: () => [], get: () => null, stop: async () => undefined },
    sessionClock: () => now,
    randomUUID: () => {
      uuidCount++;
      return crypto.randomUUID();
    },
    sweepScheduler: (fn, intervalMs) => {
      expect(intervalMs).toBe(MCP_SESSION_SWEEP_MS);
      sweepFn = fn;
      schedules++;
      return (): void => {
        stops++;
      };
    },
  });
  cleanup.push(mcp.close);
  const app = new Hono();
  app.route("/mcp", mcp.routes);
  return {
    app,
    mcp,
    sweep: (): void => sweepFn?.(),
    sweeping: (): boolean => schedules > stops,
    uuids: (): number => uuidCount,
    releaseSearch: (): void => {
      open?.();
      closeGate();
    },
    searchEntered: (): number => entered,
    advance: (ms: number): void => {
      now += ms;
    },
  };
}

async function initialize(app: Hono): Promise<Response> {
  return app.request("/mcp", {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json" },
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
}

async function open(app: Hono): Promise<string> {
  const res = await initialize(app);
  expect(res.status).toBe(200);
  await res.json();
  return res.headers.get("mcp-session-id") ?? "";
}

async function call(
  app: Hono,
  sid: string,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  return app.request("/mcp", {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json", "mcp-session-id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
    ...(signal !== undefined && { signal }),
  });
}

async function status(app: Hono, sid: string): Promise<number> {
  const res = await call(app, sid, "tools/list", {});
  await res.text();
  return res.status;
}

async function stream(app: Hono, sid: string): Promise<Response> {
  return app.request("/mcp", {
    method: "GET",
    headers: { accept: "text/event-stream", "mcp-session-id": sid },
  });
}

function search(app: Hono, sid: string, signal?: AbortSignal): Promise<Response> {
  return call(
    app,
    sid,
    "tools/call",
    { name: "search", arguments: { vault: "v", query: "q" } },
    signal,
  );
}

async function errorOf(res: Response): Promise<{ code: number; message: string }> {
  return ((await res.json()) as { error: { code: number; message: string } }).error;
}

describe("MCP session expiry", () => {
  test("a session idle for 24 hours ends, and not before", async () => {
    const h = await harness("life-expiry");
    const sid = await open(h.app);
    expect(h.sweeping()).toBe(true);
    h.advance(DAY - 1);
    h.sweep();
    expect(await status(h.app, sid)).toBe(200);
    h.advance(DAY);
    h.sweep();
    const res = await call(h.app, sid, "tools/list", {});
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe(-32001);
    expect(h.sweeping()).toBe(false);
  });

  test("a session with an open stream does not expire; it does once the stream ends", async () => {
    const h = await harness("life-stream");
    const sid = await open(h.app);
    const get = await stream(h.app, sid);
    expect(get.status).toBe(200);
    h.advance(2 * DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(200);
    await get.body?.cancel();
    h.advance(DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(404);
  });

  test("a session with a call running does not expire; it does once the call ends", async () => {
    const h = await harness("life-call");
    const sid = await open(h.app);
    const running = search(h.app, sid);
    await waitFor(() => h.searchEntered() === 1);
    h.advance(2 * DAY);
    h.sweep();
    h.releaseSearch();
    const done = await running;
    expect(done.status).toBe(200);
    await done.json();
    h.advance(DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(404);
  });

  test("a call whose client went away stops holding the session, and is answered when it ends", async () => {
    const h = await harness("life-abort");
    const sid = await open(h.app);
    const abort = new AbortController();
    const running = search(h.app, sid, abort.signal);
    await waitFor(() => h.searchEntered() === 1);
    abort.abort();
    h.advance(DAY);
    h.sweep();
    const res = await running;
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe(-32001);
    h.releaseSearch();
  });
});

describe("MCP session cap", () => {
  test(`an initialize beyond ${MCP_MAX_SESSIONS} sessions ends the one idle for longest`, async () => {
    const h = await harness("life-cap");
    const ids: string[] = [];
    for (let i = 0; i < MCP_MAX_SESSIONS; i++) {
      ids.push(await open(h.app));
      h.advance(1);
    }
    const [first, second, third] = ids as [string, string, string];
    expect(await status(h.app, first)).toBe(200);
    const fresh = await open(h.app);
    expect(await status(h.app, second)).toBe(404);
    expect(await status(h.app, first)).toBe(200);
    expect(await status(h.app, third)).toBe(200);
    expect(await status(h.app, fresh)).toBe(200);
  }, 60_000);

  test("an initialize is refused with 503 and allocates nothing when every session is busy", async () => {
    const h = await harness("life-busy");
    const streams: Response[] = [];
    for (let i = 0; i < MCP_MAX_SESSIONS - 1; i++) {
      const sid = await open(h.app);
      const get = await stream(h.app, sid);
      expect(get.status).toBe(200);
      streams.push(get);
    }
    const last = await open(h.app);
    const running = search(h.app, last);
    await waitFor(() => h.searchEntered() === 1);
    const before = h.uuids();
    const refused = await initialize(h.app);
    expect(refused.status).toBe(503);
    expect((await errorOf(refused)).code).toBe(-32000);
    expect(h.uuids()).toBe(before);
    h.releaseSearch();
    expect((await running).status).toBe(200);
    expect((await initialize(h.app)).status).toBe(200);
    expect(await status(h.app, last)).toBe(404);
    for (const s of streams) await s.body?.cancel();
  }, 60_000);
});

describe("MCP session release", () => {
  type Ender = (h: Harness, sid: string) => Promise<void>;
  const reasons: [string, boolean, Ender][] = [
    [
      "DELETE",
      true,
      async (h, sid): Promise<void> => {
        const res = await h.app.request("/mcp", {
          method: "DELETE",
          headers: { "mcp-session-id": sid },
        });
        expect(res.status).toBe(200);
      },
    ],
    [
      "shutdown",
      true,
      async (h): Promise<void> => {
        await h.mcp.close();
      },
    ],
    [
      "expiry",
      false,
      async (h): Promise<void> => {
        h.advance(DAY);
        h.sweep();
      },
    ],
    [
      "eviction",
      false,
      async (h): Promise<void> => {
        const rest: string[] = [];
        for (let i = 1; i < MCP_MAX_SESSIONS; i++) {
          h.advance(1);
          rest.push(await open(h.app));
        }
        await open(h.app);
        for (const sid of rest) {
          const res = await h.app.request("/mcp", {
            method: "DELETE",
            headers: { "mcp-session-id": sid },
          });
          expect(res.status).toBe(200);
        }
        await h.mcp.close();
      },
    ],
  ];

  for (const [reason, withStream, end] of reasons) {
    test(`nothing is retained after a session ends by ${reason}`, async () => {
      const closes = spyOn(Server.prototype, "close");
      try {
        const h = await harness(`life-release-${reason.toLowerCase()}`);
        const sid = await open(h.app);
        const get = withStream ? await stream(h.app, sid) : undefined;
        const before = closes.mock.calls.length;
        await end(h, sid);
        if (get !== undefined) {
          const reader = (get.body as ReadableStream<Uint8Array>).getReader();
          let chunk = await reader.read();
          while (!chunk.done) chunk = await reader.read();
        }
        expect(closes.mock.calls.length).toBeGreaterThan(before);
        expect(await status(h.app, sid)).toBe(404);
        expect(h.sweeping()).toBe(false);
      } finally {
        closes.mockRestore();
      }
    }, 60_000);
  }
});

describe("MCP shutdown", () => {
  test("close() answers running calls, ends streams, and refuses new sessions", async () => {
    const h = await harness("life-close");
    const sid = await open(h.app);
    const running = search(h.app, sid);
    await waitFor(() => h.searchEntered() === 1);
    await h.mcp.close();
    const res = await running;
    expect(res.status).toBe(404);
    const refused = await initialize(h.app);
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toEqual({
      code: -32000,
      message: "Service Unavailable: server is shutting down",
    });
    h.releaseSearch();
  });

  test("the default sweep scheduler runs on its interval and stops", async () => {
    let runs = 0;
    const stop = unrefSweepScheduler(() => {
      runs++;
    }, 1);
    await waitFor(() => runs >= 2);
    stop();
    const settled = runs;
    await Bun.sleep(5);
    expect(runs).toBe(settled);
  });
});
