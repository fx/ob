# 0026: Exact file edits

## Summary

Make text edits write exactly what the caller sent and touch nothing else: literal replacement text in `PATCH`, refusal of text that is not UTF-8, and strict input on MCP `write_file`.

**Spec:** [REST API](../specs/rest-api/), [MCP Server](../specs/mcp-server/)
**Status:** complete
**Depends On:** —

## Motivation

Reproduced at 446edc0, each with a success response:

- `PATCH` expands `$&`, `$$`, `` $` `` and `$'` in `new`, because the text is passed to `String.replace` as a pattern (`applyEdits` in `src/vault/files.ts`). `$$5` becomes `$5`. First reported in the October audit.
- `PATCH` on a Latin-1 file replaces every non-ASCII byte in the file with U+FFFD, wherever the edit was.
- MCP `write_file` turns invalid base64 into garbage bytes, loses bytes when base64 is sent to a Markdown path, and silently drops `frontmatter` on a path that is not Markdown, where REST answers 415.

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

[REST API › `PATCH`](../specs/rest-api/index.md#patch-v1vaultsslugfilespath) owns literal text, byte preservation and the UTF-8 refusal. [MCP Server › Tool surface](../specs/mcp-server/index.md#tool-surface) owns the `write_file` input errors. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR**, independent of the others.
- **A lint rule for the whole class**, so a replacement string built from data cannot come back.

## Design

- `applyEdits` passes a function as the replacement in both the single and the `replaceAll` branch.
- `patchFile` decodes strictly. Link rewriting already does (`src/vault/links.ts`); both use one helper.
- `write_file` validates base64 in its schema, sends decoded bytes unchanged whatever the extension, and rejects `frontmatter` on a non-Markdown path through the same core check REST uses.
- New ast-grep rule: the second argument of `.replace` / `.replaceAll` is a string literal or a function.

### Decisions

- **Decision:** Refuse a file that is not UTF-8 rather than edit its bytes.
  - **Why:** An edit is given as text, so matching it against bytes in an unknown encoding is a guess. Refusing is safe, and the caller can still `PUT`.
  - **Alternatives considered:** Edit on the byte level: works for ASCII edits only, and needs its own matching code.
- **Decision:** Put the replacement rule in ast-grep.
  - **Why:** 2 hits in `src`, `test` and `site` today, both real. Biome has no such rule.

### Non-Goals

- Encoding detection or conversion.
- The symlink check and temporary file of these writes ([0027](0027-single-write-path.md)).

## Tasks

- [x] Literal `PATCH`: function replacements in `applyEdits`. Tests on REST and MCP: every `$` form, with and without `replaceAll`, and `$` in `old`.
- [x] Byte preservation: strict decode in `patchFile`, 415 on failure. Tests: a file holding each byte `0x80`–`0xFF` is refused and unchanged; a UTF-8 file with a byte-order mark, CRLF and a NUL keeps every byte outside the edit.
- [x] `write_file`: invalid base64 is `invalid_input`; base64 to a `.md` path keeps every byte; `frontmatter` on a non-Markdown path is `unsupported_media_type`. Extend `test/parity/write_file.test.ts` with the last one.
- [x] Add the ast-grep rule to `bun run lint`, with a test that it reports a variable and a template literal and accepts a string literal and an arrow function.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [REST API](../specs/rest-api/), [MCP Server](../specs/mcp-server/)
