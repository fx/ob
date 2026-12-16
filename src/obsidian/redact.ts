import type { LogFields, Logger } from "../log.ts";

export const REDACTED = "[redacted]";

export function secretsOf(vault: { readonly e2eePassword?: string }): readonly string[] {
  return vault.e2eePassword !== undefined ? [vault.e2eePassword] : [];
}

function patternOf(secrets: readonly string[]): RegExp | null {
  const parts = new Set<string>();
  for (const secret of secrets) {
    parts.add(secret);
    for (const part of secret.split(/[\r\n]+/)) parts.add(part);
  }
  parts.delete("");
  if (parts.size === 0) return null;
  const source = Array.from(parts)
    .sort((a, b) => b.length - a.length)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(source, "g");
}

function scrub(text: string, pattern: RegExp): string {
  return text.replace(pattern, () => REDACTED);
}

export function redact(text: string, secrets: readonly string[]): string {
  const pattern = patternOf(secrets);
  return pattern === null ? text : scrub(text, pattern);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactFields(fields: LogFields, pattern: RegExp): LogFields {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, redactValue(value, pattern)]),
  );
}

function redactValue(value: unknown, pattern: RegExp): unknown {
  if (typeof value === "string") return scrub(value, pattern);
  if (value instanceof Error) return scrub(value.message, pattern);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, pattern));
  if (isPlainObject(value)) return redactFields(value, pattern);
  return value;
}

export function redactingLogger(logger: Logger, secrets: readonly string[]): Logger {
  const pattern = patternOf(secrets);
  if (pattern === null) return logger;
  const wrap =
    (level: keyof Logger) =>
    (msg: string, fields?: LogFields): void => {
      const text = scrub(msg, pattern);
      if (fields === undefined) {
        logger[level](text);
        return;
      }
      logger[level](text, redactFields(fields, pattern));
    };
  return {
    trace: wrap("trace"),
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    error: wrap("error"),
  };
}
