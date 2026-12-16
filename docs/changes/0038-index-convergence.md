# 0038: Index convergence

## Summary

Make the index catch up with the files by itself: every vault is watched from the first start, content alone decides a reindex, failures are retried, and a damaged table is reported.

**Spec:** [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** 0025

## Motivation

Reproduced at 446edc0. In each case the API and `/readyz` report success:

- **First start with two vaults: the second is never indexed.** Its folder is created after its watcher started, and the watcher never notices. `/readyz` says ready with 0 documents until a restart.
- **Restoring an older revision is never indexed.** The new text has an older modification time, and a check meant for a race now long gone discards it. The call returns `indexed: true`, and a restart does not help.
- **A failure is final.** With the embedder down during the first scan, 0 of 20 notes are indexed, and still 0 after it recovers. One note the embedder rejects takes the others in its batch with it.
- **A damaged table reads as an empty vault**, ready with 0 documents. If its version files are missing, the whole server fails to start.
- **Every restart reads every note**, because a whole-millisecond time is compared with a fractional one (50 of 50).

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

[Vault Indexer › Convergence](../specs/vault-indexer/index.md#convergence) owns the guarantee and its scenarios, and [Initial scan](../specs/vault-indexer/index.md#initial-scan) the watched folder and the unread restart. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands, except the Convergence note on requests that never answer, which [0040](0040-bounded-embedding.md) removes.

### What this change owns

- **Two PRs:** the two lost-update bugs with the unread restart first, because they are small and lose data today; then retries and reporting.
- **Two new fields in the indexer status**, `unindexed` and `watcherError`, which `GET /readyz`, `GET /v1/vaults` and MCP `vault_status` pass through. Additive.

## Design

- The vault folder is created, mode `0700`, before its watcher starts.
- The modification-time check after embedding goes. Both times are compared in whole milliseconds, and the time is taken from the open file before its content is read. A write in between that moves the time leaves the stored time older than the file's, so the next scan rereads it; one that keeps the old time is the [initial scan](../specs/vault-indexer/index.md#initial-scan)'s stated limit. While the server runs, the watcher event for that write reindexes the note by content either way.
- Failed paths go to one set per vault. One timer with backoff puts them through the ordinary reindex. A batch that fails is tried again note by note before any of them counts as failed, until two notes in a row fail alone; the rest then wait for the timer.
- Store errors at open, in the sweep, and while counting rows make the vault `failed` instead of being dropped.

### Decisions

- **Decision:** Test the guarantee, not only the fixes.
  - **Why:** One test makes random writes, deletes, renames and old timestamps from outside, then compares stored hashes with the disk. It found both lost-update bugs (4 of 6 runs fail today; 6 of 6 pass with the fixes, in 21 s). With injected failures it covers the retries as well.
- **Decision:** A damaged table fails its vault; it is not rebuilt automatically.
  - **Why:** An unreadable disk looks the same as a damaged table, and a rebuild can cost money.
  - **Alternatives considered:** Drop and rebuild at once: less work for the operator, and in the worst case a paid re-embedding on every restart.
- **Decision:** The initial scan keeps skipping a file whose `mtime_ms` equals the stored one.
  - **Why:** A restart that reads nothing is what makes restarts cheap on a large vault. A change that keeps the exact time to the millisecond is rare, and the next change to the note or a rebuild picks it up.
  - **Alternatives considered:** Hash every file at start: always correct, but reads the whole vault on every restart.
- **Decision:** The vault stays `ready` while paths wait for a retry.
  - **Why:** Search works for everything else, and one bad note must not take the server out of rotation.

### Non-Goals

- Finding changes the operating system never reported while running. The scan at the next start covers those that moved the file's `mtime_ms`; one that left it exactly equal is the [initial scan](../specs/vault-indexer/index.md#initial-scan)'s stated limit.
- Embedding limits ([0040](0040-bounded-embedding.md)).

## Tasks

- [x] Lost updates: create the folder first, remove the check, compare whole milliseconds. Remove the test at `test/indexer/pipeline.test.ts:782`, which requires the bug.
  - [x] The convergence test with a fixed seed in the suite, and more seeds in the scheduled run.
  - [x] Two vaults, a slow `sync-setup`, an empty data folder: both notes are found without a restart.
  - [x] A restart of an unchanged vault opens no note.
- [x] Retries and reporting: the failed-path set, batch fallback, `unindexed`, `watcherError`, and store errors that fail the vault. Extend the REST and MCP status schemas and the parity test.
  - [x] Fault table: each store method fails in turn, and a table with truncated data, missing data and missing versions. No case ends `ready`, and the other vault always works.
  - [x] The convergence test with an embedder that is down for longer than the edits last.
  - [x] Nothing is kept for settled work: after 300 notes the in-flight set is empty.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Vault Indexer](../specs/vault-indexer/)
