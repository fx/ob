import type { MiddlewareHandler } from "hono";
import type { Logger } from "../../log.ts";
import { getRequestId } from "./requestId.ts";

export interface LogMiddlewareOptions {
  readonly logger: Logger;
  readonly now?: () => number;
}

export function logMiddleware(opts: LogMiddlewareOptions): MiddlewareHandler {
  const now = opts.now ?? ((): number => Date.now());
  return async (c, next): Promise<void> => {
    const start = now();
    await next();
    const durationMs = now() - start;
    opts.logger.info("http request", {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs,
      requestId: getRequestId(c),
    });
  };
}
