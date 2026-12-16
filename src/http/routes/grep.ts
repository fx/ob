import type { Hono } from "hono";
import { InvalidBodyError } from "../../errors.ts";
import { GrepBody } from "../../schemas/index.ts";
import { grep } from "../../vault/grep.ts";
import { monotonicNow } from "../../vault/service.ts";
import { getArrivedAt } from "../middleware/arrival.ts";
import { getParam } from "./params.ts";
import type { RouteDeps } from "./types.ts";
import { zodIssuesToInvalidInput } from "./zod.ts";

export function mountGrepRoutes(app: Hono, deps: RouteDeps): void {
  app.post("/v1/vaults/:slug/grep", async (c) => {
    const arrivedAt = getArrivedAt(c) ?? (deps.clock ?? monotonicNow)();
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new InvalidBodyError("body is not valid JSON");
    }
    const parsed = GrepBody.safeParse(raw);
    if (!parsed.success) throw zodIssuesToInvalidInput(parsed.error);
    const result = await grep(deps, getParam(c, "slug"), {
      ...parsed.data,
      signal: c.req.raw.signal,
      arrivedAt,
    });
    return c.json(result);
  });
}
