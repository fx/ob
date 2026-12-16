# 0036: Chunker completeness

## Summary

Index all of a note's text under the right headings. Today text beside a list can be missing from search, and headings can be nested under their siblings.

**Spec:** [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** 0025

## Motivation

Reproduced at 446edc0:

- **Missing text.** `## Groceries`, the line "IMPORTANT call first.", then three bullets gives three chunks, one per bullet. The line is in none of them, so no search finds it.
- **Wrong headings.** `## One` followed by `## Two` gives the paths `One` and `One > Two`. It happens whenever a note skips a level, for example one without a `#` title, and the path is part of what is embedded.
- **Cut characters and words.** A paragraph over 1500 characters is cut at a fixed length, through an emoji if one is there. A note with Windows line ends has no paragraph breaks as far as the splitter knows, so all of it is cut that way.
- **Old chunks come back.** A rebuild drops only the tables of configured vaults. A vault configured again later serves chunks from the old chunker.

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

[Vault Indexer › Chunker](../specs/vault-indexer/index.md#chunker) owns the completeness, heading and splitting rules. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**
- **`PIPELINE_VERSION` goes from 2 to 3**, so the first start after the upgrade embeds every note again. With a paid provider that costs money, and the release notes say so.
- **The rebuild drops every table in the store**, as a model switch does.
- It also repairs notes that were indexed empty before [0025](0025-frontmatter-safety.md).

## Design

- The heading stack holds level and title, and a heading removes every entry of its own level or deeper.
- A flat-list section gives its pieces in document order: each bullet as today, everything between as paragraphs.
- Paragraphs are split at blank lines whatever the line ends. A paragraph that is too long is cut at the last space before the limit, else between characters.

### Decisions

- **Decision:** Accept the full rebuild.
  - **Why:** Without it, notes that do not change keep missing text for good.
  - **Alternatives considered:** Rebuild only affected notes: finding them needs a chunk pass over the whole vault and a second version scheme.

### Non-Goals

- Semantic or overlapping chunks.
- Chunking off the main thread: 1.6 s for a note of 1 MB, which is rare.

## Tasks

- [x] The three fixes in `src/indexer/chunker.ts`, the version, and the drop of all tables on a rebuild.
  - [x] Property tests with fast-check (5 s; all three fail today): every word of a random note is in some chunk; a chunk's heading path equals the enclosing headings computed by a simple reference; no chunk contains half a character.
  - [x] Cases: text before, between and after two lists; nested lists; skipped levels; CRLF; a paragraph of 5000 characters without a space.
  - [x] Rebuild: a store at version 2 with a table for a vault no longer configured has no table left but the configured ones afterwards.
  - [x] `test/relevance/` runs before and after, with both results in the pull request.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Vault Indexer](../specs/vault-indexer/)
