import type { Indexer } from "../../src/indexer/index.ts";

export async function stopWhenSettled(
  indexer: Indexer,
  slugs: readonly string[],
  timeoutMs = 5_000,
): Promise<void> {
  const settled = (): boolean =>
    slugs.every((s) => {
      const state = indexer.status(s)?.state;
      return state === undefined || state === "ready" || state === "failed";
    });
  const deadline = Date.now() + timeoutMs;
  while (!settled() && Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, 10));
  }
  await indexer.stop();
}
