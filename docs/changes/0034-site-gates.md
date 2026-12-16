# 0034: Site gates

## Summary

Hold the landing page to the same lint and compiler rules as the server, and fail a pull request that makes its tool list wrong.

**Spec:** [Landing Site](../specs/landing-site/), [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** 0030, 0032

## Motivation

- The page says "Twelve tools". `main` registers fourteen: `list_folders` and `delete_folder` are gone, `list`, `delete`, `move`, `copy`, `grep` and `list_tags` are new. The page is right for 1.5.0 and wrong as soon as 2.0.0 is released, and the release pull request does not touch it.
- No linter reads `site/`, and its compiler options are looser than the root's.
- The `docker` command on the page fails for every visitor, because the image is private.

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

[Landing Site](../specs/landing-site/index.md) owns what the page lists and which checks the site passes. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**

## Design

- `site/` leaves Biome's ignore list. Root lint covers it without installing its dependencies, so no registry token is needed.
- The site's `tsconfig.json` takes the root's strict flags (0 errors today).
- The tool names move to a data file in `site/src/`. A test in `test/site/` compares it with the registry, names and count; `check:static` runs it, so a site-only pull request runs it too ([0032](0032-merge-gate.md)). The page takes the number of tools it states from that file, so no count is written in its text.

### Decisions

- **Decision:** The page describes `main`.
  - **Why:** The site deploys from `main`, and a test can hold it to that. The gap until the next release is short.
  - **Alternatives considered:** Describing the latest release needs the page to change inside the release pull request, which release-please writes.

### Non-Goals

- Redesign or new content.
- Merging the two packages or lockfiles.

## Tasks

- [x] Lint and compiler flags for `site/`, the tool list as data with its test, and the corrected page text.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## Open Questions

- [x] Should the image become public? The page tells visitors to pull it. But it contains `obsidian-headless`, whose package declares the license `UNLICENSED`, so publishing it may not be allowed. **Default:** it stays private, and the page shows how to build the image from source instead. **Resolved:** the default; the page shows `git clone`, `docker build` and `docker run` against the local image.

## References

- Spec: [Landing Site](../specs/landing-site/), [Architecture](../specs/architecture/)
