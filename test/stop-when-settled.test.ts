import { expect, test } from "bun:test";
import type { IndexerState, IndexerStatus } from "../src/indexer/index.ts";
import { stopWhenSettled } from "./helpers/indexer.ts";

function fakeIndexer(state: () => IndexerState) {
  let stops = 0;
  return {
    stops: (): number => stops,
    status: (slug: string): IndexerStatus => ({
      slug,
      state: state(),
      documents: 0,
      chunks: 0,
      lastIndexedAt: null,
      pending: 0,
      errors: 0,
      unindexed: 0,
      watcherError: null,
    }),
    stop: async (): Promise<void> => {
      stops++;
    },
  };
}

test("an indexer that never settles fails at the deadline and is still stopped", async () => {
  const indexer = fakeIndexer(() => "starting");
  await expect(stopWhenSettled(indexer, ["v"], 50)).rejects.toThrow("waitFor timeout");
  expect(indexer.stops()).toBe(1);
});

test("an indexer that settles is stopped once", async () => {
  let state: IndexerState = "scanning";
  const indexer = fakeIndexer(() => state);
  const stopping = stopWhenSettled(indexer, ["v"], 5_000);
  expect(indexer.stops()).toBe(0);
  state = "ready";
  await stopping;
  expect(indexer.stops()).toBe(1);
});
