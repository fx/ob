import type { Indexer } from "../../src/indexer/index.ts";
import { waitFor } from "./wait.ts";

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
  await waitFor(() => settled() || Date.now() > deadline, timeoutMs + 1_000);
  await indexer.stop();
}
