import { join } from "node:path";
import { InvalidPathError, assertSafeRelativePath } from "../errors.ts";
import type {
  Indexer,
  SearchHit,
  SearchOptions,
  TagListing,
  TagListingOptions,
} from "../indexer/index.ts";
import type { Logger } from "../log.ts";
import type { VaultStatus } from "../obsidian/index.ts";
import { type VaultPath, assertNotSymlinkEscape, vaultPath } from "../vault/path.ts";
import type { StatusDeps } from "../vault/status.ts";
import { mapErrorToMcpResult, resourceFailure } from "./errors.ts";
import type { McpRoutesDeps } from "./index.ts";
import { URI_SCHEME, notFound } from "./resources.ts";
import type { ResourceHandler } from "./resources.ts";
import type { McpToolResult, ToolCallExtra, ToolDefinition } from "./tool.ts";

export interface McpScope {
  readonly slug: string;
  readonly prefix: string;
}

export type ScopeRejection =
  | { readonly kind: "invalid_prefix" }
  | { readonly kind: "unknown_vault"; readonly slug: string };

export type ScopeParseResult =
  | { readonly ok: true; readonly scope: McpScope }
  | { readonly ok: false; readonly rejection: ScopeRejection };

const INVALID_PREFIX: ScopeParseResult = Object.freeze({
  ok: false,
  rejection: Object.freeze({ kind: "invalid_prefix" }),
} as const);

export function parseScope(
  rawSegments: readonly string[],
  hasVault: (slug: string) => boolean,
): ScopeParseResult {
  const decoded: string[] = [];
  for (const raw of rawSegments) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return INVALID_PREFIX;
    }
    if (seg.includes("/") || seg.includes("\\")) return INVALID_PREFIX;
    decoded.push(seg);
  }
  const slug = decoded[0];
  if (slug === undefined) return INVALID_PREFIX;
  const prefix = decoded
    .slice(1)
    .filter((seg) => seg !== "" && seg !== ".")
    .join("/");
  if (prefix !== "") {
    try {
      assertSafeRelativePath(prefix);
    } catch {
      return INVALID_PREFIX;
    }
  }
  if (!hasVault(slug)) return { ok: false, rejection: { kind: "unknown_vault", slug } };
  return { ok: true, scope: { slug, prefix } };
}

export function scopeKey(scope: McpScope): string {
  return `${scope.slug}\0${scope.prefix}`;
}

export function scopeRootPath(vaultRoot: string, scope: McpScope): string {
  return join(vaultRoot, scope.prefix);
}

const SCOPE_ROOT_CHECK_FAILED = "scope root check failed";

export async function assertScopeRootSafe(
  scopeRoot: string,
  vaultRoot: string,
  logger?: Logger,
): Promise<void> {
  try {
    await assertNotSymlinkEscape(scopeRoot, vaultRoot);
  } catch (e) {
    if (e instanceof InvalidPathError) {
      throw new InvalidPathError(".", "scope root is not a directory inside the vault");
    }
    logger?.error(SCOPE_ROOT_CHECK_FAILED, { err: String(e) });
    throw new Error(SCOPE_ROOT_CHECK_FAILED);
  }
}

export function guardToolDefinition(
  tool: ToolDefinition,
  check: () => Promise<void>,
): ToolDefinition {
  return {
    ...tool,
    call: async (raw: unknown, extra?: ToolCallExtra): Promise<McpToolResult> => {
      try {
        await check();
      } catch (e) {
        return mapErrorToMcpResult(e, extra?.logger, { tool: tool.name });
      }
      return tool.call(raw, extra);
    },
  };
}

export function guardResourceHandler(
  handler: ResourceHandler,
  check: () => Promise<void>,
  logger?: Logger,
): ResourceHandler {
  const guard = async (uri: string): Promise<void> => {
    try {
      await check();
    } catch (e) {
      if (e instanceof InvalidPathError) throw notFound(uri);
      throw resourceFailure(e, logger, { check: "scope root" });
    }
  };
  return {
    async list(cursor: string | undefined) {
      await guard(URI_SCHEME);
      return handler.list(cursor);
    },
    async read(uri: string) {
      await guard(uri);
      return handler.read(uri);
    },
  };
}

