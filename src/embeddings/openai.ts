import { type Embedder, EmbedderError } from "./index.ts";

export const OPENAI_BATCH_LIMIT = 96;

export const OPENAI_BACKOFF = {
  initialMs: 1_000,
  factor: 2,
  capMs: 30_000,
  maxAttempts: 5,
} as const;

export interface OpenAIDeps {
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface OpenAIEmbedderInput {
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl?: string;
}

interface EmbeddingResponse {
  readonly data: ReadonlyArray<{ readonly embedding: readonly number[] }>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

export function buildOpenAIEmbedder(input: OpenAIEmbedderInput, deps: OpenAIDeps = {}): Embedder {
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const baseUrl = (input.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
  const url = `${baseUrl}/v1/embeddings`;

  let dim = 0;

  async function embedBatch(batch: readonly string[]): Promise<Float32Array[]> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < OPENAI_BACKOFF.maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${input.apiKey}`,
          },
          body: JSON.stringify({ input: batch, model: input.model }),
        });
      } catch (e) {
        lastErr = e;
        if (attempt < OPENAI_BACKOFF.maxAttempts - 1) {
          await sleep(backoffDelay(attempt));
          continue;
        }
        break;
      }
      if (res.ok) {
        const json = (await res.json()) as EmbeddingResponse;
        const out = json.data.map((d) => Float32Array.from(d.embedding));
        if (out.length !== batch.length) {
          throw new EmbedderError(
            `OpenAI embeddings response had ${out.length} vectors for ${batch.length} inputs`,
          );
        }
        if (dim === 0) {
          dim = out[0]?.length ?? 0;
        }
        return out;
      }
      const bodyText = await res.text().catch(() => "<unreadable>");
      lastErr = new EmbedderError(`OpenAI embeddings ${res.status}: ${bodyText}`);
      if (!isRetryableStatus(res.status)) break;
      if (attempt < OPENAI_BACKOFF.maxAttempts - 1) {
        await sleep(backoffDelay(attempt));
      }
    }
    if (lastErr instanceof EmbedderError) throw lastErr;
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new EmbedderError(`OpenAI embeddings failed after retries: ${msg}`);
  }

  const embedder: Embedder = {
    get dim(): number {
      return dim;
    },
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      const out: Float32Array[] = [];
      for (const batch of batchInputs(texts)) {
        const vecs = await embedBatch(batch);
        out.push(...vecs);
      }
      return out;
    },
  };
  return embedder;
}
