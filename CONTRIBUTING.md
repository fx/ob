# Contributing

This repo squash-merges every PR. The PR title becomes the single commit message
on `main`, so PR titles MUST follow [Conventional Commits](https://www.conventionalcommits.org/).
[release-please](https://github.com/googleapis/release-please) reads those
commit messages to maintain a permanently-open release PR; merging that PR
cuts a `vX.Y.Z` git tag and publishes a GitHub release, and the tag's CI run
publishes a versioned image. CI's `title` job fails a PR whose title is not a
Conventional Commit, and the `gate` check fails with it. Per-commit titles inside a feature
branch can be free-form — only the squashed result feeds release-please.

## Before you open a PR

Install the pinned tools and run the same checks CI runs. `mise install` does
not put the tools on the `PATH`: run the commands through `mise exec --` as
below, or activate mise in your shell (`mise activate`) and drop the prefix.

```bash
mise install                    # every tool at the version in mise.toml
mise exec -- bun install
mise exec -- bun run check      # or: mise exec -- make build
```

`bun run check` runs `bun run check:static` (lint, types, actionlint, zizmor,
`bun audit` at level high, lychee over every link and anchor in the tracked
Markdown, and the tests under `test/docs/` and `test/site/`) and then
`bun run test:cov`. The tests under `test/docs/` compare the specs, the README
and `.env.example` with the code; when one fails, correct whichever side is
wrong, and change a document's table rather than the test that reads it.

A tool version changes in `mise.toml`, and in the `Dockerfile` argument that
copies it where there is one; `test/tool-versions.test.ts` fails while the
copies differ. One test runs the `jq` program of the workflow's `deploy-site`
job, so `bun run test:cov` needs `jq` installed in `/usr/bin`,
`/usr/local/bin`, `/bin` or `/opt/homebrew/bin`, as it is on GitHub's runners;
mise does not provide it.

## Conventional Commit prefixes

| Prefix | Meaning |
|--------|---------|
| `feat` | New user-visible behavior |
| `fix` | Bug fix in user-visible behavior |
| `chore` | Tooling, deps, repo plumbing — no user-visible behavior |
| `docs` | Documentation only |
| `refactor` | Internal restructure, no behavior change |
| `test` | Test-only change |

A scope is optional and goes in parentheses: `feat(indexer): …`. A trailing
`!` marks a breaking change: `feat(api)!: …`.

### Examples

```text
feat(indexer): hybrid retrieval
fix(api): clamp limit to 100
feat!: drop 0.x token bootstrap
```

## What triggers what bump

The project is past 1.0 (`package.json` and `.release-please-manifest.json`
hold the current version), so release-please maps commit types to SemVer
bumps directly:

| Commit type | Bump | In `CHANGELOG.md` |
|-------------|------|-------------------|
| `fix:` | patch (`1.5.0` → `1.5.1`) | under Bug Fixes |
| `feat:` | minor (`1.5.0` → `1.6.0`) | under Features |
| `feat!:` / `BREAKING CHANGE:` | major (`1.5.0` → `2.0.0`) | under BREAKING CHANGES |
| `chore:` / `docs:` / `refactor:` / `test:` / `ci:` / `build:` | none | no |

`release-please-config.json` configures no changelog sections, so
release-please's defaults apply: only features, bug fixes, performance
improvements and reverts are listed, and a change of any other type ships in
the next release without a changelog line.
