import type { Context, Hono } from "hono";
import type { ZodType, z } from "zod";
import { InvalidBodyError, InvalidQueryError, UnsupportedMediaTypeError } from "../../errors.ts";
import { CopyBody, DeletePathQuery, ListPathsQuery, MoveBody } from "../../schemas/index.ts";
import { copyPath } from "../../vault/copy.ts";
import { deletePath, listPaths, movePath } from "../../vault/paths.ts";
import { getParam } from "./params.ts";
import type { RouteDeps } from "./types.ts";
import { zodIssuesToInvalidInput } from "./zod.ts";

async function jsonBody<S extends ZodType>(
  c: Context,
  path: string,
  schema: S,
): Promise<z.infer<S>> {
  const ct = c.req.header("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    throw new UnsupportedMediaTypeError("this route requires application/json", path);
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new InvalidBodyError("body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw zodIssuesToInvalidInput(parsed.error);
  return parsed.data;
}

export function mountPathRoutes(app: Hono, deps: RouteDeps): void {
  app.get("/v1/vaults/:slug/paths", async (c) => {
    const parsed = ListPathsQuery.safeParse(c.req.query());
    if (!parsed.success) {
      throw new InvalidQueryError("invalid list-paths query", { issues: parsed.error.issues });
    }
    return c.json(await listPaths(deps, getParam(c, "slug"), parsed.data));
  });

  app.delete("/v1/vaults/:slug/paths/:path{.+}", async (c) => {
    const parsed = DeletePathQuery.safeParse(c.req.query());
    if (!parsed.success) {
      throw new InvalidQueryError("invalid delete-path query", { issues: parsed.error.issues });
    }
    await deletePath(deps, getParam(c, "slug"), getParam(c, "path"), parsed.data);
    return new Response(null, { status: 204 });
  });

  app.post("/v1/vaults/:slug/paths/:path{.+:move}", async (c) => {
    const path = getParam(c, "path").replace(/:move$/, "");
    const body = await jsonBody(c, path, MoveBody);
    return c.json(await movePath(deps, getParam(c, "slug"), path, body));
  });

  app.post("/v1/vaults/:slug/paths/:path{.+:copy}", async (c) => {
    const path = getParam(c, "path").replace(/:copy$/, "");
    const body = await jsonBody(c, path, CopyBody);
    return c.json(await copyPath(deps, getParam(c, "slug"), path, body));
  });
}
