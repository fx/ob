import type { Context, MiddlewareHandler } from "hono";

export interface RequestIdOptions {
  readonly generate?: () => string;
  readonly header?: string;
}

const DEFAULT_HEADER = "x-request-id";

export function requestIdMiddleware(opts: RequestIdOptions = {}): MiddlewareHandler {
  const header = opts.header ?? DEFAULT_HEADER;
  const generate = opts.generate ?? ((): string => crypto.randomUUID());
  return async (c, next): Promise<void> => {
    const incoming = c.req.header(header);
    const id = incoming !== undefined && incoming !== "" ? incoming : generate();
    c.set("requestId", id);
    c.header(header, id);
    await next();
  };
}

export function getRequestId(c: Context): string {
  const id = c.get("requestId");
  return typeof id === "string" ? id : "";
}
