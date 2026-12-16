import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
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
import { quietPeriod } from "../helpers/wait.ts";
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
  readonly lastUuid: () => string;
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
  let lastUuid = "";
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
      lastUuid = crypto.randomUUID();
      return lastUuid;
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
    lastUuid: (): string => lastUuid,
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

async function initialize(app: Hono, path = "/mcp"): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json" },
    body: INITIALIZE,
  });
}

interface HeldInitialize {
  readonly response: Promise<Response>;
  readonly reading: Promise<void>;
  finish(): void;
}

function heldInitialize(app: Hono, signal?: AbortSignal): HeldInitialize {
  let push: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pulled = (): void => undefined;
  const reading = new Promise<void>((resolve) => {
    pulled = resolve;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        push = controller;
      },
      pull(): void {
        pulled();
      },
    },
    { highWaterMark: 0 },
  );
  const response = Promise.resolve(
    app.request("/mcp", {
      method: "POST",
      headers: { accept: ACCEPT, "content-type": "application/json" },
      body,
      duplex: "half",
      ...(signal !== undefined && { signal }),
    } as RequestInit),
  );
  return {
    response,
    reading,
    finish: (): void => {
      push?.enqueue(new TextEncoder().encode(INITIALIZE));
      push?.close();
    },
  };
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

  test("a call whose client went away stops holding the session", async () => {
    const h = await harness("life-abort");
    const sid = await open(h.app);
    const abort = new AbortController();
    const running = search(h.app, sid, abort.signal);
    await waitFor(() => h.searchEntered() === 1);
    abort.abort();
    expect((await running).status).toBe(499);
    h.advance(DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(404);
    h.releaseSearch();
  });

  test("an aborted call is answered at once and lets go of its session while a stream keeps it open", async () => {
    const h = await harness("life-abort-stream");
    const sid = await open(h.app);
    const get = await stream(h.app, sid);
    for (let i = 1; i <= 3; i++) {
      const abort = new AbortController();
      const running = search(h.app, sid, abort.signal);
      await waitFor(() => h.searchEntered() === i);
      abort.abort();
      const res = await running;
      expect(res.status).toBe(499);
      expect((await errorOf(res)).code).toBe(-32000);
    }
    h.advance(2 * DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(200);
    await get.body?.cancel();
    h.advance(DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(404);
    h.releaseSearch();
  }, 5_000);

  test("a call whose client is gone before it is handled is answered at once", async () => {
    const h = await harness("life-abort-early");
    const sid = await open(h.app);
    const abort = new AbortController();
    abort.abort();
    const res = await search(h.app, sid, abort.signal);
    expect(res.status).toBe(499);
    h.advance(DAY);
    h.sweep();
    expect(await status(h.app, sid)).toBe(404);
    h.releaseSearch();
  }, 5_000);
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

describe("MCP cap admission", () => {
  async function fill(h: Harness): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < MCP_MAX_SESSIONS; i++) {
      ids.push(await open(h.app));
      h.advance(1);
    }
    return ids;
  }

  test("at the cap, a POST that is not a well-formed initialize evicts nothing", async () => {
    const h = await harness("life-cap-junk");
    const [oldest] = (await fill(h)) as [string];
    const junk: [RequestInit, number][] = [
      [{ headers: { accept: ACCEPT, "content-type": "application/json" }, body: "not json" }, 400],
      [{ headers: { accept: ACCEPT, "content-type": "text/plain" }, body: INITIALIZE }, 415],
      [
        {
          headers: { accept: "application/json", "content-type": "application/json" },
          body: INITIALIZE,
        },
        406,
      ],
      [
        {
          headers: { accept: ACCEPT, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        },
        400,
      ],
      [
        {
          headers: { accept: ACCEPT, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        },
        400,
      ],
    ];
    for (const [init, expected] of junk) {
      const res = await h.app.request("/mcp", { method: "POST", ...init });
      expect(res.status).toBe(expected);
      await res.text();
      expect(await status(h.app, oldest)).toBe(200);
      h.advance(MCP_MAX_SESSIONS);
    }
  }, 60_000);

  test("an initialize that finds no idle session left when it registers is refused with 503", async () => {
    const h = await harness("life-cap-late");
    const ids = await fill(h);
    const streams: Response[] = [];
    for (const sid of ids.slice(1)) streams.push(await stream(h.app, sid));
    const held = heldInitialize(h.app);
    await held.reading;
    streams.push(await stream(h.app, ids[0] ?? ""));
    held.finish();
    const res = await held.response;
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe(-32000);
    expect(await status(h.app, h.lastUuid())).toBe(404);
    for (const sid of ids) expect(await status(h.app, sid)).toBe(200);
    for (const s of streams) await s.body?.cancel();
  }, 60_000);
});

describe("MCP request bookkeeping", () => {
  test("completed requests leave nothing attached to their session", async () => {
    const h = await harness("life-retain");
    const sid = await open(h.app);
    const handle = spyOn(
      WebStandardStreamableHTTPServerTransport.prototype,
      "handleRequest",
    ).mockImplementation(async () => Response.json({ jsonrpc: "2.0", id: 2, result: {} }));
    const refs: WeakRef<Response>[] = [];
    try {
      const ping = async (): Promise<void> => {
        const res = await call(h.app, sid, "ping", {});
        expect(res.status).toBe(200);
        await res.text();
        refs.push(new WeakRef(res));
      };
      for (let i = 0; i < 50; i++) await ping();
    } finally {
      handle.mockRestore();
    }
    await Bun.sleep(0);
    Bun.gc(true);
    await Bun.sleep(0);
    Bun.gc(true);
    expect(refs.filter((r) => r.deref() !== undefined).length).toBeLessThan(5);
    expect(await status(h.app, sid)).toBe(200);
  });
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

describe("MCP initialize that does not hand out its session", () => {
  type After = (res: Response, abort: AbortController, h: Harness) => Promise<Response>;

  function heldBody(res: Response, onRead: () => void | Promise<void>): Promise<Response> {
    return res.text().then((text) => {
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller): Promise<void> {
            await onRead();
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: res.status, headers: res.headers });
    });
  }

  const outcomes: [string, number, boolean, After][] = [
    [
      "the client aborts after registration",
      499,
      false,
      async (_res, abort): Promise<Response> => {
        abort.abort();
        return new Promise<Response>(() => undefined);
      },
    ],
    [
      "the transport fails after registration",
      500,
      false,
      async (): Promise<Response> => {
        throw new Error("transport failed");
      },
    ],
    [
      "the answer is an HTTP error",
      400,
      false,
      async (res): Promise<Response> =>
        new Response(await res.text(), { status: 400, headers: res.headers }),
    ],
    [
      "the answer is a JSON-RPC error",
      200,
      false,
      async (res): Promise<Response> =>
        Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } },
          { headers: res.headers },
        ),
    ],
    [
      "the answer is not JSON",
      200,
      false,
      async (res): Promise<Response> => new Response("nope", { headers: res.headers }),
    ],
    [
      "the answer carries no session id",
      200,
      false,
      async (res): Promise<Response> => Response.json(await res.json()),
    ],
    [
      "the client aborts while the answer is being checked",
      499,
      false,
      (res, abort): Promise<Response> => heldBody(res, () => abort.abort()),
    ],
    [
      "shutdown begins while the answer is being checked",
      503,
      true,
      (res, _abort, h): Promise<Response> => heldBody(res, () => h.mcp.close()),
    ],
  ];

  for (const [outcome, expected, closes, after] of outcomes) {
    test(`releases the registered session when ${outcome}`, async () => {
      const h = await harness(`life-init-${outcome.split(" ").slice(-2).join("-")}`);
      const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest;
      const abort = new AbortController();
      const handle = spyOn(
        WebStandardStreamableHTTPServerTransport.prototype,
        "handleRequest",
      ).mockImplementation(async function (
        this: WebStandardStreamableHTTPServerTransport,
        req: Request,
      ): Promise<Response> {
        return after(await original.call(this, req), abort, h);
      });
      try {
        const res = await h.app.request("/mcp", {
          method: "POST",
          headers: { accept: ACCEPT, "content-type": "application/json" },
          body: INITIALIZE,
          signal: abort.signal,
        });
        expect(res.status).toBe(expected);
        await res.text();
        expect(h.uuids()).toBe(1);
      } finally {
        handle.mockRestore();
      }
      expect(await status(h.app, h.lastUuid())).toBe(404);
      expect(h.sweeping()).toBe(false);
      const next = await initialize(h.app);
      expect(next.status).toBe(closes ? 503 : 200);
      await next.text();
    });
  }
});

