import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type Context, Hono } from "hono";
import type { Indexer } from "../indexer/index.ts";
import type { Logger } from "../log.ts";
import type { Supervisor } from "../obsidian/index.ts";
import type { VaultServiceDeps } from "../vault/files.ts";
import type { StatusDeps } from "../vault/status.ts";
import { type ResourceHandler, buildResourceHandler } from "./resources.ts";
import { SCOPED_INSTRUCTIONS, VAULT_WIDE_COUNTS_NOTE, scopeToolDefinition } from "./scope-tools.ts";
import {
  type McpScope,
  assertScopeRootSafe,
  guardResourceHandler,
  guardToolDefinition,
  parseScope,
  scopeDeps,
  scopeKey,
  scopeRootPath,
  scopeStatusDeps,
} from "./scope.ts";
import { type ToolRegistry, buildMcpServer, createToolRegistry } from "./server.ts";
import type { ToolDefinition } from "./tool.ts";
import { appendFileTool } from "./tools/append_file.ts";
import { copyTool } from "./tools/copy.ts";
import { createFolderTool } from "./tools/create_folder.ts";
import { deleteTool } from "./tools/delete.ts";
import { grepTool } from "./tools/grep.ts";
import { listTool } from "./tools/list.ts";
import { listTagsTool } from "./tools/list_tags.ts";
import { listVaultsTool } from "./tools/list_vaults.ts";
import { moveTool } from "./tools/move.ts";
import { patchFileTool } from "./tools/patch_file.ts";
import { readFileTool } from "./tools/read_file.ts";
import { searchTool } from "./tools/search.ts";
import { vaultStatusTool } from "./tools/vault_status.ts";
import { writeFileTool } from "./tools/write_file.ts";

export const MCP_SSE_KEEP_ALIVE_MS = 15_000;
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const MCP_SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
export const MCP_MAX_SESSIONS = 1000;
export const MCP_SESSION_SWEEP_MS = 60_000;

export type SweepScheduler = (sweep: () => void, intervalMs: number) => () => void;

export const unrefSweepScheduler: SweepScheduler = (sweep, intervalMs) => {
  const timer = setInterval(sweep, intervalMs);
  timer.unref();
  return (): void => clearInterval(timer);
};

export interface McpRoutesDeps extends VaultServiceDeps {
  readonly supervisor: Supervisor;
  readonly indexer: Indexer;
  readonly logger?: Logger;
  readonly randomUUID?: () => string;
  readonly keepAliveMs?: number;
  readonly sweepScheduler?: SweepScheduler;
  readonly sessionClock?: () => number;
}

export interface McpRoutes {
  readonly routes: Hono;
  readonly close: () => Promise<void>;
}

export function buildToolRegistry(deps: McpRoutesDeps): ToolRegistry {
  const registry = createToolRegistry();
  const statusDeps = { supervisor: deps.supervisor, indexer: deps.indexer };
  registry.register(listVaultsTool(statusDeps));
  registry.register(vaultStatusTool(statusDeps));
  registry.register(listTool(deps));
  registry.register(readFileTool(deps));
  registry.register(writeFileTool(deps));
  registry.register(patchFileTool(deps));
  registry.register(appendFileTool(deps));
  registry.register(createFolderTool(deps));
  registry.register(deleteTool(deps));
  registry.register(moveTool(deps));
  registry.register(copyTool(deps));
  registry.register(searchTool(deps));
  registry.register(listTagsTool(deps));
  registry.register(grepTool(deps));
  return registry;
}

const SCOPE_ROUTE_PATTERNS = ["/:slug/:prefix{.+}", "/:slug"] as const;

export const SCOPE_SURFACE_CACHE_MAX = 64;

function rawRequestPath(url: string): string {
  const authority = url.indexOf("://") + 3;
  const start = url.indexOf("/", authority);
  if (start < 0) return "/";
  const cuts = [url.indexOf("?", start), url.indexOf("#", start)].filter((i) => i >= 0);
  return url.slice(start, cuts.length === 0 ? url.length : Math.min(...cuts));
}

function rawScopeSegments(c: Context): readonly string[] {
  const routePath = c.req.routePath;
  const pattern = SCOPE_ROUTE_PATTERNS.find((p) => routePath.endsWith(p));
  if (pattern === undefined) return [];
  const mount = routePath.slice(0, routePath.length - pattern.length);
  const mountDepth = mount.split("/").length - 1;
  return rawRequestPath(c.req.url)
    .split("/")
    .slice(1 + mountDepth);
}

interface ResolvedScope {
  readonly scope: McpScope;
  readonly vaultRoot: string;
}

interface McpSurface {
  readonly registry: ToolRegistry;
  readonly resources: ResourceHandler;
  readonly instructions: string | undefined;
}

