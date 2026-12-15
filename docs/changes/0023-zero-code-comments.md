# 0023: Zero code comments

## Summary

Move the repository to zero code comments. Enforce the ban with ast-grep plus two `git grep` checks, all run by `bun run lint` and by the Pages workflow. Replace every inline suppression with typed code or a `biome.json` rule setting, and strip every comment from tracked code and config files, moving the few that carry knowledge into the spec that owns it. Implements [Architecture › Code Comments](../specs/architecture/index.md#code-comments) and the amended [Testing & Lint](../specs/architecture/index.md#testing--lint) rules. No runtime behaviour changes.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** —

## Motivation

Comments drift from the code they describe, and this repository already keeps its durable knowledge in specs. Many comments restate the code, cite change numbers, or repeat a spec. The ones that matter, such as why apt packages are unpinned or why some constructors are kept, are easy to lose in a refactor and are invisible to anyone reading the spec. Suppression comments carry their own reasons and spread one case at a time.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)). CI enforces these as merge gates:

- Tests run under `bun test` only; no `.skip` / `.only`.
- The 100% coverage gate on `src/` MUST hold (`bun run test:cov`), including every `src/` site where a suppression is rewritten.
- `bun run lint` (Biome, the comment check, hadolint) and `bunx tsc --noEmit` MUST pass on the final tree, with `noExplicitAny` still an error and no suppression anywhere.
- Network calls stay mocked; no test reaches GitHub or a package registry.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Behavior owned by the spec

