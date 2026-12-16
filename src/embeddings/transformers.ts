import { EmbedderError } from "../errors.ts";
import type { Embedder } from "./embedder.ts";

export interface TransformersDeps {
  readonly loadPipeline?: (model: string, cacheDir: string) => Promise<TransformersPipeline>;
  readonly setCacheEnv?: (cacheDir: string) => void;
}

export type TransformersPipeline = (
  texts: string[],
  opts: { pooling: "mean"; normalize: true },
) => Promise<{ data: Float32Array; dims: readonly number[] }>;

export interface TransformersEmbedderInput {
  readonly model: string;
  readonly dataDir: string;
}

function setCacheEnv(cacheDir: string): void {
  if (process.env.TRANSFORMERS_CACHE === undefined) process.env.TRANSFORMERS_CACHE = cacheDir;
  if (process.env.HF_HOME === undefined) process.env.HF_HOME = cacheDir;
}

export interface TransformersModule {
  readonly env: { cacheDir?: string | null };
  readonly pipeline: (
    task: "feature-extraction",
    model: string,
    opts: { cache_dir: string; device: "cpu" },
  ) => Promise<TransformersPipeline>;
}

export function realLoadPipeline(
  importImpl: () => Promise<TransformersModule>,
): (model: string, cacheDir: string) => Promise<TransformersPipeline> {
  return async (model: string, cacheDir: string): Promise<TransformersPipeline> => {
    const mod = await importImpl();
    mod.env.cacheDir = cacheDir;
    const pipe = await mod.pipeline("feature-extraction", model, {
      cache_dir: cacheDir,
      device: "cpu",
    });
    return (texts, opts) => pipe(texts, opts);
  };
}

export function importTransformers(): Promise<TransformersModule> {
  return import("@huggingface/transformers") as unknown as Promise<TransformersModule>;
}

const defaultRealLoadPipeline = realLoadPipeline(importTransformers);

export function buildTransformersEmbedder(
  input: TransformersEmbedderInput,
  deps: TransformersDeps = {},
): Embedder {
  const cacheDir = `${input.dataDir.replace(/\/+$/, "")}/models`;
  (deps.setCacheEnv ?? setCacheEnv)(cacheDir);

  const loadPipeline = deps.loadPipeline ?? defaultRealLoadPipeline;

  let pipelinePromise: Promise<TransformersPipeline> | null = null;
  let dim = 0;

  function getPipeline(): Promise<TransformersPipeline> {
    if (pipelinePromise === null) {
      pipelinePromise = loadPipeline(input.model, cacheDir).catch((e) => {
        pipelinePromise = null;
        const msg = e instanceof Error ? e.message : String(e);
        throw new EmbedderError(`failed to load transformers pipeline ${input.model}: ${msg}`);
      });
    }
    return pipelinePromise;
  }

  return {
    get dim(): number {
      return dim;
    },
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      const pipe = await getPipeline();
      const out = await pipe(texts, { pooling: "mean", normalize: true });
      if (out.dims.length < 2) {
        throw new EmbedderError(
          `transformers output had unexpected shape ${JSON.stringify(out.dims)}`,
        );
      }
      const last = out.dims[out.dims.length - 1];
      if (typeof last !== "number") {
        throw new EmbedderError("transformers output dims missing trailing axis");
      }
      const vectorDim = last;
      const expected = texts.length * vectorDim;
      if (out.data.length !== expected) {
        throw new EmbedderError(
          `transformers tensor size mismatch: expected ${expected} (texts=${texts.length}*dim=${vectorDim}), got ${out.data.length}`,
        );
      }
      if (dim === 0) dim = vectorDim;
      const result: Float32Array[] = [];
      for (let i = 0; i < texts.length; i++) {
        const slice = out.data.slice(i * vectorDim, (i + 1) * vectorDim);
        result.push(slice);
      }
      return result;
    },
  };
}
