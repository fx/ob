import { join } from "node:path";
import { Hono } from "hono";
import { type Config, DEFAULT_SYNC_HEALTH } from "../config/index.ts";
import type { Indexer, IndexerStatus } from "../indexer/index.ts";
import { createLogger, type Logger } from "../log.ts";
import { buildMcpRoutes } from "../mcp/index.ts";
import { isAllRunning, type Supervisor, unhealthyVaults } from "../obsidian/index.ts";
import type { GrepWorkerHandle } from "../vault/grepProtocol.ts";
import type { PathOpHooks } from "../vault/hooks.ts";
import { monotonicNow, type VaultDescriptor, type VaultServiceDeps } from "../vault/service.ts";
import { startingIndexerStatus } from "../vault/status.ts";
import { mapErrorToHttp } from "./errors.ts";
import { arrivalMiddleware } from "./middleware/arrival.ts";
import { REST_MAX_BODY_BYTES, restBodyLimit } from "./middleware/bodyLimit.ts";
import { logMiddleware } from "./middleware/log.ts";
import { getRequestId, requestIdMiddleware } from "./middleware/requestId.ts";
import { mountFileRoutes } from "./routes/files.ts";
import { mountFolderRoutes } from "./routes/folders.ts";
import { mountGrepRoutes } from "./routes/grep.ts";
import { mountPathRoutes } from "./routes/paths.ts";
import { mountSearchRoutes } from "./routes/search.ts";
import { mountTagRoutes } from "./routes/tags.ts";
import type { RouteDeps } from "./routes/types.ts";
import { mountVaultRoutes } from "./routes/vaults.ts";

export interface HttpAppDeps {
  readonly supervisor?: Supervisor;
  readonly indexer?: Indexer;
  readonly config?: Config;
  readonly logger?: Logger;
  readonly clock?: () => number;
  readonly mcpKeepAliveMs?: number;
  readonly hooks?: PathOpHooks;
  readonly spawnGrepWorker?: () => GrepWorkerHandle;
}

export interface HttpService {
  readonly app: Hono;
  readonly close: () => Promise<void>;
}

function buildVaultLookup(cfg: Config): (slug: string) => VaultDescriptor | null {
  const map = new Map<string, VaultDescriptor>();
  for (const v of cfg.vaults) {
    map.set(v.slug, {
      slug: v.slug,
      name: v.name,
      root: join(cfg.dataDir, "vaults", v.slug),
    });
  }
  return (slug): VaultDescriptor | null => map.get(slug) ?? null;
}

function silentWrite(_line: string): void {}

export function buildHttpApp(deps: HttpAppDeps = {}): Hono {
  return buildHttpService(deps).app;
}

export function buildHttpService(deps: HttpAppDeps = {}): HttpService {
  const app = new Hono();
  let close = (): Promise<void> => Promise.resolve();
  const logger = deps.logger ?? createLogger({ level: "error", write: silentWrite });

  app.use("*", requestIdMiddleware());
  app.use("*", logMiddleware({ logger }));
  app.use("/v1/*", arrivalMiddleware(deps.clock ?? monotonicNow));
  app.use("/v1/*", restBodyLimit(REST_MAX_BODY_BYTES));

  const healthzThreshold = (deps.config?.syncHealth ?? DEFAULT_SYNC_HEALTH).healthzFailureThreshold;
  app.get("/healthz", (c) => {
    const unhealthy = unhealthyVaults(deps.supervisor?.list() ?? [], healthzThreshold);
    return unhealthy.length === 0 ? c.json({ ok: true }) : c.json({ ok: false, unhealthy }, 503);
  });
  app.get("/readyz", (c) => {
    const sup = deps.supervisor;
    const vaults = sup === undefined ? [] : sup.list();
    const idx = deps.indexer;
    const registered = new Map<string, IndexerStatus>();
    if (idx !== undefined) {
      for (const s of idx.list()) registered.set(s.slug, s);
    }
    const indexers = vaults.map((v) => registered.get(v.slug) ?? startingIndexerStatus(v.slug));
    const ok = isAllRunning(vaults) && indexers.every((s) => s.state === "ready");
    return c.json({ ok, vaults, indexers }, ok ? 200 : 503);
  });

  if (deps.supervisor !== undefined && deps.indexer !== undefined && deps.config !== undefined) {
    const supervisor = deps.supervisor;
    const indexer = deps.indexer;
    const lookup = buildVaultLookup(deps.config);
    const serviceDeps: VaultServiceDeps = {
      vault: lookup,
      indexer,
      logger,
      ...(deps.clock !== undefined && { clock: deps.clock }),
      ...(deps.hooks !== undefined && { hooks: deps.hooks }),
      ...(deps.spawnGrepWorker !== undefined && { spawnGrepWorker: deps.spawnGrepWorker }),
    };
    const routeDeps: RouteDeps = { ...serviceDeps, supervisor, indexer };
    mountVaultRoutes(app, routeDeps);
    mountFileRoutes(app, routeDeps);
    mountFolderRoutes(app, routeDeps);
    mountPathRoutes(app, routeDeps);
    mountSearchRoutes(app, routeDeps);
    mountTagRoutes(app, routeDeps);
    mountGrepRoutes(app, routeDeps);
    const mcp = buildMcpRoutes({
      ...routeDeps,
      logger,
      ...(deps.mcpKeepAliveMs !== undefined && { keepAliveMs: deps.mcpKeepAliveMs }),
    });
    app.route("/mcp", mcp.routes);
    close = mcp.close;
  }

  app.onError((err, c) => {
    const env = mapErrorToHttp(err, getRequestId(c), logger, {
      method: c.req.method,
      path: c.req.path,
    });
    return c.json(env.body, env.status);
  });
  app.notFound((c) =>
    c.json({ error: { code: "not_found", message: `route ${c.req.path} not found` } }, 404),
  );

  return { app, close: (): Promise<void> => close() };
}
