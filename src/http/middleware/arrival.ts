import type { Context, MiddlewareHandler } from "hono";

export function arrivalMiddleware(now: () => number): MiddlewareHandler {
  return async (c, next): Promise<void> => {
    c.set("arrivedAt", now());
    await next();
  };
}

export function getArrivedAt(c: Context): number | undefined {
  const at = c.get("arrivedAt");
  return typeof at === "number" ? at : undefined;
}
