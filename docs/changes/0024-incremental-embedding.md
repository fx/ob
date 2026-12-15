# 0024: Incremental embedding

## Summary

Stop re-embedding notes that did not change. A reindex whose file has the stored `sha256` ends before chunking, so the watcher event that follows an API write no longer embeds the note a second time. A changed note reuses the vectors already stored for its unchanged chunks and embeds only the rest. A new sidecar records the embedding model and rebuilds the store when it changes, and an embedder that returns the wrong number of vectors fails the batch instead of storing zero vectors. Implements [Vault Indexer › Reindex](../specs/vault-indexer/index.md#reindex), the vector-count rule in [Embedder](../specs/vault-indexer/index.md#embedder), and the embedding-model record in [LanceDB store](../specs/vault-indexer/index.md#lancedb-store).

**Spec:** [Vault Indexer](../specs/vault-indexer/), [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** 0007, 0020

## Motivation

Writing a note through the API is slow on long notes. The write awaits its reindex, which embeds every chunk of the note. The watcher then reports the same write and the pipeline embeds every chunk again: the spec said the pipeline skipped an unchanged `sha256`, but only the startup scan did. Measured before this change on one large note: 81 chunks embedded by the write and 81 again from the watcher event. An append to such a note also re-embeds every chunk, although only the last one changed.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)). CI enforces these as merge gates:

- Tests are written with `bun test`; no `.skip` / `.only`.
- `bun test --coverage` MUST report 100% line coverage, and 100% function coverage in place of branch coverage, for every file under `src/`, not only in total. New code without tests is a defect.
- Store behaviour is tested against a real LanceDB store in a temporary directory. A pipeline test that needs one store call to fail may use a stub store, as the existing fingerprint-failure test does.
- Calls to OpenAI stay mocked; no test reaches the network.
- A test that mocks a module lives in its own file and restores the real exports when it finishes.
- `bun run lint` (Biome, the comment check, hadolint) and `bunx tsc --noEmit` MUST pass. No code comments and no inline suppressions.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Behavior owned by the spec

