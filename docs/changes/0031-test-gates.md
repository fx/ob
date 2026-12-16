# 0031: Test gates

## Summary

Make a green test run mean something: close the hole in the coverage gate, cut the suite off from the network and `.env`, remove the flaky tests, require assertions, and measure with mutation testing whether tests notice broken code.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** —

## Motivation

Measured at 446edc0:

- **The coverage gate misses unloaded files.** A new file that no test imports passes, with "83 src/ files at 100%". `coverageThreshold` in `bunfig.toml` enforces nothing, because Bun expects the plural keys `lines` and `functions` and ignores the singular keys without a word.
- **One test downloads 94 MB on every run.** `test/server.entrypoint.test.ts` starts the real server with the real model. It fails offline, and it fails when a developer's `.env` sets the embedding provider.
- **Five tests fail at random under load**, two of them in 11–21% of reruns. A required check needs them fixed first.
- **100% of lines is 82.1% of mutants.** 151 chosen behaviour changes passed nearly the whole suite, among them: search filter and limit ignored, the path lock broken for a third waiter, copy taking no locks, SIGKILL never sent, upserts of one path not serialised.
- **18 tests assert nothing**, the one named for SIGKILL included.
- **Parity is by habit.** A new REST route or error code fails no test; `create_folder` has no parity test.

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

[Architecture › Test trustworthiness](../specs/architecture/index.md#test-trustworthiness) owns the rules. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **Three PRs in order:** gate and determinism, missing tests, mutation run.
- **Each module's first mutation floor** is its score on the day the scheduled run lands.

## Design

- **Coverage:** plural threshold keys for lines and functions, the two Bun enforces, `coveragePathIgnorePatterns = ["test/**"]`, and a check in `test/check-coverage.ts` that every file under `src/` is in the report unless it transpiles to nothing. The branch check there goes, because Bun reports no branches.
- **Entrypoint test:** the child gets `--no-env-file`, an environment built from nothing, a stub `ob`, and a local HTTP stub as embedding provider.
- **Assertions:** a preload with `beforeEach(() => expect.hasAssertions())`, plus Biome `noSkippedTests`.
- **Order and time:** CI runs `--parallel --randomize` and prints the seed. The default timeout drops from 30 s to 8 s; a slower test states its own.
- **Contract test:** one table of capabilities, compared with the routes Hono holds and the tools the registry holds. A route or tool missing from the table fails, as does a capability without a parity test.

### Decisions

- **Decision:** Mutation testing runs weekly, not on pull requests.
  - **Why:** A full run takes about 70 minutes. It is a measure of the suite, not of one change.
  - **Alternatives considered:** Mutating only changed files on each pull request: worth trying once the floors are stable.
- **Decision:** Fix call order in the move operation rather than loosen its tests.
  - **Why:** `movePath` validates before it enters the move queue, so two calls can enter in the opposite order. Entering first gives arrival order, which is what the tests and the lock description expect.
- **Decision:** Property tests with fast-check for the path lock.
  - **Why:** 500 random schedules take 4 s and kill the lock mutants that the hand-written tests miss. The chunker's are in [0036](0036-chunker-completeness.md), where they fail today.

### Non-Goals

- Rewriting the 100 tests that check only that something throws.
- Bun's `--concurrent` mode: 146 failures from shared fixtures.
- Merging the duplicated test helpers beyond the ones a task touches.

## Tasks

- [x] Gate and determinism.
  - [x] Coverage keys and the missing-file check; a test plants an unloaded file and expects a failure.
  - [x] Entrypoint test without network, `.env` or `ob`.
  - [x] Flaky tests: enter the move queue first (`src/vault/paths.ts`); seed files before startup in `test/http/move-copy.test.ts`; replace the fixed sleep in `test/indexer/pipeline.test.ts` and the single wait in `test/vault/move-index.test.ts` with a condition. Proof: 300 reruns of each under load without a failure.
  - [x] One temporary-directory helper that cleans up after itself; a check that a run leaves an empty `TMPDIR` (1093 directories today).
  - [x] `--parallel --randomize`, the 8 s timeout, and the assertion preload with the 18 empty tests fixed.
- [x] Missing tests, each checked by breaking the code it covers: search filter, limit and order; three waiters on the path lock; locks taken by copy; SIGKILL after the grace period; stop during startup; upsert order per path; change of only the provider or only the model; MCP session removal; scoped status filter; partial failure reported as not indexed. Add the capability table and the `create_folder` parity test.
- [x] Mutation run: Stryker with the command runner on a weekly schedule, one floor per module in its config, a report as build artifact.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Architecture](../specs/architecture/)
