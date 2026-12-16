# 0043: Documentation parity

## Summary

Test the documents against the code, and correct the README, CONTRIBUTING and `.env.example`, which the spec corrections of this series could not touch.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** 0028, 0031, 0032

## Motivation

The baseline review compared every spec with the code and found 47 mismatches. 36 of them were stale text, and one told the reader to reintroduce a fixed bug. The specs are now corrected, but nothing keeps them so. With the code comments gone they are the only place where the reasons are written down.

Prototypes of four such tests ran in 2.2 s and found three real mismatches (`/metrics`, `created` in the edit responses, the default model in `.env.example`).

Still wrong outside `docs/`:

- `.env.example` sets `EMBEDDING_MODEL`, so switching the provider to OpenAI asks it for a model it does not have.
- README says the model downloads on the first request; it downloads before the port opens.
- CONTRIBUTING and README say the project is before 1.0; it is at 1.5.0. CONTRIBUTING also promises changelog sections that are not configured.
- Nothing says that `OPENAI_BASE_URL` must not end in `/v1`, or that `SUDO=` runs the Makefile's Docker targets, and `OB_DOCKER_SUDO=""` the Docker smoke test in `test/docker.test.ts`, without `sudo`.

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

[Architecture › Documentation checks](../specs/architecture/index.md#documentation-checks) owns which facts are compared. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**

## Design

| Test | Reads | Compares with |
|---|---|---|
| `test/docs/env.test.ts` | the environment tables, README, `.env.example` | the names `loadConfig` reads, and its result with each documented default |
| `test/docs/rest.test.ts` | route headings, the code-and-status table | the routes Hono holds, the table in `src/http/errors.ts` |
| `test/docs/mcp.test.ts` | the tool table | each tool's input schema, hints, and a live result's keys |
| `test/docs/responses.test.ts` | – | live bodies against the response schemas, parsed strictly |
| `test/docs/index.test.ts` | `docs/index.yml`, `docs/index.md` | the files, and each change's status and open tasks |
| lychee, offline | every link and anchor | the files |

### Decisions

- **Decision:** Parse the documents as they are.
  - **Why:** Generated documents would need a second source and lose the prose around the facts.
  - **Alternatives considered:** Generating an OpenAPI file: useful for clients, but it would not check the specs.

### Non-Goals

- Checking prose, style or spelling. markdownlint gave 204 hits, none of them an error.
- Tests for code samples in documents.

## Tasks

- [x] The five tests, run by `check:static` from [0032](0032-merge-gate.md) as well as by `test:cov`, so the `static` job runs them on a docs-only pull request; lychee joins `check:static` too. Where a table cannot be parsed, change the table, not the parser.
  - [x] Each test also runs on a copy of its document with one planted error and must fail.
  - [x] Correct `.env.example`, README and CONTRIBUTING as listed above.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Architecture](../specs/architecture/)