interface Session {
  readonly id: string;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: Server;
  readonly scopeKey: string | undefined;
  readonly waiters: Set<(answer: Response) => void>;
  lastActive: number;
  running: number;
  streams: number;
}

interface Pair {
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: Server;
}

interface Admission {
  readonly answer: (answer: Response) => void;
  readonly answered: Promise<Response>;
  done: boolean;
  pair: Pair | undefined;
  session: Session | undefined;
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function unknownSession(): Response {
  return jsonRpcError(404, -32001, "Session not found");
}

function requestAborted(): Response {
  return jsonRpcError(499, -32000, "Client Closed Request");
}

function watchAbort(signal: AbortSignal, react: () => void): () => void {
  signal.addEventListener("abort", react, { once: true });
  if (signal.aborted) react();
  return (): void => signal.removeEventListener("abort", react);
}

function trackStream(
  body: ReadableStream<Uint8Array>,
  onEnd: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let open = true;
  const finish = (): void => {
    if (!open) return;
    open = false;
    onEnd();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (e) {
        finish();
        controller.error(e);
      }
    },
    cancel(reason): Promise<void> {
      finish();
      return reader.cancel(reason);
    },
  });
}

function rejectMissingSession(c: Context): Response {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" },
      id: null,
    },
    400,
  );
}

function rejectUnavailable(message: string): Response {
  return jsonRpcError(503, -32000, `Service Unavailable: ${message}`);
}

function rejectShuttingDown(): Response {
  return rejectUnavailable("server is shutting down");
}

function rejectTooMany(): Response {
  return rejectUnavailable("too many MCP sessions");
}

function rejectInvalidScope(c: Context): Response {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: invalid MCP scope" },
      id: null,
    },
    400,
  );
}

function rejectUnknownVault(c: Context, slug: string): Response {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: `Not Found: unknown vault "${slug}"` },
      id: null,
    },
    404,
  );
}

