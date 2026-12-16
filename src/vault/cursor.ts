import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { InvalidQueryError } from "../errors.ts";

const CURSOR_KEY = new Uint8Array(randomBytes(32));

export type CursorContext = (value: string) => readonly string[];

function seal(context: readonly string[], value: string): string {
  const tag = createHmac("sha256", CURSOR_KEY)
    .update(JSON.stringify([...context, value]))
    .digest("base64url");
  return `${Buffer.from(value, "utf8").toString("base64url")}.${tag}`;
}

export function sealCursor(context: CursorContext, value: string): string {
  return seal(context(value), value);
}

export function openCursor(context: CursorContext, cursor: string): string {
  const dot = cursor.indexOf(".");
  const value = Buffer.from(cursor.slice(0, Math.max(dot, 0)), "base64url").toString("utf8");
  const expected = new TextEncoder().encode(seal(context(value), value));
  const given = new TextEncoder().encode(cursor);
  if (given.byteLength !== expected.byteLength || !timingSafeEqual(given, expected)) {
    throw new InvalidQueryError("cursor was not produced by this listing");
  }
  return value;
}
