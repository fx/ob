import { z } from "zod";
import { EmbedderError } from "../errors.ts";
import type { Embedder } from "./embedder.ts";

export const OPENAI_BATCH_LIMIT = 96;

export const OPENAI_REQUEST_TIMEOUT_MS = 60_000;

export const OPENAI_BACKOFF = {
  initialMs: 1_000,
  factor: 2,
  capMs: 30_000,
  maxAttempts: 5,
} as const;

export interface OpenAIDeps {
  readonly fetch?: (
    url: string,
    init: RequestInit,
  ) => Promise<Pick<Response, "ok" | "status" | "text">>;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly timeoutMs?: number;
}

export interface OpenAIEmbedderInput {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl?: string;
}

const EmbeddingReply = z.object({
  data: z.array(z.object({ embedding: z.array(z.number()) })),
});

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function pause(
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    sleep(ms, signal).then(done, done);
  });
}

export function backoffDelay(attemptIndex: number): number {
  const raw = OPENAI_BACKOFF.initialMs * OPENAI_BACKOFF.factor ** attemptIndex;
  return Math.min(raw, OPENAI_BACKOFF.capMs);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

export function batchInputs(texts: readonly string[], limit = OPENAI_BATCH_LIMIT): string[][] {
  const batches: string[][] = [];
  for (let i = 0; i < texts.length; i += limit) {
    batches.push(texts.slice(i, i + limit));
  }
  return batches;
}

export function parseEmbeddingReply(body: string, inputs: number, dim: number): Float32Array[] {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new EmbedderError("OpenAI embeddings reply is not JSON");
  }
  const parsed = EmbeddingReply.safeParse(json);
  if (!parsed.success) {
    throw new EmbedderError("OpenAI embeddings reply does not have the expected shape");
  }
  const out = parsed.data.data.map((d) => Float32Array.from(d.embedding));
  if (out.length !== inputs) {
    throw new EmbedderError(
      `OpenAI embeddings response had ${out.length} vectors for ${inputs} inputs`,
    );
  }
  const expected = dim > 0 ? dim : (out[0]?.length ?? 0);
  if (expected === 0 || out.some((v) => v.length !== expected)) {
    throw new EmbedderError(
      `OpenAI embeddings response had vectors of lengths ${Array.from(new Set(out.map((v) => v.length))).join(", ")}, expected ${expected === 0 ? "a positive length" : expected}`,
    );
  }
  if (out.some((v) => v.some((x) => !Number.isFinite(x)))) {
    throw new EmbedderError(
      "OpenAI embeddings response had a vector component that is not a finite 32-bit float",
    );
  }
  return out;
}

function stoppedError(): EmbedderError {
  return new EmbedderError("OpenAI embeddings request stopped");
}

export function buildOpenAIEmbedder(input: OpenAIEmbedderInput, deps: OpenAIDeps = {}): Embedder {
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const timeoutMs = deps.timeoutMs ?? OPENAI_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`OpenAI request time limit must be a positive number, got ${timeoutMs}`);
  }
  const baseUrl = (input.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
  const url = `${baseUrl}/v1/embeddings`;

  let dim = 0;

  async function embedBatch(
    batch: readonly string[],
    stop: AbortSignal | undefined,
  ): Promise<Float32Array[]> {
    const stopped = (): boolean => stop?.aborted === true;
    let lastErr: unknown;
    for (let attempt = 0; attempt < OPENAI_BACKOFF.maxAttempts; attempt++) {
      if (attempt > 0) await pause(sleep, backoffDelay(attempt - 1), stop);
      if (stopped()) throw stoppedError();
      const attemptAbort = new AbortController();
      let timedOut = false;
      const onStop = (): void => attemptAbort.abort();
      stop?.addEventListener("abort", onStop, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        attemptAbort.abort();
      }, timeoutMs);
      let ok: boolean;
      let status: number;
      let body: string;
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${input.apiKey}`,
          },
          body: JSON.stringify({ input: batch, model: input.model }),
          signal: attemptAbort.signal,
        });
        ok = res.ok;
        status = res.status;
        body = ok
          ? await res.text()
          : await res.text().catch((e: unknown) => {
              if (timedOut || stopped()) throw e;
              return "<unreadable>";
            });
      } catch (e) {
        if (stopped()) throw stoppedError();
        lastErr = timedOut ? new Error(`no reply within ${timeoutMs} ms`) : e;
        continue;
      } finally {
        clearTimeout(timer);
        stop?.removeEventListener("abort", onStop);
      }
      if (ok) {
        const out = parseEmbeddingReply(body, batch.length, dim);
        if (dim === 0) dim = out[0]?.length ?? 0;
        return out;
      }
      lastErr = new EmbedderError(`OpenAI embeddings ${status}: ${body}`);
      if (!isRetryableStatus(status)) break;
    }
    if (lastErr instanceof EmbedderError) throw lastErr;
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new EmbedderError(`OpenAI embeddings failed after retries: ${msg}`);
  }

  const embedder: Embedder = {
    get dim(): number {
      return dim;
    },
    async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      const out: Float32Array[] = [];
      for (const batch of batchInputs(texts)) {
        const vecs = await embedBatch(batch, signal);
        out.push(...vecs);
      }
      return out;
    },
  };
  return embedder;
}
