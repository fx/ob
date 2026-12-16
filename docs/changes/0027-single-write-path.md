# 0027: One write path

## Summary

Give `PUT`, `PATCH`, `:append` and folder creation the same guarded, canonical, self-cleaning write path that move and copy already have, and replace the regex test that was meant to enforce it with a lint rule over all of `src/vault/`.

**Spec:** [REST API](../specs/rest-api/), [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** 0026

## Motivation

Move, copy and link rewriting check containment before each filesystem call. The older file operations do not. Reproduced at 446edc0:

- **Write outside the vault.** `writeFile` and `patchFile` check for symlinks, then wait for the path lock, then write. A parent swapped for a symlink during the wait is followed, and the call reports success.
- **Duplicate rows.** Only the path operations canonicalise. After writes to `al/x.md`, `al//x.md` and `./al/x.md`, search returns the note three times, and deleting it leaves two sets of rows behind.
- **Stray files.** A `PUT` onto a folder fails with 500 and leaves a visible `dir.md.tmp.<uuid>` in the vault, where sync can pick it up.
- **500 for mistakes.** 10 of 12 probes with a folder in place of a file, or an over-long name, returned 500. A note title of about 70 CJK characters cannot be written at all, because the temporary name is longer than the file's.
- **500 after success.** If the file is deleted during the reindex, the write reports 500 although it happened (20 of 20 tries).
- **The check does not check.** `test/vault/containment-lint.test.ts` reads four named files, and `files.ts` and `folders.ts` are not among them. 15 of 17 deliberate violations passed it.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)). CI runs these on every pull request:

- Tests run under `bun test` only; no `.skip` / `.only`.
- The 100% per-file line and function coverage gate on `src/` MUST hold (`bun run test:cov`). New code without tests is a defect.
- A capability on both REST and MCP keeps its parity test under `test/parity/`.
- LanceDB is exercised with a real store in a temporary directory; calls to Obsidian and OpenAI stay mocked.
- `bun run lint` and `tsc --noEmit` MUST pass, with no code comment and no inline suppression.
- `src/vault/` filesystem access stays inside the guard helpers.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Behavior owned by the spec

[REST API › File CRUD](../specs/rest-api/index.md#file-crud) owns the shared rules for file and folder operations, [Path operations](../specs/rest-api/index.md#path-operations) the containment precondition and the canonical form, [Path validation](../specs/rest-api/index.md#path-validation) the segment limit, and [Vault Indexer › Indexable paths](../specs/vault-indexer/index.md#indexable-paths) that only canonical paths are indexed. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **Two PRs:** the guarded publish helper with the lint rule, then canonical paths.
- **Existing alias rows heal themselves.** The startup sweep already drops rows whose path is not indexable, so making the canonical form part of `isIndexablePath` clears them on the first start after the upgrade. No migration. A note that also has rows under its canonical path is not embedded again. A note whose only rows are under an alias, because the server stopped before the watcher indexed the canonical path, is embedded once more under that path, since vectors are reused only within a path; such notes are rare, and moving their vectors is not worth a migration.

## Design

- **Publish helper.** New `src/vault/publish.ts`: create a temporary file exclusively, write it, stat it, publish it by rename or by no-replace link, and remove it on any failure, each call through `guarded`. `files.ts`, `copy.ts` and `links.ts` use it; their three versions go. The stat taken before publishing fills the response.
- **Order inside an operation:** canonicalise, validate, take the lock, then guard each call. The check before the lock stays only as an early 4xx.
- **Temporary names** are hidden, hold only a UUID, and sit in the destination's folder, so their length does not depend on the file's name.
- **Reads** for `GET`, `PATCH` and `:append` go through `guardedRead`, which gains the non-blocking open the indexer already uses.
- **Canonical paths.** A branded `VaultPath` type that only the canonicalising function returns. `safeJoin`, `pathLockKey` and every indexer method take it, so an uncanonicalised path does not compile.
- **Lint.** A new rules file, `vault-fs.yml`, run by ast-grep in `bun run lint`: a mutating filesystem call is the operation of `guarded` or `stagingInterior` on a path the guard names; `fs` is never aliased, imported another way, or called synchronously; a write through a file handle is guarded too. The baseline review wrote and measured this rule set.

### Decisions

- **Decision:** Replace the test with ast-grep rules.
  - **Why:** They caught all 17 bypass attempts, cover every file in `src/vault/` including new ones, take 0.1 s, and report exactly the four unguarded calls this change removes.
  - **Alternatives considered:** Add the two files to the test's list: finds the same four calls but stays bypassable by an alias or a different import.
- **Decision:** Enforce the canonical form with a type rather than a convention.
  - **Why:** The bug is a missing call, which no test finds until someone thinks of the route. The compiler finds it on every route.

### Non-Goals

- Keeping a file's mode or ownership across a write: every write publishes a new file, as today.
- `fsync` before publishing.
- An adversarial writer, which the threat model excludes.

## Tasks

- [x] Guarded publish for every write.
  - [x] `src/vault/publish.ts`, used by `files.ts`, `copy.ts` and `links.ts`; folder creation in `folders.ts` through `guarded`.
  - [x] Tests: a parent swapped for a symlink while `PUT`, `PATCH`, `:append` and folder creation each wait for the lock; a failure injected at each step leaves the folder listing unchanged; a 255-byte name can be written, copied and link-rewritten; a file deleted during the reindex still gives a 200 with the published bytes' metadata.
  - [x] Folder in place of a file and a segment over 255 bytes are `invalid_path` on every file operation, REST and MCP. A FIFO at the path does not hang a read.
  - [x] `vault-fs.yml` in `bun run lint`; a test runs it over the 17 recorded bypasses and one correct call; delete `test/vault/containment-lint.test.ts`.
- [x] Canonical paths everywhere.
  - [x] `VaultPath` returned by one function and required by `safeJoin`, `pathLockKey` and the `Indexer` interface; scoped sessions canonicalise before they prefix.
  - [x] `isIndexablePath` refuses a path that is not canonical.
  - [x] Parity test: every operation on `a/x.md`, `./a/x.md` and `a//x.md` answers with `a/x.md` and leaves one set of rows. Startup test: alias rows in an existing store are gone before the vault is ready; a note that also has canonical rows makes no embedding call, and a note with only alias rows is embedded once under its canonical path.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [REST API](../specs/rest-api/), [Vault Indexer](../specs/vault-indexer/)