[Vault Indexer › Reindex](../specs/vault-indexer/index.md#reindex) owns the unchanged-`sha256` stop, vector reuse, which stored vectors are never reused, and a failed read of stored vectors. [Embedder](../specs/vault-indexer/index.md#embedder) owns the one-vector-per-text rule. [LanceDB store](../specs/vault-indexer/index.md#lancedb-store) owns the embedding-model record, its five cases, the drop of every table, the startup order, and when the dimension error still applies. Their scenarios are this change's acceptance criteria. The spec's Design records the limits this change accepts.

### What this change owns

- **One PR.** Everything below lands together.
- **No interface or format change.** No REST, MCP or `Indexer` signature changes, no table schema change, no chunker change. `PIPELINE_VERSION` stays 2, so a binary from before this change can still open the store; it ignores the new sidecar. A rolled-back binary should keep the same model ([known limits](../specs/vault-indexer/index.md#pipeline)).
- **Writes still wait.** A write still awaits its reindex before it responds, and the post-embedding freshness re-check stays as it is.
- **Tests that pin the old behaviour change.** `test/indexer/pipeline.test.ts` "vector that the embedder didn't return is filled with a zero vector" pins the zero fill and is replaced by the wrong-count tests below. "upsert with empty content (no chunks) uses zero-vector fallback" stores no vector at all and is renamed to say what it checks. `test/indexer/index.test.ts` "scenario: dimension mismatch on open names both dims" keeps the same provider and model id, so it still expects the dimension error, now as the spec's "Same model id, different dimension" scenario.
- **Docs outside `docs/`.** The README's `EMBEDDING_MODEL` row says that changing the model or the provider re-embeds every vault on the next start.

## Design

- In `src/indexer/pipeline.ts`, after the read and the hash and before chunking, the pipeline reads `store.fingerprint(path)`. An equal `sha256` returns `{ indexed: true }` and keeps the path in `counters.documents`; nothing else changes. A failed fingerprint read goes on as for changed content.
- A new store method returns, for one path, its rows' `embed_text` and `vector`. The pipeline calls it when the stored `sha256` differs or could not be read, and skips it when the path has no rows, under the per-path lock, and builds a map from `embed_text` to vector, leaving out vectors that are all zeros or not of the embedder's dimension. Chunks found in the map take their vector; the rest go to the batcher. A rejected read gives an empty map.
- `EmbedBatcher` compares the number of vectors with the number of texts and rejects the whole batch with `EmbedderError` when they differ. The `vectors[i] ?? new Float32Array(dim)` fill goes.
- The model record lives beside `.pipeline_version` in `<DATA_DIR>/lancedb/.embedding_model`. It is written to a temporary file in the same directory and renamed over the old one. Reconciliation of the version and the model becomes one step that `startIndexer` runs after the embedder probe, given the provider, the resolved model id from the config, and the probed dimension. On every start it then checks the vector dimension of every configured table still present after any drop, as the spec's startup order states, and throws the dimension error before writing a sidecar or opening a vault.

### Decisions

- **Decision:** Skip by `sha256` in the pipeline rather than mark API writes so the watcher ignores them.
  - **Why:** One comparison covers every route into the pipeline. Marking writes would need bookkeeping between the API and the watcher and could hide an outside write that lands in between.
- **Decision:** Reuse vectors from the same path's stored rows, keyed by exact `embed_text`, read only when the `sha256` differs or could not be compared.
  - **Why:** `embed_text` is exactly what the embedder receives, and a model switch now rebuilds the store, so stored vectors come from the model in use, within the limits below. One read per changed note, under the lock the reindex already holds, needs no new table and no cache to invalidate.
  - **Alternatives considered:** A separate embedding cache keyed by text hash, shared across paths — rejected as out of scope; it would not help moves anyway, because `embed_text` starts with the path.
- **Decision:** Never reuse an all-zero or wrong-length stored vector.
  - **Why:** The batcher used to store a zero vector for a missing one, and reuse would keep such a vector for as long as the chunk is unchanged. Both shipped providers already reject a wrong count, so such rows are unlikely, but the check is cheap. A table's vectors all have the table's dimension, so the length check guards only against a read that returns something unexpected.
- **Decision:** A wrong vector count fails the whole batch.
  - **Why:** The batcher slices the reply by position across every reindex in the batch, so a short or long reply misplaces vectors for every reindex after the gap, not only one.
- **Decision:** The model identity is the provider and the resolved model id. The base URL and the API key are never recorded.
  - **Why:** The same model can move to another host, and the key is a secret that must not be written to the data directory.
- **Decision:** A model switch drops every table in the store, including those of vaults no longer configured.
  - **Why:** An unconfigured vault's table would keep old-model vectors under the new record, and reuse would serve them once the vault is configured again. The pipeline-version rebuild keeps dropping only configured vaults' tables; changing it is not this change's job.
- **Decision:** A missing record adopts the current model. The dimension check that every start runs comes first, so on a mismatch startup fails and the record stays missing.
  - **Why:** Every store from before this change has no record, and re-embedding every vault on upgrade would be costly with a paid provider. Without the check, the record would be written before the stores open and fail, naming a model that did not build the store; switching back to the old model would then read as a switch and rebuild everything.
- **Decision:** A malformed record rebuilds; a record that exists but cannot be read fails startup before anything is dropped or written.
  - **Why:** Malformed content gives no evidence of which model built the store. A failed read is usually a passing disk or permission fault, and it must not destroy an index that may cost money to rebuild.
- **Decision:** A failed read of stored vectors is not an indexer error, but it is logged at warn level with the vault, the path and the error.
  - **Why:** The reindex still succeeds by embedding every chunk, so counting it would report a failure that did not happen. A read that keeps failing would silently bring the slowness back, so it has to be visible in the log.
- **Decision:** Probe the embedder, refuse a newer pipeline version, read the record, drop what either mismatch requires, check every remaining configured table's dimension, write the sidecars last, then open the vaults.
  - **Why:** A failed probe must leave the data directory as the previous binary left it. A newer binary's record might not parse here, and treating it as malformed would drop its index. Vaults open and start scanning one at a time, so a dimension check left to each open would let an earlier vault create a table and write before a later one failed. Writing last makes a crash during the drop repeat the drop.

### Known limits

The spec's Design lists them: reuse is per exact `embed_text`, so an insertion near the top of a long section re-embeds the rest of that section (measured before this change on one note: 73 of 73 chunks); a server that swaps models behind an unchanged `EMBEDDING_MODEL` is not detected; a model changed in the same restart as this upgrade is detected only through a dimension change; and a binary from before this change, run with another model of the same dimension, leaves vectors that are reused under the old record.

### Non-Goals

- Asynchronous indexing, or any change to when a write responds.
- Chunker changes, including ones that would keep chunk boundaries stable after an insertion.
- A separate embedding cache, or reuse across paths.
- Refreshing a stored `mtime_ms` when a reindex skips on `sha256`.
- Dropping unconfigured vaults' tables on a pipeline-version rebuild.
- Detecting a model swap behind an unchanged `EMBEDDING_MODEL`.

## Tasks

- [x] `src/indexer/pipeline.ts`: stop on an equal stored `sha256` before chunking. Tests: an API write followed by the watcher's event for the same content embeds the note once, and the second reindex makes no embedding call and no store write (`test/indexer/index.test.ts`, through `reindex` and the watcher); `lastIndexedAt`, the chunk count and `documents` are unchanged by the skip; a failed fingerprint read goes on as for changed content: the note is chunked, stored vectors whose `embed_text` still matches are reused, only the other chunks are embedded, and the rows are written (`test/indexer/incremental.test.ts`, with a real store holding the note's rows).
- [x] `src/indexer/store.ts`: read one path's `embed_text` and `vector`. Tests in `test/indexer/store.test.ts`: round-trip for one path, other paths excluded, a path containing `'` read literally.
- [x] `src/indexer/pipeline.ts`: reuse stored vectors by exact `embed_text` and embed only the misses. Tests: an append to a large multi-section note embeds only the changed chunks and writes the rest with their stored vectors; a failed read of stored vectors embeds every chunk, resolves `{ indexed: true }`, leaves `errors` unchanged and logs a warning with the vault, the path and the error; a reused vector is stored back bit for bit; an all-zero stored vector is not reused; a wrong-length stored vector is not reused; a moved note is embedded in full.
- [x] `EmbedBatcher`: reject a batch whose vector count differs from its text count, and remove the zero fill. Tests: a reply one short and a reply one long each reject every reindex in the batch, count the errors, keep each path's existing rows, and store nothing; replace the zero-fill test and rename the empty-content test.
- [x] `src/indexer/store.ts` and `src/indexer/index.ts`: the embedding-model record (atomic write) and one reconciliation of version and model, run after the probe. Tests: a model change drops every table, including one for an unconfigured vault, and rebuilds the configured vault; a missing record with tables present is adopted with no table dropped and no re-embedding; a missing record with a configured table of another dimension fails startup with the dimension error, drops nothing and leaves the record missing; a malformed record rebuilds; a record that exists but cannot be read fails startup with no table dropped and neither sidecar written; a newer pipeline version with a different recorded model is refused with both sidecars and every table untouched; a failed probe leaves both sidecars untouched; an OpenAI config with a base URL and a key writes a record that contains neither; the existing dimension-mismatch test still fails startup with both dimensions; with both sidecars matching and the model id unchanged but the dimension new, a vault listed before a vault whose table has the old dimension gets no table, none of its notes is embedded, and both sidecars and the old table stay unchanged.
- [x] Measure the chunks embedded for one append to a note of about 110 KB, through the API write and the watcher event that follows, on `main` and on this branch. Record both counts, per route, in the PR body.
- [x] `README.md`: the `EMBEDDING_MODEL` row (Configuration table) says that changing it or `EMBEDDING_PROVIDER` re-embeds every vault on the next start.
- [x] Tracking: tick this list, set Status to complete, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Vault Indexer › Reindex](../specs/vault-indexer/index.md#reindex), [Embedder](../specs/vault-indexer/index.md#embedder), [LanceDB store](../specs/vault-indexer/index.md#lancedb-store), [Architecture › Data flow](../specs/architecture/index.md#data-flow)
- Related changes: [0007 — Indexer relevance](0007-indexer-relevance.md) (the pipeline-version sidecar and `embed_text`), [0020 — Move and copy](0020-move-and-copy.md) (moves re-embed because `embed_text` carries the path)
