# 0039: Store maintenance

## Summary

Compact the index while the server runs, so writes do not get slower and the disk does not fill with old versions.

**Spec:** [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** —

## Motivation

LanceDB keeps every version of a table until it is told to compact, and ob never tells it to. Measured at 446edc0:

| Writing 1500 notes of 3 chunks | Today | Compacting every 50 writes |
|---|---|---|
| Time per note, first and last 300 | 60 ms, 256 ms | 25 ms, 53 ms |
| Total | 233 s | 59 s |
| Disk | 144 MB, 4512 files | 22 MB, 391 files |

One note of 10 chunks rewritten 500 times grows the table from 76 KB to 24 MB, while 192 KB hold its content. Rows added after the indexes were built stay outside them: 340 of 600 in the test.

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

[Vault Indexer › Store writes › Upkeep](../specs/vault-indexer/index.md#upkeep) owns the guarantee. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.** Existing stores shrink on the first run; nothing is rebuilt or embedded again.

## Design

- After every 50 commits to a table, once after the initial scan, and twice after the last commit to a table (2 minutes after it, then 10 minutes after that run; the same pair after the initial scan when it committed nothing, and again 10 minutes after a quiet run that failed), the store runs LanceDB's `optimize` on the table handle it already uses, in the same queue as index builds. It runs it twice: first to compact and index with a cutoff at the epoch, which prunes nothing, then with the cutoff below. LanceDB 0.27.2 turns the cutoff into a duration when the call starts and prunes after that call's own compaction, so the cutoff moves forward by the call's run time; on a table the first call has just compacted that is short, and the cutoff passed is one minute earlier than the one chosen, to cover it. `optimize` is never called without a cutoff, because its default prunes every version created more than 7 days ago, even one a commit has only just superseded.
- A version is removed once the commit that superseded it is more than 10 minutes old, so a search that started on it has 10 minutes from that commit, however old the version itself is; a search still reading after that is the limit the spec admits. LanceDB's cleanup takes a cutoff on creation time, so upkeep lists the table's versions and passes the creation time of the oldest version superseded less than 10 minutes ago, or, when none was, the creation time of the current version, which removes every older one and keeps the current. The runs after the last commit remove the versions that aged out after it, so a burst of writes followed by quiet still shrinks.

### Decisions

- **Decision:** Trigger by number of commits, not by time.
  - **Why:** The cost comes from commits. An idle vault needs no upkeep.
- **Decision:** Keep 10 minutes of versions.
  - **Why:** Removing all of them through a second handle broke the first one in a test ("Not found" on a data file).
- **Decision:** Two runs after the last commit, at 2 minutes and 10 minutes after that, the first committing an empty delete, instead of one run at 10 minutes.
  - **Why:** The cutoff is a minute before the protected version, so a single run kept every version of a burst shorter than that minute: 500 rewrites left 501 versions, 384 times the first write. The first run's commits make a version newer than the burst by more than the minute, and the second run finds the last write aged out and cuts after the burst, within the spec's 15 minutes. Both runs are timed from a commit in this process, so the startup run schedules the pair itself when the scan committed nothing, and a failed quiet run restarts it: otherwise a store reopened unchanged, or a quiet run that failed, kept such a burst for good.

### Non-Goals

- A command or route to compact on demand.
- Extra indexes on `id` or `path`: measured, no gain.

## Tasks

- [x] Upkeep in `src/indexer/store.ts`, with its interval and retention as constants.
  - [x] Growth test: 200 rewrites of one note stay under a fixed number of files and versions (605 files today), with retention shortened; and a burst of rewrites faster than the retention shrinks once the run after the last commit has gone.
  - [x] Searches and writes running during upkeep all succeed and return full results.
  - [x] A failing upkeep run is logged, fails no write, and is tried again after the next 50 commits.
  - [x] After the initial scan of 600 rows, no row is outside the indexes.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Vault Indexer](../specs/vault-indexer/)