export function buildMcpRoutes(deps: McpRoutesDeps): McpRoutes {
  const registry = buildToolRegistry(deps);
  const slugs = (): readonly string[] => deps.supervisor.list().map((s) => s.slug);
  const resources = buildResourceHandler(deps, slugs);
  const unscopedSurface: McpSurface = { registry, resources, instructions: undefined };
  const sessions = new Map<string, Session>();
  const newSessionId = deps.randomUUID ?? ((): string => crypto.randomUUID());
  const scopeSurfaces = new Map<string, McpSurface>();
  const now = deps.sessionClock ?? ((): number => performance.now());
  const keepAliveMs = deps.keepAliveMs ?? MCP_SSE_KEEP_ALIVE_MS;
  const schedule = deps.sweepScheduler ?? unrefSweepScheduler;
  const admissions = new Set<Admission>();
  let stopSweep: (() => void) | undefined;
  let closed = false;

  function resolveScope(c: Context): ResolvedScope | Response {
    const parsed = parseScope(rawScopeSegments(c), (slug) => deps.vault(slug) !== null);
    if (!parsed.ok) {
      return parsed.rejection.kind === "unknown_vault"
        ? rejectUnknownVault(c, parsed.rejection.slug)
        : rejectInvalidScope(c);
    }
    const vault = deps.vault(parsed.scope.slug);
    if (vault === null) return rejectUnknownVault(c, parsed.scope.slug);
    return { scope: parsed.scope, vaultRoot: vault.root };
  }

  function buildScopedSurface(resolved: ResolvedScope): McpSurface {
    const { scope, vaultRoot } = resolved;
    const scopeRoot = scopeRootPath(vaultRoot, scope);
    const check = (): Promise<void> => assertScopeRootSafe(scopeRoot, vaultRoot, deps.logger);
    const scoped = scopeDeps(deps, scope);
    const statusDeps: StatusDeps = scopeStatusDeps(
      { supervisor: deps.supervisor, indexer: deps.indexer },
      scope,
    );
    const scopedRegistry = createToolRegistry();
    const add = (t: ToolDefinition, descriptionSuffix?: string): void => {
      scopedRegistry.register(
        guardToolDefinition(scopeToolDefinition(t, scope.slug, descriptionSuffix), check),
      );
    };
    add(listVaultsTool(statusDeps));
    add(vaultStatusTool(statusDeps), VAULT_WIDE_COUNTS_NOTE);
    add(listTool(scoped));
    add(readFileTool(scoped));
    add(writeFileTool(scoped));
    add(patchFileTool(scoped));
    add(appendFileTool(scoped));
    add(createFolderTool(scoped));
    add(deleteTool(scoped));
    add(moveTool(scoped));
    add(copyTool(scoped));
    add(searchTool(scoped));
    add(listTagsTool(scoped));
    add(grepTool(scoped));
    return {
      registry: scopedRegistry,
      resources: guardResourceHandler(
        buildResourceHandler(scoped, () => [scope.slug]),
        check,
        deps.logger,
      ),
      instructions: SCOPED_INSTRUCTIONS,
    };
  }

  function scopedSurface(resolved: ResolvedScope): McpSurface {
    const key = scopeKey(resolved.scope);
    const cached = scopeSurfaces.get(key);
    if (cached !== undefined) {
      scopeSurfaces.delete(key);
      scopeSurfaces.set(key, cached);
      return cached;
    }
    const built = buildScopedSurface(resolved);
    scopeSurfaces.set(key, built);
    for (const oldest of scopeSurfaces.keys()) {
      if (scopeSurfaces.size <= SCOPE_SURFACE_CACHE_MAX) break;
      scopeSurfaces.delete(oldest);
    }
    return built;
  }

  function disposeServer(server: Server): Promise<void> {
    return server.close().catch((e: unknown) => {
      deps.logger?.warn("mcp server.close failed", {
        error: e instanceof Error ? e.message : String(e),
      });
    });
  }

  function idle(session: Session): boolean {
    return session.running === 0 && session.streams === 0;
  }

  function release(id: string): Promise<void> {
    const session = sessions.get(id);
    if (session === undefined) return Promise.resolve();
    sessions.delete(id);
    for (const answer of session.waiters) answer(unknownSession());
    session.waiters.clear();
    if (sessions.size === 0 && stopSweep !== undefined) {
      stopSweep();
      stopSweep = undefined;
    }
    return disposeServer(session.server);
  }

  function sweep(): void {
    const at = now();
    for (const session of [...sessions.values()]) {
      if (idle(session) && at - session.lastActive >= MCP_SESSION_IDLE_MS) void release(session.id);
    }
  }

  function longestIdle(): Session | undefined {
    let oldest: Session | undefined;
    for (const session of sessions.values()) {
      if (!idle(session)) continue;
      if (oldest === undefined || session.lastActive < oldest.lastActive) oldest = session;
    }
    return oldest;
  }

  function hasRoom(): boolean {
    return sessions.size < MCP_MAX_SESSIONS || longestIdle() !== undefined;
  }

  function register(id: string, admission: Admission, pair: Pair, key: string | undefined): void {
    if (admission.done) {
      void disposeServer(pair.server);
      return;
    }
    if (sessions.size >= MCP_MAX_SESSIONS) {
      const victim = longestIdle();
      if (victim === undefined) {
        admission.answer(rejectTooMany());
        void disposeServer(pair.server);
        return;
      }
      void release(victim.id);
    }
    const session: Session = {
      id,
      transport: pair.transport,
      server: pair.server,
      scopeKey: key,
      waiters: new Set([admission.answer]),
      lastActive: now(),
      running: 1,
      streams: 0,
    };
    sessions.set(id, session);
    admission.session = session;
    if (stopSweep === undefined) stopSweep = schedule(sweep, MCP_SESSION_SWEEP_MS);
  }

  function track(): Admission {
    const { promise: answered, resolve } = Promise.withResolvers<Response>();
    const admission: Admission = {
      answer: (answer: Response): void => {
        admission.done = true;
        resolve(answer);
      },
      answered,
      done: false,
      pair: undefined,
      session: undefined,
    };
    admissions.add(admission);
    return admission;
  }

  function buildPair(
    admission: Admission,
    resolved: ResolvedScope | undefined,
    key: string | undefined,
  ): Pair {
    const surface = resolved === undefined ? unscopedSurface : scopedSurface(resolved);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: newSessionId,
      enableJsonResponse: true,
      maxRequestBodySize: MCP_MAX_BODY_BYTES,
      keepAliveMs,
      onsessioninitialized: (id: string): void => {
        register(id, admission, pair, key);
      },
      onsessionclosed: (id: string): void => {
        void release(id);
      },
    });
    transport.onclose = (): void => {
      if (transport.sessionId === undefined) return;
      void release(transport.sessionId);
    };
    transport.onerror = (e: Error): void => {
      deps.logger?.warn("mcp transport error", { error: e.message });
    };
    const server = buildMcpServer(
      surface.registry,
      surface.resources,
      surface.instructions,
      deps.clock,
      deps.logger,
    );
    const pair: Pair = { transport, server };
    admission.pair = pair;
    return pair;
  }

  async function handedOut(admission: Admission, res: Response): Promise<boolean> {
    const session = admission.session;
    if (session === undefined) return true;
    if (admission.done || res.status !== 200) return false;
    if (res.headers.get("mcp-session-id") !== session.id) return false;
    try {
      const body = (await res.clone().json()) as { result?: unknown };
      return body.result !== undefined && !admission.done;
    } catch {
      return false;
    }
  }

  function abandon(admission: Admission): void {
    if (admission.session !== undefined) void release(admission.session.id);
  }

  function settle(admission: Admission): void {
    admissions.delete(admission);
    const session = admission.session;
    if (session !== undefined) {
      session.waiters.delete(admission.answer);
      session.running--;
      session.lastActive = now();
    } else if (admission.pair !== undefined) {
      void disposeServer(admission.pair.server);
    }
  }

  function sessionFor(sid: string, key: string | undefined): Session | undefined {
    const session = sessions.get(sid);
    if (session === undefined || session.scopeKey !== key) return undefined;
    return session;
  }

  function withStreamTracked(session: Session, res: Response): Response {
    const isStream = res.headers.get("content-type")?.startsWith("text/event-stream") === true;
    if (!isStream || res.body === null) return res;
    session.streams++;
    const body = trackStream(res.body, () => {
      session.streams--;
      session.lastActive = now();
    });
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  async function untilEnded(
    session: Session,
    handled: Promise<Response>,
    signal: AbortSignal,
  ): Promise<Response> {
    const { promise: ended, resolve } = Promise.withResolvers<Response>();
    session.waiters.add(resolve);
    const unwatch = watchAbort(signal, () => resolve(requestAborted()));
    try {
      return await Promise.race([ended, handled]);
    } finally {
      unwatch();
      session.waiters.delete(resolve);
    }
  }

  async function forward(session: Session, req: Request): Promise<Response> {
    session.running++;
    session.lastActive = now();
    try {
      const handled = session.transport.handleRequest(req);
      const res =
        req.method === "POST" ? await untilEnded(session, handled, req.signal) : await handled;
      return withStreamTracked(session, res);
    } finally {
      session.running--;
      session.lastActive = now();
    }
  }

  async function initialize(
    c: Context,
    resolved: ResolvedScope | undefined,
    key: string | undefined,
    admission: Admission,
  ): Promise<Response> {
    if (resolved !== undefined) {
      try {
        await assertScopeRootSafe(
          scopeRootPath(resolved.vaultRoot, resolved.scope),
          resolved.vaultRoot,
          deps.logger,
        );
      } catch {
        return rejectInvalidScope(c);
      }
      if (admission.done) return admission.answered;
    }
    if (!hasRoom()) return rejectTooMany();
    const pair = buildPair(admission, resolved, key);
    await pair.server.connect(pair.transport);
    return pair.transport.handleRequest(c.req.raw);
  }

  async function handlePost(c: Context, resolved: ResolvedScope | undefined): Promise<Response> {
    const key = resolved === undefined ? undefined : scopeKey(resolved.scope);
    const sid = c.req.header("mcp-session-id");
    if (sid !== undefined) {
      const session = sessionFor(sid, key);
      if (session === undefined) return unknownSession();
      return forward(session, c.req.raw);
    }
    if (closed) return rejectShuttingDown();
    const admission = track();
    const unwatch = watchAbort(c.req.raw.signal, () => admission.answer(requestAborted()));
    try {
      const res = await Promise.race([admission.answered, initialize(c, resolved, key, admission)]);
      const handed = await handedOut(admission, res);
      const answer = admission.done ? await admission.answered : res;
      if (!handed) abandon(admission);
      return answer;
    } catch (e) {
      abandon(admission);
      throw e;
    } finally {
      unwatch();
      settle(admission);
    }
  }

  async function handleSession(c: Context, resolved: ResolvedScope | undefined): Promise<Response> {
    const sid = c.req.header("mcp-session-id");
    if (sid === undefined) return rejectMissingSession(c);
    const key = resolved === undefined ? undefined : scopeKey(resolved.scope);
    const session = sessionFor(sid, key);
    if (session === undefined) return unknownSession();
    return forward(session, c.req.raw);
  }

  function scoped(
    handler: (c: Context, resolved: ResolvedScope) => Promise<Response>,
  ): (c: Context) => Promise<Response> {
    return async (c: Context): Promise<Response> => {
      const resolved = resolveScope(c);
      if (resolved instanceof Response) return resolved;
      return handler(c, resolved);
    };
  }

  const app = new Hono();

  app.post("/", (c) => handlePost(c, undefined));
  app.get("/", (c) => handleSession(c, undefined));
  app.delete("/", (c) => handleSession(c, undefined));

  for (const pattern of SCOPE_ROUTE_PATTERNS) {
    app.post(pattern, scoped(handlePost));
    app.get(pattern, scoped(handleSession));
    app.delete(pattern, scoped(handleSession));
  }

  async function close(): Promise<void> {
    closed = true;
    for (const admission of admissions) admission.answer(rejectShuttingDown());
    const pending = [...admissions].filter((admission) => admission.session === undefined);
    await Promise.all([
      ...pending.flatMap((admission) =>
        admission.pair === undefined ? [] : [disposeServer(admission.pair.server)],
      ),
      ...[...sessions.keys()].map(release),
    ]);
  }

  return { routes: app, close };
}
