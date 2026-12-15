import type { Context } from "hono";

export function getParam(c: Context, name: string): string {
  const v = c.req.param(name);
  return typeof v === "string" ? v : "";
}