[Architecture › Code Comments](../specs/architecture/index.md#code-comments) owns the policy: which files are covered, the three allowed directives, what the check reports and never reports, failing closed, where knowledge goes, and the Pages requirement. Its scenarios are this change's acceptance criteria. [Testing & Lint](../specs/architecture/index.md#testing--lint) owns the linter roles, the suppression rule and the `biome.json` settings.

### What this change owns

- **One new dependency.** `@ast-grep/cli` is added as a devDependency pinned exactly to `0.51.4`. It is this change's only dependency change. It runs under Bun with its postinstall script blocked (it warns and resolves its binary at run time), so it MUST NOT be added to `trustedDependencies` unless the PR shows it fails without. It is a devDependency, so the production image does not contain it.
- **No behaviour change.** For every tracked `.ts`, `.tsx`, `.js`, `.mjs` and `.cjs` file, the token stream with comments dropped MUST be identical before and after this change, except in two places: the sites where a suppression is replaced by code, and test-name strings in `test/` reworded to carry the purpose a deleted comment stated. YAML and TOML files MUST parse to equal values before and after. Every other covered file's diff only deletes comment lines, blank lines left by them, and trailing comments. User-facing strings, log messages and error text are unchanged.
- **Suppressions.** Each `biome-ignore`, `eslint-disable` and `@ts-*` comment is removed (`git grep -nE 'biome-ignore|eslint-disable|@ts-(expect-error|ignore)' -- ':!docs'` lists them). `noUselessConstructor` sites keep their constructors and lose the comment, with the rule turned off in `biome.json`. `noExplicitAny`, `noDelete` and `noNonNullAssertion` sites are rewritten as typed code that passes the recommended rules. `eslint-disable` lines are deleted outright; Biome never read them.
- **Knowledge transfer.** Transferred text follows [Code Comments](../specs/architecture/index.md#code-comments): a contract into the owning spec's normative section, anything else as Design prose, nothing already stated. The default is deletion. Each spec that gains text gets a Changelog row linking this change.
- **Pages workflow.** The `Build` job in `.github/workflows/pages.yml` gains two steps before the site install, so a violation fails before anything is built or deployed: a root `bun install --frozen-lockfile`, which supplies ast-grep (no token needed: the root has no `.npmrc` and installs only public packages), then `bun run lint:comments`. Its triggers and permissions are unchanged. A change to the check itself touches root files, so `CI` runs it, and `CI` checks `site/` too.
- **Docs outside `docs/`.** The README's lint paragraph names the comment check.

## Design

### Approach

`package.json` gains `lint:comments`, which both `bun run lint` (after Biome) and `pages.yml` run. It has three steps, and each fails closed.

- **ast-grep.** A root-level `no-comments.yml` holds one rule document per language, each `severity: error` with rule `kind: comment`: `TypeScript`, `Tsx`, `JavaScript`, `Css`, `Html`, `Yaml` and `Bash`. The `JavaScript` and `Css` rules also reach `<script>` and `<style>` bodies inside HTML; without them an HTML scan reports only `<!-- -->`. The `Bash` rule excludes a `#!` comment that is the first child of the file, because the Bash grammar parses a shebang as a comment, while the TypeScript and JavaScript grammars do not. A single file passed with `--rule` avoids an ast-grep project directory, which would be a new top-level directory. The scan runs with `--no-ignore hidden`, or `.github/` and `.coderabbit.yaml` are skipped without a word. It scans the whole working tree except the root `docs/` and `.git` (`--globs '!/docs' --globs '!/.git' .`; the leading `/` anchors each glob to the root, so a nested `docs/` folder is still scanned), and skips whatever `.gitignore` and `.git/info/exclude` ignore. The tracked `.gitignore` ignores `.claude/worktrees/`, so an agent's nested worktree never fails another checkout's lint. Other untracked tool state is ignored per clone; an untracked, un-ignored file of a covered type fails lint until it is committed clean or ignored. Both `git grep` steps take `--untracked`, so they read the same set: tracked files plus untracked ones nothing ignores. Without it, an untracked file opening with `// ast-grep-ignore` and a blank line would pass, its findings hidden from ast-grep and the file itself invisible to `git grep`.
- **`git grep`.** ast-grep has no grammar for `Dockerfile`, TOML or `Makefile`, and does not see `#` lines inside a YAML `run: |` block. One `git grep --untracked -nP` covers them, over the `Dockerfile`, `Makefile`, `*.toml`, `*.yml`, `*.yaml`, `*.gitignore`, `*.dockerignore` and `*.npmrc`, excluding `docs/`. Pattern: ``(^|\s)#(?!(?<=^#)( syntax=\S+| hadolint ignore=[A-Z]+[0-9]+(,[A-Z]+[0-9]+)*)$)``. It reports a `#` at a line start or after whitespace, unless it is one of the two directives at column 1 in its bare form. On today's tree every hit is a whole-line comment.
- **`ast-grep-ignore`.** ast-grep obeys its own suppression comment, and not only for the next line. In 0.51.4, `// ast-grep-ignore` on line 1 followed by a blank line hides every finding in the file, and one at the end of a line of code hides itself; no flag turns this off. A second `git grep --untracked -nF ast-grep-ignore`, over every file except `docs/`, Markdown and `package.json` (whose script holds the string itself), reports every occurrence, so no form of the directive passes.
- **Failing closed.** `git grep` exits 0 on a match, 1 on none and 128 on an error, and ast-grep exits 1 on a finding. The script passes only when ast-grep exits 0 and each `git grep` exits exactly 1: ``ast-grep scan … && { git grep -nP … ; test $? -eq 1; } && { git grep -nF ast-grep-ignore … ; test $? -eq 1; }``. A match or an error in either `git grep` fails, and so does any ast-grep failure. Two shapes are wrong. A bare `!` before `git grep` turns its error into a pass. `ast-grep … && git grep …; test $? -eq 1` reads ast-grep's own exit 1 as git grep's "no match".
- **Checking one area.** ast-grep and `git grep` both take paths, so an agent working on one area runs `bunx ast-grep scan --rule no-comments.yml --no-ignore hidden src/mcp` without waiting for the whole tree to be clean.

### Decisions

- **Decision:** ast-grep plus `git grep` checks, not a repo-owned checker or ESLint.
  - **Why:** In a trial on this repository, ast-grep 0.51.4 with `kind: comment` found all 3349 comments that the TypeScript parser finds in `src/`, `test/` and `site/`. It missed none, did not misread strings, regexes, templates or JSX text, left the TypeScript shebang alone, and scanned in about 40 ms. Its own ignore comment can hide comments, so the `ast-grep-ignore` step rejects it everywhere the scan looks. Biome stays the only formatter and style linter.
  - **Alternatives considered:** a custom checker on the `typescript` parser (works, but is code to own and test); Biome 2 GritQL plugins (out of scope: no Biome upgrade); ESLint (a second TypeScript linter, covering only JS and TS).
- **Decision:** Turn `noUselessConstructor` off rather than rewrite those classes.
  - **Why:** The constructors exist for Bun's coverage accounting, which is recorded in Testing & Lint. Deleting them breaks the 100% gate, and nothing else in the rule's scope is worth keeping it for.
- **Decision:** Pages runs only `lint:comments`, not `bun run lint`.
  - **Why:** Biome ignores `site/`, and hadolint is not installed in that job.

### Sequencing

One PR. The check, suppression and config tasks land first, in that order; until the end, the check reports the comments not yet removed. The four `src/` tasks then run in parallel, because each owns disjoint source files and a disjoint set of specs. Tests follow, then verification.

### Non-Goals

- Any behaviour change, including to when a write responds or to logging.
- Rewriting historical change documents in `docs/changes/`.
- Comments in files the spec does not cover: `.env.example`, the `docs/index.yml` header, JSON, Markdown, and non-code test input.
- Any dependency change other than `@ast-grep/cli` (including Biome 2), pre-commit tooling such as lint-staged, and unrelated refactors.

## Tasks

- [x] Comment check: `@ast-grep/cli` 0.51.4 as an exact devDependency; `no-comments.yml`; `lint:comments` in `package.json`, run by `lint` and `lint:fix`; the two `pages.yml` steps; the README lint paragraph
- [x] Suppressions: remove every `biome-ignore`, `eslint-disable` and `@ts-*` comment in `src/` and `test/`; turn `complexity/noUselessConstructor` off in `biome.json`; rewrite the `noExplicitAny`, `noDelete` and `noNonNullAssertion` sites
- [x] Config files stripped: `Dockerfile` (keeping the line-1 `# syntax=` and the bare `# hadolint ignore=DL3008`), `Makefile`, `.github/workflows/*.yml`, `bunfig.toml`, `mise.toml`, `.coderabbit.yaml` (including its `yaml-language-server` line), and `site/` (`index.css`, `*.tsx`, `vite.config.ts`). Transfers go to [Architecture](../specs/architecture/) (container, CI, toolchain pins) and [Landing Site](../specs/landing-site/) (`site/`, `pages.yml`)
- [x] `src/indexer/` and `src/embeddings/` stripped; transfers to [Vault Indexer](../specs/vault-indexer/)
- [x] `src/vault/`, `src/http/` and `src/schemas/` stripped; transfers to [REST API](../specs/rest-api/) (`index.md` and `link-rewriting.md`)
- [x] `src/mcp/` stripped; transfers to [MCP Server](../specs/mcp-server/)
- [x] `src/obsidian/`, `src/config/`, `src/server.ts`, `src/errors.ts` and `src/log.ts` stripped; transfers to [Obsidian Sync](../specs/obsidian-sync/) and [Architecture](../specs/architecture/)
- [x] `test/` stripped, including the code under `test/fixtures/` and `test/check-coverage.ts`'s header. A test's purpose moves into its name; a contract moves into the owning spec
- [x] Verification, recorded in the PR description, with throwaway scripts that are not committed:
  - the token-stream and YAML/TOML parse comparisons against the merge base, where the only token differences are at the suppression sites and in reworded test-name strings
  - `bun run lint:comments` fails, naming the planted line, for a planted comment in each covered file type: `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.css`, a `<!-- -->`, a `//` line inside an inline `<script>` and a `/* */` inside a `<style>` in `.html`, `.sh` (and a shebang on line 1 passes), a workflow under `.github/` (both a YAML comment and a `#` line in a `run: |` block), `.yaml`, `.toml`, `Dockerfile` (including `# hadolint ignore=DL3008 reason`), `Makefile`, `.gitignore`, `.npmrc`, and a code file under `test/fixtures/`; and, by location, a code file at the repository root, in a new top-level folder, in a hidden folder, in `site/`, and in a nested `docs/` folder (only the root `docs/` is excluded). If the inline-`<script>` case passes, the check is incomplete and MUST be fixed before merge
  - a planted `ast-grep-ignore` fails, naming its line, in each form: on the line above a comment, file-wide (`// ast-grep-ignore` on line 1, a blank line, then a comment), and trailing on a line of code, and in a file at the repository root, tracked or untracked
  - `lint:comments` fails when either `git grep` errors (exit 128, for example a malformed pattern or running outside a work tree), and fails when ast-grep reports while neither `git grep` finds anything
  - `bun run lint`, `bunx tsc --noEmit` and `bun run test:cov` pass, and `git grep -nE 'biome-ignore|eslint-disable|@ts-(expect-error|ignore)' -- ':!docs'` prints nothing
- [x] Tracking: tick this list, set Status to complete, sync `docs/index.yml` / `docs/index.md`

## References

- Spec: [Architecture › Code Comments](../specs/architecture/index.md#code-comments), [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)
- Related changes: [0009 — CI test suite](0009-ci-test-suite.md), [0016 — Landing site](0016-landing-site.md) (the Pages workflow)
- External: [ast-grep rule configuration](https://ast-grep.github.io/reference/yaml.html)
