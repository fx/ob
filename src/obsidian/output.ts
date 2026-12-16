import type { Logger } from "../log.ts";
import type { SpawnHandle } from "./spawn.ts";

export const OUTPUT_DRAIN_MS = 1_000;

export interface OutputContext {
  readonly vault: string;
  readonly logger: Logger;
  readonly command?: string;
  readonly secrets?: readonly string[];
}

export interface ForwardedOutput {
  readonly done: Promise<void>;
  settle(drainMs: number): Promise<void>;
}

type StreamName = "stdout" | "stderr";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function redact(line: string, secrets: readonly string[]): string {
  const parts = new Set<string>();
  for (const secret of secrets) {
    parts.add(secret);
    for (const part of secret.split(/[\r\n]+/)) parts.add(part);
  }
  parts.delete("");
  if (parts.size === 0) return line;
  const pattern = Array.from(parts)
    .sort((a, b) => b.length - a.length)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return line.replace(new RegExp(pattern, "g"), "[redacted]");
}

function forwardStream(
  stream: ReadableStream<Uint8Array>,
  name: StreamName,
  ctx: OutputContext,
): { readonly done: Promise<void>; cancel(): void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const secrets = ctx.secrets ?? [];
  const extra = ctx.command !== undefined ? { command: ctx.command } : {};
  let buf = "";
  const emit = (raw: string): void => {
    if (raw === "") return;
    const fields = {
      vault: ctx.vault,
      source: "ob",
      stream: name,
      ...extra,
      line: redact(raw, secrets),
    };
    if (name === "stderr") {
      ctx.logger.warn("ob output", fields);
    } else {
      ctx.logger.info("ob output", fields);
    }
  };
  const done = (async (): Promise<void> => {
    try {
      while (true) {
        const { value, done: ended } = await reader.read();
        if (ended) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        for (const p of parts) emit(p);
      }
    } catch (e) {
      ctx.logger.warn("ob output read failed", {
        vault: ctx.vault,
        stream: name,
        ...extra,
        error: errText(e),
      });
    }
    buf += decoder.decode();
    emit(buf);
    reader.releaseLock();
  })();
  return {
    done,
    cancel(): void {
      void Promise.resolve()
        .then(() => reader.cancel())
        .catch(() => undefined);
    },
  };
}

export function forwardOutput(handle: SpawnHandle, ctx: OutputContext): ForwardedOutput {
  const out = forwardStream(handle.stdout, "stdout", ctx);
  const err = forwardStream(handle.stderr, "stderr", ctx);
  const done = Promise.all([out.done, err.done]).then(() => undefined);
  return {
    done,
    async settle(drainMs: number): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), drainMs);
      });
      const timedOut = await Promise.race([done.then(() => false), late]);
      clearTimeout(timer);
      if (!timedOut) return;
      ctx.logger.warn("ob output still open after exit; stopped reading", {
        vault: ctx.vault,
        ...(ctx.command !== undefined ? { command: ctx.command } : {}),
        drainMs,
      });
      out.cancel();
      err.cancel();
      await done;
    },
  };
}
