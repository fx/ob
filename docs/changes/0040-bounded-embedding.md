# 0040: Bounded embedding

## Summary

Put limits on embedding work: a time limit per request, a size limit per call, and one concurrency limit for the scan and the watcher.

**Spec:** [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** 0038

## Motivation

Reproduced at 446edc0:

- **One silent connection stops indexing for good.** A provider that accepts a request and never answers was still being waited for after 20 s. The vault's only batch slot stays taken, so every later write, API calls included, waits as well.
- **The batch limit does not limit.** It is 32 chunks, but one note with 500 sections is sent as 500 texts in one call.
- **The watcher has no limit.** 1500 notes arriving at once were all loaded together, and memory reached 4.8 GB.
- **A bad reply is not handled.** An HTML page with status 200 throws a parser error that is not retried.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)). CI runs these on every pull request:

- Tests run under `bun test` only; no `.skip` / `.only`.
- The 100% per-file line and function coverage gate on `src/` MUST hold (`bun run test:cov`). New code without tests is a defect.
- A capability on both REST and MCP keeps its parity test under `test/parity/`.
- LanceDB is exercised with a real store in a temporary directory; calls to Obsidian and OpenAI stay mocked.
- `bun run lint` and `tsc --noEmit` MUST pass, with no code comment and no inline suppression.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Behavior owned by the spec

[Vault Indexer › Embedding providers](../specs/vault-indexer/index.md#embedding-providers) owns the time and size limits and bad replies; [Initial scan](../specs/vault-indexer/index.md#initial-scan) the shared concurrency limit. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**

## Design

- The OpenAI request carries an abort signal with the time limit. The reply goes through a schema, and a mismatch becomes an `EmbedderError`.
- The batcher splits its work into calls of at most 32 texts and joins the vectors again. A note is stored only when all of its chunks have theirs.
- One queue per vault serves the scan and the watcher, 4 notes at a time, and holds only paths. An API write has its own slot.

### Decisions

- **Decision:** 60 seconds per attempt.
  - **Why:** A local server on a CPU can need many seconds for 32 long chunks. The limit is against silence, not slowness.
- **Decision:** Keep API writes out of the queue.
  - **Why:** The caller waits for the reindex, and should not wait behind a sync of a thousand notes.

### Non-Goals

- A time limit on the local model, which runs inside the process and cannot be interrupted.
- Limits on request rate or cost.

## Tasks

- [x] Time limit, reply check, split calls, shared queue.
  - [x] A local server that accepts and never answers (limit shortened): the note fails, the next note is indexed, and `stop()` is prompt.
  - [x] 500 chunks in one note: no call has more than 32 texts, and each vector belongs to its text.
  - [x] 1500 notes at once: at most 4 are read at a time, and an API write in the middle finishes before the queue is empty.
  - [x] Replies: HTML, an empty object, too few vectors, vectors of the wrong length.
  - [x] ast-grep rule: no `fetch` without a signal in `src/` (1 hit today, real).
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Vault Indexer](../specs/vault-indexer/)
