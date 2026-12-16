# 0035: Move link scan

## Summary

Stop parsing every note of the vault on every move.

**Spec:** [REST API](../specs/rest-api/)
**Status:** complete
**Depends On:** 0027

## Motivation

A move in a vault of 2000 notes took 20.5 seconds, nearly all of it spent parsing notes that contain no link to what moved. Two helpers in `src/vault/links.ts` (`inRanges` and `openingBracket`) also scan from the start for every link, so one long note with many links costs the square of its length. During that time the move holds its queue, so every other move waits.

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

[Link rewriting › Applying rewrites](../specs/rest-api/link-rewriting.md#applying-rewrites) owns the cost rule and everything about which links are rewritten. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR, no change in results.** The set of rewritten links and every byte written stay the same.

## Design

- A first pass over the raw text finds link candidates with a scanner that may report too much but never too little, and resolves them before and after the move. Only a note that moved, or holds a candidate whose target or resolving step the move changes, goes to the Markdown parser; a relative link that afterwards resolves only by name is rewritten even though its target is the same.
- The range and bracket lookups go through sorted positions once.

### Decisions

- **Decision:** Compare with the old algorithm in a property test.
  - **Why:** The risk is a link the first pass misses. Random vaults and moves, run through both, show it; the current code stays in the test as the reference.
- **Decision:** Test the cost by counting parser calls, not seconds.
  - **Why:** A time limit fails on a busy machine.

### Non-Goals

- A persistent link index. It would be faster still, and has to be kept right.
- Links by frontmatter `aliases` and links in canvas files, as before. Links written in frontmatter properties are scanned like body text and stay in scope.

## Tasks

- [x] First pass and linear lookups in `src/vault/links.ts`.
  - [x] Count test: a vault of 500 notes with 3 that link to the moved file parses 3 (plus the moved note).
  - [x] Property test against the previous algorithm: shared names, encoded links, relative links, code blocks, embeds, folder moves.
  - [x] Scaling test: doubling one note's links at most doubles the steps counted in the two lookups.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [REST API](../specs/rest-api/)
