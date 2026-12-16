import type { Indexer } from "../../src/indexer/index.ts";
import { waitFor } from "./wait.ts";

export async function stopWhenSettled(
  indexer: Pick<Indexer, "status" | "stop">,
  slugs: readonly string[],
  timeoutMs = 5_000,
): Promise<void> {
  const settled = (): boolean =>
    slugs.every((s) => {
      const state = indexer.status(s)?.state;
      return state === undefined || state === "ready" || state === "failed";
    });
  try {
    await waitFor(settled, timeoutMs);
  } finally {
    await indexer.stop();
  }
}
