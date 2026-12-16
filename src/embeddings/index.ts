import type { Config } from "../config/index.ts";
import { EmbedderError } from "../errors.ts";
import { buildOpenAIEmbedder, type OpenAIDeps } from "./openai.ts";
import { buildTransformersEmbedder, type TransformersDeps } from "./transformers.ts";

export interface Embedder {
  readonly dim: number;
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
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
