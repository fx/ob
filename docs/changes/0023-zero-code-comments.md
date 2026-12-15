# 0023: Zero code comments

## Summary

Move the repository to zero code comments: add a repo-owned checker to `bun run lint` and the Pages workflow, replace every inline suppression with typed code or a `biome.json` rule setting, and strip every comment from tracked code and config files, moving the few that carry knowledge into the spec that owns it. Implements [Architecture › Code Comments](../specs/architecture/index.md#code-comments) and the amended [Testing & Lint](../specs/architecture/index.md#testing--lint) rules. No runtime behaviour changes.

**Spec:** [Architecture](../specs/architecture/)
**Status:** draft
**Depends On:** —

## Motivation

Comments drift from the code they describe, and this repository already keeps its durable knowledge in specs. Many comments restate the code, cite change numbers, or repeat a spec. The ones that matter, such as why apt packages are unpinned or why some constructors are kept, are easy to lose in a refactor and are invisible to anyone reading the spec. Suppression comments carry their own reasons and spread one case at a time.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)). CI enforces these as merge gates:

- Tests run under `bun test` only; no `.skip` / `.only`.
- The 100% coverage gate on `src/` MUST hold (`bun run test:cov`), including every `src/` site where a suppression is rewritten.
- `bun run lint` (Biome, the comment checker, hadolint) and `bunx tsc --noEmit` MUST pass on the final tree, with `noExplicitAny` still an error and no suppression anywhere.
- The checker MUST have tests in `test/check-comments.test.ts` covering every scenario in [Code Comments](../specs/architecture/index.md#code-comments), and per format: a line comment, a block comment, a trailing comment, a JSX comment, a comment in an HTML `<script>` and `<style>` block, a `#` comment in a YAML `run:` block, `#` and `//` inside quoted strings in YAML, TOML and Makefile lines, a template literal with a `${}` holding a comment-like string, a regex containing `//`, a shebang on line 1 versus line 2, and an untracked file with a comment (not reported). One test runs the checker as a process against a temporary git repository and asserts its `path:line` output and exit status.
- Network calls stay mocked; no test reaches GitHub or a package registry.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Behavior owned by the spec

[Architecture › Code Comments](../specs/architecture/index.md#code-comments) owns the policy: which files are covered, the three allowed directives, what the checker reports and never reports, where knowledge goes, and the Pages requirement. Its scenarios are this change's acceptance criteria. [Testing & Lint](../specs/architecture/index.md#testing--lint) owns the suppression rule and the `biome.json` settings.

### What this change owns

- **No behaviour change.** For every tracked `.ts`, `.tsx`, `.js`, `.mjs` and `.cjs` file, the token stream with comments dropped MUST be identical before and after this change, except at the sites where a suppression is replaced by code. YAML and TOML files MUST parse to equal values before and after. Every other covered file's diff only deletes comment lines, blank lines left by them, and trailing comments. User-facing strings, log messages and error text are unchanged.
- **Suppressions.** Each `biome-ignore`, `eslint-disable` and `@ts-*` comment is removed (`git grep -nE 'biome-ignore|eslint-disable|@ts-(expect-error|ignore)'` lists them). `noUselessConstructor` sites keep their constructors and lose the comment, with the rule turned off in `biome.json`. `noExplicitAny`, `noDelete` and `noNonNullAssertion` sites are rewritten as typed code that passes the recommended rules. `eslint-disable` lines are deleted; Biome never read them.
- **Knowledge transfer.** Transferred text follows [Code Comments](../specs/architecture/index.md#code-comments): a contract into the owning spec's normative section, anything else as Design prose, nothing already stated. The default is deletion. Each spec that gains text gets a Changelog row linking this change.
- **Pages workflow.** The `Build` job in `.github/workflows/pages.yml` gains two steps before the site install, so a violation fails before anything is built or deployed: a root `bun install --frozen-lockfile` (the checker needs the root `typescript` devDependency; no token, the root installs only public packages) and `bun run lint:comments`. Its triggers and permissions are unchanged; a change to the checker itself runs in `CI`, which checks `site/` too.
- **Docs outside `docs/`.** The README's lint paragraph names the comment checker.

## Design

### Approach

`test/check-comments.ts` exports a pure function that takes a path and its text and returns the violating line numbers, plus a CLI entry that runs under `import.meta.main`. The CLI lists files with `git ls-files` from the repository root, keeps the covered ones, reads each, and prints `path:line` per violation, exiting 1 if any. Optional path arguments restrict it to tracked files under those paths, so work on one area can be checked in isolation. `package.json` gains `lint:comments`; `lint` and `lint:fix` run it after Biome.

Detection by format:

- **TS / TSX / JS:** the file is parsed with the `typescript` package (`ScriptKind` from the extension) and comment ranges are read at each token's position in the parse tree, skipping JSX text. The parser decides what is a regex, template or JSX text, so nothing inside them is rescanned as code. A shebang is the scanner's own token on line 1.
- **CSS:** `/* … */` outside quoted strings.
- **HTML:** `<!-- … -->` in markup; a `<script>` body is checked as JS and a `<style>` body as CSS, with line numbers offset to the file.
- **`#` formats** (YAML, TOML, shell, Dockerfile, Makefile, ignore files, `.npmrc`): line-based. A `#` is a comment when it is the first non-blank character of a line, or follows whitespace outside a single- or double-quoted span on that line. This also catches comment lines in a YAML `run:` block. A literal `#` that this misreads is quoted, not allowed.

### Decisions

- **Decision:** A repo-owned checker, not a lint plugin or a second linter.
  - **Why:** Biome 1.9.4 has no rule for this and no plugin system, and the spec keeps Biome the only third-party linter for TypeScript. The `typescript` parser is already a devDependency and tokenizes exactly as the compiler does.
  - **Alternatives considered:** Biome 2 GritQL plugins (out of scope: no dependency upgrades); ESLint `no-warning-comments`-style rules (a second linter, and it only covers JS/TS); a regex over the source (misreads strings, regexes, templates and JSX text).
- **Decision:** Turn `noUselessConstructor` off rather than rewrite those classes.
  - **Why:** The constructors exist for Bun's coverage accounting (recorded in Testing & Lint); deleting them breaks the 100% gate, and nothing else in the rule's scope is worth keeping it for.
- **Decision:** The checker lives under `test/` and is tested but not under the coverage gate, like `test/check-coverage.ts`.
  - **Why:** The gate covers `src/` only, and a new top-level directory needs its own change.
- **Decision:** Pages runs only the checker, not `bun run lint`.
  - **Why:** Biome ignores `site/` and hadolint is not installed there; the checker is the only root lint that reads `site/`.

### Sequencing

One PR. The checker, suppression and config tasks land first, in that order; the checker may report the remaining comments until the end. The four `src/` tasks then run in parallel: each owns disjoint source files and a disjoint set of specs. Tests follow, then verification.

### Non-Goals

- Any behaviour change, including to when a write responds or to logging.
- Rewriting historical change documents in `docs/changes/`.
- Comments in files the spec does not cover: `.env.example`, the `docs/index.yml` header, JSON, Markdown, `test/fixtures/`.
- Dependency upgrades (including Biome 2), pre-commit tooling such as lint-staged, and unrelated refactors.

## Tasks

- [ ] Checker: `test/check-comments.ts` and `test/check-comments.test.ts` per the Testing Requirements; `lint:comments` in `package.json`, run by `lint` and `lint:fix`; the two `pages.yml` steps; the README lint paragraph
- [ ] Suppressions: remove every `biome-ignore`, `eslint-disable` and `@ts-*` comment in `src/` and `test/`; `complexity/noUselessConstructor` off in `biome.json`; rewrite the `noExplicitAny`, `noDelete` and `noNonNullAssertion` sites
- [ ] Config files stripped: `Dockerfile` (keeping the line-1 `# syntax=` and the bare `# hadolint ignore=DL3008`), `Makefile`, `.github/workflows/*.yml`, `bunfig.toml`, `mise.toml`, `.coderabbit.yaml`, and `site/` (`index.css`, `*.tsx`, `vite.config.ts`). Transfers go to [Architecture](../specs/architecture/) (container, CI, toolchain pins) and [Landing Site](../specs/landing-site/) (`site/`, `pages.yml`)
- [ ] `src/indexer/` and `src/embeddings/` stripped; transfers to [Vault Indexer](../specs/vault-indexer/)
- [ ] `src/vault/`, `src/http/` and `src/schemas/` stripped; transfers to [REST API](../specs/rest-api/) (`index.md` and `link-rewriting.md`)
- [ ] `src/mcp/` stripped; transfers to [MCP Server](../specs/mcp-server/)
- [ ] `src/obsidian/`, `src/config/`, `src/server.ts`, `src/errors.ts` and `src/log.ts` stripped; transfers to [Obsidian Sync](../specs/obsidian-sync/) and [Architecture](../specs/architecture/)
- [ ] `test/` stripped (outside `test/fixtures/`), including `test/check-coverage.ts`'s header; a case's purpose moves into its test name, a contract into the owning spec
- [ ] Verification: the token-stream comparison and YAML/TOML parse comparison against the merge base, with the only token differences at the suppression sites (a throwaway script, not committed); `bun run lint:comments` clean on the whole tree; `bun run lint`, `bunx tsc --noEmit` and `bun run test:cov` green; `git grep -nE 'biome-ignore|eslint-disable|@ts-(expect-error|ignore)'` empty outside `docs/`
- [ ] Tracking: tick this list, set Status to complete, sync `docs/index.yml` / `docs/index.md`

## References

- Spec: [Architecture › Code Comments](../specs/architecture/index.md#code-comments), [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)
- Related changes: [0009 — CI test suite](0009-ci-test-suite.md), [0016 — Landing site](0016-landing-site.md) (the Pages workflow)
