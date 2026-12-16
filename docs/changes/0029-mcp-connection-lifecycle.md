# 0029: MCP connection lifecycle

## Summary

Keep MCP event streams open while they are quiet, end abandoned sessions, and let the process shut down cleanly while clients are connected.

**Spec:** [MCP Server](../specs/mcp-server/)
**Status:** complete
**Depends On:** —

## Motivation

Reproduced at 446edc0 on a real listener:

- `GET /mcp` is cut after about 12 seconds. The listener's idle timeout is the runtime default of 10 seconds and the SDK's keep-alive is 15.
- With one stream open, SIGTERM waits the full 10 seconds and the process exits 1, so every deploy with a connected client looks like a crash.
- Sessions never expire. 8000 abandoned ones held about 166 MB.

Existing tests call the app directly or stub the listener, so none can see the first two.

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

[MCP Server › Session lifetime](../specs/mcp-server/index.md#session-lifetime) and [Transport](../specs/mcp-server/index.md#transport) own the stream, expiry, cap and shutdown rules. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**
- **The numbers are fixed, not configurable:** 24 hours and 1000 sessions.

## Design

- `startServer` sets an idle timeout of 60 seconds, above the 15-second keep-alive. A test asserts the relation between the two constants.
- `buildMcpRoutes` returns its routes and a `close()` that ends every session. Shutdown calls it before it stops the listener.
- A session records its last request and counts running requests and open streams. A timer looks for expired sessions; it does not keep the process alive.

### Decisions

- **Decision:** Raise the idle timeout for the whole listener rather than per request.
  - **Why:** 60 seconds was tested and the stream survived. Other routes answer long before it.
- **Decision:** 24 hours and 1000 sessions.
  - **Why:** Agents leave a session idle overnight and come back, and a client that gets the unknown-session answer starts a new one by protocol. 1000 sessions are about 20 MB.
- **Decision:** Close sessions first, then the listener.
  - **Why:** Stopping the listener by force also ends the streams (tested, 2 ms), but cuts REST writes that are still running.

### Non-Goals

- Resuming a stream after a disconnect.
- Making the limits configurable.
- The missing response to a cancelled tool call, which is the SDK's behaviour with one-shot JSON answers.

## Tasks

- [x] Idle timeout, session expiry and cap, `close()`, and the shutdown order.
  - [x] Real-listener test with both intervals shortened: a quiet stream outlives several idle periods; with the stream open, shutdown resolves well inside its budget and the process exits 0.
  - [x] Shutdown with a REST write in flight lets the write finish.
  - [x] Fake-clock tests: expiry after 24 hours, no expiry while a stream is open or a call runs, eviction of the longest idle at the cap, refusal with 503 when all are busy, and nothing retained after a session ends for each reason.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [MCP Server](../specs/mcp-server/)