describe("MCP shutdown", () => {
  test("an initialize registered when shutdown begins is refused and releases its session", async () => {
    const h = await harness("life-close-registered");
    const original = WebStandardStreamableHTTPServerTransport.prototype.handleRequest;
    const handle = spyOn(
      WebStandardStreamableHTTPServerTransport.prototype,
      "handleRequest",
    ).mockImplementation(async function (
      this: WebStandardStreamableHTTPServerTransport,
      req: Request,
    ): Promise<Response> {
      const res = await original.call(this, req);
      await h.mcp.close();
      return res;
    });
    try {
      const res = await initialize(h.app);
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe(-32000);
    } finally {
      handle.mockRestore();
    }
    expect(h.uuids()).toBe(1);
    expect(await status(h.app, h.lastUuid())).toBe(404);
    expect(h.sweeping()).toBe(false);
  });

  test("an initialize whose body is still arriving at shutdown is refused and registers nothing", async () => {
    const h = await harness("life-close-body");
    const held = heldInitialize(h.app);
    await held.reading;
    await h.mcp.close();
    held.finish();
    const res = await held.response;
    expect(res.status).toBe(503);
    const sid = h.lastUuid();
    const get = await stream(h.app, sid);
    expect(get.status).toBe(404);
    expect(h.sweeping()).toBe(false);
  });

  test("an initialize whose client goes away while its body arrives is answered at once and registers nothing", async () => {
    const h = await harness("life-init-abort");
    const abort = new AbortController();
    const held = heldInitialize(h.app, abort.signal);
    await held.reading;
    abort.abort();
    const res = await held.response;
    expect(res.status).toBe(499);
    expect(h.uuids()).toBe(0);
    expect(h.sweeping()).toBe(false);
  }, 5_000);

  test("an initialize whose client is already gone builds no session", async () => {
    const h = await harness("life-init-gone");
    const connects = spyOn(Server.prototype, "connect");
    try {
      const res = await h.app.request("/mcp", {
        method: "POST",
        headers: { accept: ACCEPT, "content-type": "application/json" },
        body: INITIALIZE,
        signal: AbortSignal.abort(),
      });
      expect(res.status).toBe(499);
      await Bun.sleep(0);
      expect(connects).not.toHaveBeenCalled();
    } finally {
      connects.mockRestore();
    }
    expect(h.uuids()).toBe(0);
    expect(h.sweeping()).toBe(false);
  });

  test("an initialize still checking its scope root at shutdown is refused", async () => {
    const h = await harness("life-close-scope");
    const pending = initialize(h.app, "/mcp/v");
    await h.mcp.close();
    const res = await pending;
    expect(res.status).toBe(503);
    expect(h.uuids()).toBe(0);
    expect(h.sweeping()).toBe(false);
  });

  test("shutdown refuses a registration whose transport outlived close()", async () => {
    const h = await harness("life-close-register");
    const held = heldInitialize(h.app);
    await held.reading;
    const closes = spyOn(Server.prototype, "close").mockImplementation(() => Promise.resolve());
    try {
      await h.mcp.close();
    } finally {
      closes.mockRestore();
    }
    held.finish();
    expect((await held.response).status).toBe(503);
    expect(await status(h.app, h.lastUuid())).toBe(404);
    expect(h.sweeping()).toBe(false);
  });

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
    await quietPeriod(5);
    expect(runs).toBe(settled);
  });
});
