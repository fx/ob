# 0037: Process lifecycle

## Summary

Make starting, restarting and stopping `ob` children dependable: no hung command blocks other vaults or shutdown, no child is left behind, and one killed child no longer marks the server unhealthy.

**Spec:** [Obsidian Sync](../specs/obsidian-sync/), [Architecture](../specs/architecture/), [Vault Indexer](../specs/vault-indexer/)
**Status:** complete
**Depends On:** 0029

## Motivation

Reproduced at 446edc0, with a scripted `ob`:

- **A hung setup command blocks everything after it.** With `sync-status` hanging for vault b, vault c never starts. Shutdown waits for it too, and the healthy child of vault a gets no signal.
- **SIGTERM during startup leaves a child running.** The handlers are installed after the model has loaded, so the process dies and its `ob sync` goes on.
- **One SIGKILL makes `/healthz` fail in 3 seconds.** The CLI's lock is held for 5 s after the kill. The restarts at 1 s and 3 s run into it, which makes three failures, and the orchestrator may restart the whole server.
- **A clock correction kills healthy children**, because staleness is measured with the wall clock.
- **A failed setup does not say why.** Its output is thrown away.
- **The indexer takes 10 s to stop** while its watcher is still starting, and then leaves the store open.
- Two rarer ones: a grandchild that keeps the pipe open leaves a dead vault `running`, and a read error on a child's output ends the server.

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

[Obsidian Sync](../specs/obsidian-sync/index.md#sync-supervision) owns supervision, time limits, the lock delay and child output; [Architecture](../specs/architecture/index.md) the stop during startup; [Vault Indexer › Startup and shutdown](../specs/vault-indexer/index.md#startup-and-shutdown) the prompt stop of the indexer. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **Two PRs:** stopping and time limits; then restarts and child output.
- **Answers the backlog item** "Investigate the stale sync lock after a SIGKILL" in [`docs/tasks.md`](../tasks.md), which can be closed when this lands.

## Design

- **One stop signal.** The supervisor has one abort signal, given to every one-shot command, backoff sleep and child. `stop()` fires it first and waits afterwards.
- **One-shot commands** share one runner with the time limit, line forwarding, and SIGTERM then SIGKILL. The three copies in `status.ts`, `setup.ts` and `syncconfig.ts` go.
- **Signal handlers** are installed before the supervisor starts. A signal during startup aborts it and takes the failed-start cleanup path, with exit code 0.
- **Elapsed time** comes from `performance.now()`; the timestamps shown in the status stay wall clock.
- **Exit** is the process's exit; the pipes get one more second to drain.
- **Indexer:** `stop()` settles the watcher's ready promise and ends a running scan after the file in progress.

### Decisions

- **Decision:** Test with a scripted `ob` in a real process, beside the in-memory one.
  - **Why:** The in-memory spawner cannot show pipes, locks or orphans, which is why these bugs passed 100% coverage.
- **Decision:** Wait 6 seconds after a SIGKILL.
  - **Why:** The lock expires 5 s after its last touch (read in version 0.0.8). Waiting costs nothing, while deleting another tool's lock could damage a vault.
- **Decision:** Limit one-shot commands to 2 minutes.
  - **Why:** They make a few requests each. A limit that is too long only delays the vaults behind.

### Non-Goals

- Setting up vaults in parallel.
- Passing the vault password other than as an argument; the CLI offers only that or a prompt.

## Tasks

- [x] Stop and limits: the abort signal, the one-shot runner, early signal handlers, the indexer's stop.
  - [x] Scripted `ob` in `test/helpers/` with modes: hang, ignore SIGTERM, write to stderr, hold a lock, keep a grandchild, exit with a code.
  - [x] `sync-status` hangs for the second of three vaults: the third starts after the limit (shortened), and stop during the hang ends every child inside its budget.
  - [x] SIGTERM while the embedder loads: exit code 0, no child left, no port opened.
  - [x] `stop()` before the watcher is ready resolves at once and closes the store.
- [x] Restarts and output: the lock delay, elapsed time, exit and output errors, forwarded setup output, and one warning instead of one per poll for several matching sync directories.
  - [x] A child killed with SIGKILL while the script holds a lock like the CLI's leaves `consecutiveFailures` at 1 and `/healthz` at 200.
  - [x] The wall clock jumps an hour both ways: no kill.
  - [x] A setup that writes a reason to stderr and exits 2: the reason is in the log with the vault's name, and a password passed to it is not.
  - [x] ast-grep rule: no `Date.now` in `src/obsidian/` outside the status timestamps (1 hit today, real).
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Obsidian Sync](../specs/obsidian-sync/), [Architecture](../specs/architecture/), [Vault Indexer](../specs/vault-indexer/)
