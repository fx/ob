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

export interface McpRoutesDeps extends VaultServiceDeps {
  readonly supervisor: Supervisor;
  readonly indexer: Indexer;
  readonly logger?: Logger;
  readonly randomUUID?: () => string;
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

interface SessionPair {
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: Server;
  readonly scopeKey: string | undefined;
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

function rejectUnknownSession(c: Context): Response {
  return c.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    },
    404,
  );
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

export function buildMcpRoutes(deps: McpRoutesDeps): Hono {
  const registry = buildToolRegistry(deps);
  const slugs = (): readonly string[] => deps.supervisor.list().map((s) => s.slug);
  const resources = buildResourceHandler(deps, slugs);
  const unscopedSurface: McpSurface = { registry, resources, instructions: undefined };
  const sessions = new Map<string, SessionPair>();
  const newSessionId = deps.randomUUID ?? ((): string => crypto.randomUUID());
  const scopeSurfaces = new Map<string, McpSurface>();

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

  function disposeServer(server: Server): void {
    void server.close().catch((e: unknown) => {
      deps.logger?.warn("mcp server.close failed", {
        error: e instanceof Error ? e.message : String(e),
      });
    });
  }

  async function createPair(
    resolved: ResolvedScope | undefined,
    key: string | undefined,
  ): Promise<WebStandardStreamableHTTPServerTransport> {
    const surface = resolved === undefined ? unscopedSurface : scopedSurface(resolved);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: newSessionId,
      enableJsonResponse: true,
      onsessioninitialized: (id: string): void => {
        sessions.set(id, { transport, server, scopeKey: key });
      },
      onsessionclosed: (id: string): void => {
        const pair = sessions.get(id);
        if (pair !== undefined) disposeServer(pair.server);
        sessions.delete(id);
      },
    });
    transport.onclose = (): void => {
      if (transport.sessionId === undefined) return;
      const pair = sessions.get(transport.sessionId);
      if (pair !== undefined) disposeServer(pair.server);
      sessions.delete(transport.sessionId);
    };
    transport.onerror = (e: Error): void => {
      deps.logger?.warn("mcp transport error", { error: e.message });
    };
    const server = buildMcpServer(
      surface.registry,
      surface.resources,
      surface.instructions,
      deps.clock,
    );
    await server.connect(transport);
    return transport;
  }

  function pairFor(sid: string, key: string | undefined): SessionPair | undefined {
    const pair = sessions.get(sid);
    if (pair === undefined || pair.scopeKey !== key) return undefined;
    return pair;
  }

  async function handlePost(c: Context, resolved: ResolvedScope | undefined): Promise<Response> {
    const key = resolved === undefined ? undefined : scopeKey(resolved.scope);
    const sid = c.req.header("mcp-session-id");
    if (sid !== undefined) {
      const pair = pairFor(sid, key);
      if (pair === undefined) return rejectUnknownSession(c);
      return pair.transport.handleRequest(c.req.raw);
    }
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
    }
    const transport = await createPair(resolved, key);
    return transport.handleRequest(c.req.raw);
  }

  async function handleSession(c: Context, resolved: ResolvedScope | undefined): Promise<Response> {
    const sid = c.req.header("mcp-session-id");
    if (sid === undefined) return rejectMissingSession(c);
    const key = resolved === undefined ? undefined : scopeKey(resolved.scope);
    const pair = pairFor(sid, key);
    if (pair === undefined) return rejectUnknownSession(c);
    return pair.transport.handleRequest(c.req.raw);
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

  return app;
}
