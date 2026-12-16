import { EmbedderError } from "../errors.ts";
import type { Embedder } from "./embedder.ts";

function hash32(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}

function xorshift32(seed: number): () => number {
  let state = seed === 0 ? 1 : seed;
  return (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xff_ff_ff_ff;
  };
}

function l2normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm === 0) return v;
  for (let i = 0; i < v.length; i++) {
    const x = v[i] as number;
    v[i] = x / norm;
  }
  return v;
}

export function buildHashEmbedder(dim: number): Embedder {
  if (dim <= 0) {
    throw new EmbedderError(`fake embedder dim must be > 0, got ${dim}`);
  }
  return {
    dim,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t) => {
        const rand = xorshift32(hash32(t));
        const v = new Float32Array(dim);
        for (let i = 0; i < dim; i++) v[i] = rand() * 2 - 1;
        return l2normalize(v);
      });
    },
  };
}

export function buildMapEmbedder(map: Map<string, number[]>, dim: number): Embedder {
  if (dim <= 0) {
    throw new EmbedderError(`fake embedder dim must be > 0, got ${dim}`);
  }
  for (const [k, v] of map.entries()) {
    if (v.length !== dim) {
      throw new EmbedderError(
        `map embedder: vector for "${k}" has length ${v.length}, expected ${dim}`,
      );
    }
  }
  return {
    dim,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t) => {
        const v = map.get(t);
        if (v !== undefined) return Float32Array.from(v);
        return new Float32Array(dim);
      });
    },
  };
}
