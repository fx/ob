# 0032: Merge gate

## Summary

Make CI binding: one `gate` check required on `main` for every pull request, images published only after it passes, the built image started before it ships, and one local command that runs the same checks.

**Spec:** [Architecture](../specs/architecture/)
**Status:** draft
**Depends On:** 0031

## Motivation

Read from GitHub and the workflows at 446edc0:

- `main` has no branch protection and no ruleset. A red pull request can be merged.
- Docker and CI are independent. Commit c04afb9 failed its tests and its image was published.
- Docs-only and `.gitignore`-only pull requests run no checks. A `.gitignore` edit can break lint for the next one.
- A branch named `release-please--…` skips CI, from a fork too. Once a check is required, that is a bypass, because a skipped check counts as passed.
- The Docker job gives pull-request code a token that can write packages.
- The image smoke test runs `ob --help` and `id`. An image whose server does not start would be published.
- The squash setting takes the commit subject for one-commit pull requests, so release-please has already read a title nobody reviewed (PR 21).
- Dependabot cannot update `bun.lock` without a config, and its alerts see 41 of 309 packages.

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

[Architecture › Merge gate](../specs/architecture/index.md#merge-gate) owns what is required, what runs when, and what may be published. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **Three PRs, then one settings change by the repository owner** (task 4). The settings are last: requiring `gate` before it exists blocks every merge.
- **The same image.** The bytes that passed the smoke test are the bytes that are pushed, handed over between jobs, not built twice.
- **The smoke test uses a stub `ob`** on the container's `PATH`, because a real one would contact Obsidian and its failure would turn `/healthz` to 503. The embedding model is the real one, from the CI cache, because loading it is what proves the native libraries are there.

## Design

One `ci.yml` on every pull request, every push to `main`, and every `v*` tag. On a `v*` tag no job is left out, so every release builds, tests and publishes its image:

| Job | Does | Left out when |
|---|---|---|
| `changes` | lists the changed files | never |
| `static` | `bun run check:static`: lint, types, actionlint, zizmor, `bun audit` at level high, and every test under `test/docs/` and `test/site/` | never |
| `title` | pull request title against the Conventional Commits pattern | not a pull request |
| `test` | `bun run test:cov` | only docs or site files changed |
| `coverage` | uploads `test`'s `coverage/lcov.info` to Codecov as [Image build and CI](../specs/architecture/index.md#image-build-and-ci) describes: runs no project code, holds the only `id-token: write`, runs even when `test` failed; a failed upload fails it | `test` was left out |
| `image` | builds, starts, smoke-tests; read-only token | only docs or site files changed |
| `site` | builds the landing page | no site file changed |
| `gate` | fails unless every job above succeeded or was left out by this table | never |
| `publish` | pushes the image `image` tested in the same run; the only job with `packages: write` | not `main` and not a tag, `gate` failed, or `image` was left out |
| `release` | runs release-please with `RELEASE_PLEASE_TOKEN` and no fallback, so its release pull request and its tag start `ci.yml` like any other; fails if the secret is missing; the only job with `contents: write` | not `main`, or `gate` failed |
| `deploy-site` | deploys the page `site` built in the same run to GitHub Pages | not `main`, `gate` failed, or `site` was left out |

A test that checks files under `docs/` or `site/` lives in `test/docs/` or `test/site/`, because `test` is left out when only those files change and `static` is not. [0043](0043-docs-parity.md) and [0034](0034-site-gates.md) add the first ones.

`mise.toml` is the one place for tool versions and CI installs from it. hadolint, actionlint, shellcheck, zizmor and lychee join it, which also fixes `bun run lint` on a fresh clone. The Dockerfile keeps its own version arguments, held equal by a test.

### Decisions

- **Decision:** Require one job, `gate`, instead of each check.
  - **Why:** A required check that does not run blocks forever, so every optional job would need a stand-in. With one name the list of jobs can change without touching repository settings.
- **Decision:** Release and site deployment become jobs of `ci.yml` that wait for `gate`.
  - **Why:** As separate workflows on the push to `main`, `release-please.yml` and `pages.yml` tag, release and deploy whether or not the checks of that commit pass.
- **Decision:** Drop the release-branch skip.
  - **Why:** The job takes about 80 seconds, and the skip is the bypass.
- **Decision:** Trivy does not gate.
  - **Why:** It reports 12 fixable findings in the base image that no digest refresh clears. It runs on a schedule and reports.

### Non-Goals

- Pinning actions to commit SHAs; it stays in [`docs/tasks.md`](../tasks.md) and depends on the open question below.
- Required human review.
- Pre-commit hooks.

## Tasks

- [x] One entry point: `check:static` and `check` scripts, the tools in `mise.toml`, `make build` and CI calling them; the version-equality test (Bun, Node and `obsidian-headless` across `mise.toml`, `package.json`, the Dockerfile and the workflows); cross-spawn to 7.1.1 so the audit passes; README and CONTRIBUTING follow.
- [x] One workflow: the jobs above, `timeout-minutes` on each, superseded pull-request runs cancelled, `persist-credentials: false`. Remove `docker.yml`, `release-please.yml`, the deploy half of `pages.yml`, and the path filters.
  - [x] Test of the gate's decision table: succeeded, failed, cancelled, left out by rule, left out for any other reason; and that `publish`, `release` and `deploy-site` do not run on a push to `main` whose `gate` failed.
  - [x] `test/docker.test.ts` starts the image, waits for `/healthz`, writes a note over REST, and finds it through search.
- [x] `.github/dependabot.yml` for `bun` (`/` and `/site`), `github-actions` and `docker`; `minimumReleaseAge` of 7 days in `bunfig.toml`.
- [ ] Repository owner, by hand: a `RELEASE_PLEASE_TOKEN` secret (a fine-grained PAT limited to this repository's contents and pull requests; not a GitHub App installation token, which expires an hour after it is made), confirmed by a release pull request whose `gate` runs; then the ruleset on `main` (pull request required, `gate` required and up to date, no force push), squash title set to the pull request title, default workflow token read-only. Add two Dependabot secrets: `PACKAGES_READ_TOKEN` (a token that can read the `@fx/ui` package on GitHub Packages, for Dependabot's `site/` updates) and `CODECOV_TOKEN` (the repository's Codecov upload token, because a Dependabot run gets no Actions secrets and no dependable id-token). Then prove it with a throwaway pull request that fails a test and cannot be merged. `gate` alone does not stop a pull request written to defeat it, because a pull request's run executes its own `ci.yml` and `test/ci.ts`; require `gate` from the GitHub Actions app, and where authors are not trusted add a ruleset rule that requires a workflow run from the default branch (see [Architecture › Image build and CI](../specs/architecture/index.md#image-build-and-ci)).
- [ ] Tracking: tick this list, set Status to complete, remove the **Planned** markers for this change in the Architecture and Landing Site specs, rewrite Architecture › Image build and CI for the new job and workflow names, sync `docs/index.yml` / `docs/index.md`.

## Open Questions

- [ ] Pinning actions by SHA needs the version beside it (`# v4.4.0`) to be readable, and the comment ban forbids that. Allow that one form? **Default:** yes, only after a 40-digit SHA in a workflow's `uses:` line, as an exception in the [comment rule](../specs/architecture/index.md#code-comments).

## References

- Spec: [Architecture](../specs/architecture/)
