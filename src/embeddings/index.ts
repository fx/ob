import type { Config } from "../config/index.ts";
import { type OpenAIDeps, buildOpenAIEmbedder } from "./openai.ts";
import { type TransformersDeps, buildTransformersEmbedder } from "./transformers.ts";

export interface Embedder {
  readonly dim: number;
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

export class EmbedderError extends Error {
  readonly code = "embedder_failed" as const;
  constructor(message: string) {
    super(message);
    this.name = "EmbedderError";
  }
}

export interface BuildEmbedderDeps {
  readonly transformers?: TransformersDeps;
  readonly openai?: OpenAIDeps;
}

export function buildEmbedder(cfg: Config, deps: BuildEmbedderDeps = {}): Embedder {
  if (cfg.embeddingProvider === "openai") {
    if (cfg.openaiApiKey === undefined) {
      throw new EmbedderError("OPENAI_API_KEY required when EMBEDDING_PROVIDER=openai");
    }
    const openaiInput: {
      apiKey: string;
      model: string;
      baseUrl?: string;
    } = { apiKey: cfg.openaiApiKey, model: cfg.embeddingModel };
    if (cfg.openaiBaseUrl !== undefined) openaiInput.baseUrl = cfg.openaiBaseUrl;
    return buildOpenAIEmbedder(openaiInput, deps.openai);
  }
  return buildTransformersEmbedder(
    { model: cfg.embeddingModel, dataDir: cfg.dataDir },
    deps.transformers,
  );
}

export type { OpenAIDeps } from "./openai.ts";
export type { TransformersDeps } from "./transformers.ts";
