import type { SearchHit } from "./store.ts";

export interface MmrOptions {
  readonly lambda: number;
  readonly maxPerPath: number;
  readonly topK: number;
}

export const DEFAULT_LAMBDA = 0.5;
export const DEFAULT_MAX_PER_PATH = 3;
export const DEFAULT_THRESHOLD = 0;

export function applyMmr(candidates: readonly SearchHit[], opts: MmrOptions): SearchHit[] {
  const pool = candidates.slice(0, opts.topK);
  const remaining = new Set<number>(pool.map((_, i) => i));
  const selected: SearchHit[] = [];
  const perPath = new Map<string, number>();
  const lambda = opts.lambda;

  while (remaining.size > 0) {
    let bestIdx = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const i of remaining) {
      const c = pool[i];
      if (c === undefined) continue;
      if ((perPath.get(c.path) ?? 0) >= opts.maxPerPath) continue;
      const sharedPath = (perPath.get(c.path) ?? 0) > 0 ? 1 : 0;
      const score = lambda * c.score - (1 - lambda) * sharedPath;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    const picked = pool[bestIdx];
    if (picked === undefined) break;
    selected.push(picked);
    perPath.set(picked.path, (perPath.get(picked.path) ?? 0) + 1);
    remaining.delete(bestIdx);
  }

  return selected;
}

export function applyThreshold(hits: readonly SearchHit[], threshold: number): SearchHit[] {
  if (threshold <= 0) return hits.slice();
  return hits.filter((h) => h.score >= threshold);
}