function withScopedFilter(opts: SearchOptions | undefined, scope: McpScope): SearchOptions {
  const base = opts ?? {};
  const raw = base.filter?.pathPrefix;
  const caller = raw === "" ? undefined : raw;
  if (caller !== undefined) assertSafeRelativePath(caller);
  if (scope.prefix === "") return base;
  const pathPrefix = caller === undefined ? `${scope.prefix}/` : `${scope.prefix}/${caller}`;
  return { ...base, filter: { ...base.filter, pathPrefix } };
}

function withScopedTagPrefix(
  opts: TagListingOptions | undefined,
  scope: McpScope,
): TagListingOptions {
  const { pathPrefix: raw, ...rest } = opts ?? {};
  const caller = raw === "" ? undefined : raw;
  if (caller !== undefined) assertSafeRelativePath(caller);
  if (scope.prefix === "") return caller === undefined ? rest : { ...rest, pathPrefix: caller };
  const pathPrefix = caller === undefined ? `${scope.prefix}/` : `${scope.prefix}/${caller}`;
  return { ...rest, pathPrefix };
}

export function scopeDeps(deps: McpRoutesDeps, scope: McpScope): McpRoutesDeps {
  const inner = deps.vault(scope.slug);
  if (inner === null) throw new Error(`scope references unknown vault "${scope.slug}"`);
  const root = scopeRootPath(inner.root, scope);
  const under = (p: VaultPath): VaultPath =>
    scope.prefix === "" ? p : vaultPath(`${scope.prefix}/${p}`);
  const strip = (p: string): string | null => {
    if (scope.prefix === "") return p;
    return p.startsWith(`${scope.prefix}/`) ? p.slice(scope.prefix.length + 1) : null;
  };

  const indexer: Indexer = {
    status: (s) => deps.indexer.status(s),
    list: () => deps.indexer.list(),
    stop: () => deps.indexer.stop(),
    reindex: (s, p) => deps.indexer.reindex(s, under(p)),
    drop: (s, p, opts) => deps.indexer.drop(s, under(p), opts),
    dropHidden: (s, p) => deps.indexer.dropHidden(s, under(p)),
    isIndexable: (s, p) => deps.indexer.isIndexable(s, under(p)),
    indexedPaths: async (s, prefix): Promise<string[]> => {
      const paths = await deps.indexer.indexedPaths(
        s,
        scope.prefix === "" ? prefix : `${scope.prefix}/${prefix}`,
      );
      return paths.flatMap((p) => {
        const rel = strip(p);
        return rel === null ? [] : [rel];
      });
    },
    search: async (s, q, opts): Promise<SearchHit[]> => {
      const hits = await deps.indexer.search(s, q, withScopedFilter(opts, scope));
      return hits.flatMap((h) => {
        const path = strip(h.path);
        return path === null ? [] : [{ ...h, path }];
      });
    },
    tags: async (s, opts): Promise<TagListing> =>
      deps.indexer.tags(s, withScopedTagPrefix(opts, scope)),
  };

  return {
    ...deps,
    vault: (s) => (s === scope.slug ? { ...inner, root } : null),
    indexer,
    linkScope: (s) => (s === scope.slug ? { root: inner.root, prefix: scope.prefix } : null),
  };
}

function withoutLogPath(status: VaultStatus): VaultStatus {
  return { ...status, watchdog: { ...status.watchdog, logPath: null } };
}

export function scopeStatusDeps(deps: StatusDeps, scope: McpScope): StatusDeps {
  return {
    supervisor: {
      list: () =>
        deps.supervisor
          .list()
          .filter((s) => s.slug === scope.slug)
          .map(withoutLogPath),
      get: (s) => {
        const status = s === scope.slug ? deps.supervisor.get(s) : null;
        return status === null ? null : withoutLogPath(status);
      },
      stop: () => deps.supervisor.stop(),
    },
    indexer: {
      list: () => deps.indexer.list().filter((i) => i.slug === scope.slug),
      status: (s) => (s === scope.slug ? deps.indexer.status(s) : null),
    },
  };
}
