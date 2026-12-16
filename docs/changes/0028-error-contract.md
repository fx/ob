# 0028: Error contract

## Summary

Make every error response follow the spec: one status per code checked by the compiler, no internal text or absolute path in any body, `requestId` on every 5xx, body limits answered in the envelope, and one unreadable file no longer failing a whole listing.

**Spec:** [REST API](../specs/rest-api/), [MCP Server](../specs/mcp-server/)
**Status:** complete
**Depends On:** 0027

## Motivation

Reproduced at 446edc0:

- MCP `resources/read` and `resources/list` return Node's own message, with the absolute path, to scoped sessions too. The MCP spec allowed it and the REST spec forbade it.
- `502 embedder_failed` has no `requestId`, and both adapters pass the provider's response body to the client.
- A scoped session sees an absolute path in `watchdog.logPath`.
- One file without read permission makes `GET /paths`, grep and `resources/list` fail with 500.
- A REST body over 128 MiB gets an empty 413 from the runtime, outside the envelope.
- A new error code with no HTTP status passes the type check and every test, and REST then answers 500 while MCP reports the code.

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

[REST API › Error model](../specs/rest-api/index.md#error-model) owns the code-to-status table, what a body may contain, and the limits; [`GET /paths`](../specs/rest-api/index.md#get-v1vaultsslugpaths) owns unreadable entries; [MCP Server › Resource surface](../specs/mcp-server/index.md#resource-surface) and [Session scoping](../specs/mcp-server/index.md#session-scoping) own the MCP side. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**
- **`payload_too_large` joins the closed code set.** It is additive; no existing code or status changes except the 500s that become 4xx through [0027](0027-single-write-path.md).

## Design

- `src/http/errors.ts` maps through one table typed as a record over `ErrorCode`, so a code without a status does not compile. The one exception in the spec's table, `406` for a refused JSON read, is set by that route, not by the table. `EmbedderError` and `PdfExtractionError` join the core error classes and need no special branch.
- One function turns any unexpected error into the fixed message and the log entry; both adapters and the resource handler use it.
- The REST limit is enforced by middleware that also counts bodies without a declared length. The runtime's own limit is lifted to the largest value it accepts, so every body, whatever it declares, reaches the middleware: the runtime refuses a body over its limit itself, with an empty `413` and no envelope. Bun 1.4.4 was measured to pass a 300 MiB declaration through to the handler with the limit at `Number.MAX_SAFE_INTEGER`, and to refuse it before the handler at its default.
- The scoped status wrapper in `src/mcp/scope.ts` clears `logPath`.
- The walk in `src/vault/paths.ts` and the one in `src/vault/grepWorker.ts` skip what they cannot read; the link rewriter asks for the strict behaviour it has today.

### Decisions

- **Decision:** Keep two body limits, 128 MiB for REST and 4 MiB for MCP, and write them down.
  - **Why:** REST carries attachments as raw bytes; MCP carries JSON that is held in memory and parsed. Both are today's defaults, so no caller is affected.
  - **Alternatives considered:** One shared limit: either blocks attachments or lets an MCP client send 128 MiB of JSON.
- **Decision:** Skip unreadable entries and log them.
  - **Why:** A listing that fails entirely is worse than one that misses a file the server cannot serve anyway, and the log says which.

### Non-Goals

- Telling the client which entries a listing skipped.
- Rate limits on requests.

## Tasks

- [x] Implement the table, the fixed messages, `requestId` on 502, `payload_too_large`, `logPath`, and skipping unreadable entries.
  - [x] Query input: an invented `cursor` is `invalid_query`; `limit` is parsed by one schema on `/paths` and `/tags`; search with an empty `filter.pathPrefix` works in a scoped session as it does unscoped.
  - [x] Contract test over both adapters: every operation against a folder, a file used as a parent, a missing path, a 300-byte name, an unreadable file and an unreadable folder. No client mistake gives a 5xx, and no body contains the data directory or the scope prefix. Permission cases are skipped for uid 0 only.
  - [x] Provider error bodies: a marker string in a mocked 400 and 500 from the embedding provider reaches the log and no client.
  - [x] Limits: one byte over on REST, with and without `Content-Length`, and on MCP. On REST also a body declared larger than the runtime's default limit, with and without `Content-Length`, gets the envelope.
  - [x] Listing, grep and `resources/list` with one unreadable file return everything else; a move in that vault still fails before it publishes.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## Open Questions

- [ ] ob has no authentication and relies on a private network, but a web page opened by someone on that network can reach it: a cross-site `POST` with `text/plain` to `:append`, and an MCP `initialize` with a foreign `Origin`, both returned 200. Should ob refuse requests that carry a foreign `Origin`? **Default:** yes, in a change of its own with an allow-list variable, because it can break browser clients that work today.

## References

- Spec: [REST API](../specs/rest-api/), [MCP Server](../specs/mcp-server/)
