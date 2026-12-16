import type { LogLevel } from "./config/index.ts";

export type LogFields = Record<string, unknown>;

export interface Logger {
  trace(msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

interface LoggerOptions {
  readonly level: LogLevel;
  readonly write?: (line: string) => void;
  readonly now?: () => Date;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
};

const LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error"];

function defaultWrite(line: string): void {
  process.stdout.write(`${line}\n`);
}

function safeReplacer(): (this: unknown, key: string, value: unknown) => unknown {
  const ancestors: unknown[] = [];
  return function (this: unknown, _key: string, value: unknown): unknown {
    if (typeof value === "bigint") return value.toString();
    if (value instanceof Error) return value.message;
    if (typeof value !== "object" || value === null) return value;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.includes(value)) return "[Circular]";
    ancestors.push(value);
    return value;
  };
}

function serialise(record: Record<string, unknown>): string {
  try {
    return JSON.stringify(record, safeReplacer());
  } catch (e) {
    return JSON.stringify({
      ts: record.ts,
      level: record.level,
      msg: record.msg,
      logError: `fields could not be serialised: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}

export function createLogger(opts: LoggerOptions): Logger {
  const minRank = LEVEL_RANK[opts.level];
  const write = opts.write ?? defaultWrite;
  const now = opts.now ?? (() => new Date());

  function emit(level: LogLevel, msg: string, fields?: LogFields): void {
    if (LEVEL_RANK[level] < minRank) return;
    const base: Record<string, unknown> = {
      ts: now().toISOString(),
      level,
      msg,
    };
    if (fields !== undefined) {
      for (const [k, v] of Object.entries(fields)) {
        if (k === "ts" || k === "level" || k === "msg") continue;
        base[k] = v;
      }
    }
    write(serialise(base));
  }

  const logger: Logger = {
    trace: (msg, fields) => emit("trace", msg, fields),
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
  };
  return logger;
}

export const __testing = { LEVEL_RANK, LEVELS };
