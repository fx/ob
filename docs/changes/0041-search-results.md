# 0041: Search results

## Summary

Return what is stored: hits with their heading path, links and tags, an answer for queries made of punctuation, and full-text search that works without the embedder.

**Spec:** [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** —

## Motivation

Reproduced at 446edc0:

- **`headingPath`, `links` and `tags` are empty in every hit**, on REST and MCP, although the table holds them. The store returns list columns as vector objects, and the reader accepts only arrays. A type assertion (`undefined as unknown as …`) hid it from the compiler.
- **A query such as `*` or `->` fails** with a raw store error in `hybrid`, the default, and in `fts`.
- **`fts` calls the embedder**, so it is down whenever the provider is.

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

[Vault Indexer › Public surface](../specs/vault-indexer/index.md#public-surface) owns complete hits, and [Hybrid retrieval](../specs/vault-indexer/index.md#hybrid-retrieval) the other two. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.** It is small, independent, and the most visible fix for agents. No re-index: the stored data is right.

## Design

- One typed decoder turns a table row into a hit and is the only place that knows the store's column types.
- The full-text arm checks for a letter or digit, in any script, before it asks the store.
- The query is embedded only for a mode with a vector arm.

### Decisions

- **Decision:** Return no hits for a query without words, not an error.
  - **Why:** In `hybrid` the vector arm can still answer, and an agent gains nothing from a failure.

### Non-Goals

- Changing ranking or the order of hits.
- Phrase queries.

## Tasks

- [x] Decoder, query check, and embedding only when needed, in `src/indexer/store.ts` and `src/indexer/index.ts`.
  - [x] Round trip on a real table: a row with every field set comes back equal, through all three modes, REST and MCP.
  - [x] Punctuation, blank, quote, CJK and emoji queries in all three modes, below and above 256 rows.
  - [x] `fts` with an embedder that throws.
  - [x] ast-grep rule: no `undefined as unknown as` (2 hits today, both real).
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Vault Indexer](../specs/vault-indexer/)
