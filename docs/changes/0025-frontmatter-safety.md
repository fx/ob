# 0025: Frontmatter safety

## Summary

Stop executing note frontmatter. Today a note that starts with `---js` runs as JavaScript in the server process as soon as it is indexed. One module replaces every direct use of the frontmatter library, treats anything but a closed YAML mapping as ordinary content, and writes frontmatter back without loss.

**Spec:** [REST API](../specs/rest-api/), [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** —

## Motivation

Reproduced at 446edc0:

- **Code execution.** `gray-matter` evaluates `---js` and `---javascript` blocks. The chunker, the JSON read and MCP `read_file` all call it with its default engines. Syncing such a note is enough; no API call is needed. A folder-scoped MCP session used it to read a file outside its scope.
- **Lost text.** A note that opens with `---` as a horizontal rule and never closes it reads as `content: ""` and produces no chunk. An agent that writes back what it read erases the note.
- **Unstable errors.** Invalid YAML throws on the first read and returns the raw text on the second, because the library caches the file before it parses it. The cache is never emptied, so memory grows with every version of every note.
- **Lossy writes.** Each read and write back adds a blank line, and a key such as `see: also` is written unquoted, which breaks the block.

This ships first, on its own.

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

[REST API › Frontmatter](../specs/rest-api/index.md#frontmatter) owns what counts as frontmatter, what a note without it reads as, and the round trip. [Vault Indexer › Chunker](../specs/vault-indexer/index.md#chunker) refers to it. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR, released on its own and as soon as it is ready**, because it closes code execution. Only the changes that list 0025 under **Depends On** wait for it; the others need none of its code and may land before or after it.
- **No re-index.** `PIPELINE_VERSION` stays 2 so the fix costs nobody a re-embed. A note that was indexed as empty because of an unclosed fence stays so until it changes or until [0036](0036-chunker-completeness.md) rebuilds the index.
- **`gray-matter` leaves `package.json`.**

## Design

- New `src/frontmatter.ts` beside `src/errors.ts`, importing nothing from `src/`, because both `src/vault/` and `src/indexer/` need it. It exports one parse function (text in; `content` and `frontmatter` out) and one serialize function.
- Parsing finds the two fence lines itself, then gives the text between them to the YAML parser's safe schema. A throw, a list, or a scalar means "no frontmatter". An empty block is an empty mapping.
- Alias expansion is counted while parsing, through the parser's node listener (`listener` in `js-yaml`'s load options), not by comparing the parsed result with the text. Each node that closes as an alias (its text starts with `*`) adds the size of the value it names: its values and the characters of its keys and strings, counted once per anchor and including the aliases inside it. Parsing gives up when the total passes 10,000. A prototype counted three aliases in a block with three and none for `*` inside a string, for a date key or for a key built from a mapping. Because only aliases count, a block without them is never cut, however many values it holds or however the parser converts its keys and dates, so a large `frontmatter` written through the API reads back whole; and an alias to a long string, used as a value or inside a key, is counted like one to a mapping. That is what stops nested aliases (304 bytes took 63 ms, and seven times that per further level).
- The parser's own limits (a merge of more than 100 mappings, more than 10,000 merged keys) make it throw, so such a block is YAML that does not parse and the note is content.
- Values are normalised as `normalizeFrontmatter` in `src/indexer/chunker.ts` does today (dates to ISO 8601 strings), in this module only.
- Callers: `src/indexer/chunker.ts`, `src/http/routes/files.ts` and `src/mcp/tools/read_file.ts` (both copies of `frontmatterToObject` go), and `serializeMarkdown` in `src/vault/files.ts`.
- A lint rule bans importing `gray-matter` or the YAML parser anywhere else.

### Decisions

- **Decision:** Split the fences in our own code and use `js-yaml` (declared, exact pin 3.15.3) for the YAML.
  - **Why:** The rule for what is a fence is ours, and the library's answer to an unclosed or non-mapping block loses text. `js-yaml` is already installed through `gray-matter` and gives the same values as today, so stored frontmatter does not change, with one exception: a mapping key built from a long list, which 3.15.3 shortens and ends with `...` where 3.15.2 joined every item. Such keys are accepted as shortened; no real note has one, and keeping the old value would bring back the expansion the limit removes. 3.15.3 is the first version that limits the length of a mapping key built from an array; 3.15.2, which `gray-matter` brings today, does not, and a synced note reaches the parser.
  - **Alternatives considered:** Keep `gray-matter` with its JavaScript engines overridden to throw: closes the hole, but keeps the lost text and needs the fence check in front anyway. `Bun.YAML`: no dependency, but it returns dates as written, reads `012` as 12 instead of 10, and accepts duplicate keys, so reads would change.
- **Decision:** Only a bare `---` opens a block. `---json` and `---toml` become content too.
  - **Why:** Obsidian knows only YAML frontmatter, and one rule with no language names leaves nothing to evaluate.
- **Decision:** Invalid YAML is content, not an error.
  - **Why:** A read must not fail on a note the user can open in Obsidian, and returning the whole text loses nothing.

### Non-Goals

- Preserving comments and formatting inside the YAML on a `frontmatter` write; `PATCH` does that.
- Chunker changes beyond the parser it calls ([0036](0036-chunker-completeness.md)).

## Tasks

- [x] Add `src/frontmatter.ts` and move every caller to it; declare `js-yaml` and its types at exact versions; remove `gray-matter`.
  - [x] Table test over block shapes, each read twice: YAML mapping, empty, comment only, unclosed, scalar, list, invalid YAML, duplicate key, `---js`, `---javascript`, `---JS`, `---json`, `---toml`, CRLF line ends, byte-order mark, `---` later in the body, nested aliases past the limit, a long string anchored once and referenced 10,001 times (no frontmatter), a merge of 101 empty mappings (no frontmatter), a list of 20,000 values with no alias (read whole), 3,000 mappings each keyed by an empty mapping (read whole), 1,000 mappings each keyed by a date (read whole), a list key holding an alias to a long string, used 10,001 times (no frontmatter), a mapping key built from a very long array (read without hanging), an empty block followed by a second YAML block. Every row asserts `content` and `frontmatter`. A row read as having no frontmatter also asserts that `content` is the whole note, byte for byte; a row with a block, that `content` is every byte after the closing fence line.
  - [x] Security test: a `---js` note that would set a global, sent through the indexer, the JSON read and MCP `read_file`, sets nothing.
  - [x] Round-trip test: keys needing quotes (`see: also`, `yes`, `null`, a number, a key with a newline, an empty key), nested values, and an empty `frontmatter` with content that begins with a YAML block read back equal after a write, and three cycles leave the bytes of the third equal to the first.
  - [x] Memory: parsing the same note in many versions keeps no reference (no module-level store in `src/frontmatter.ts`).
- [x] Ban both libraries outside `src/frontmatter.ts` with Biome `noRestrictedImports` (nursery in 1.9.4). Measured on `gray-matter`: 3 hits today, all real.
- [x] Release notes: say that notes could execute code, and that deployments with untrusted writers should upgrade.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## Open Questions

- [ ] Should existing deployments get a security advisory on the repository as well as the release note? **Default:** yes, published with the release.

## References

- Spec: [REST API](../specs/rest-api/), [Vault Indexer](../specs/vault-indexer/)
