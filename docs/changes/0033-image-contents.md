# 0033: Image contents

## Summary

Install only the native libraries the image can run, selected by the lockfile, and fail the build when a foreign one is found.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** —

## Motivation

Measured at 446edc0 with the Dockerfile's own install command:

- 13 of the 15 packages the Dockerfile deletes are not installed.
- About 330 MB of binaries that cannot run in the image stay: ONNX Runtime for macOS, Windows and ARM (178 MB), its browser build (130 MB), and a musl copy of libvips (19 MB).
- The cause for the musl packages: `bun.lock` lacks the `libc` field for LanceDB and sharp, so Bun installs both variants.

The dependencies take 695 MB. The server started, wrote and searched from a tree of 260 MB.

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

[Architecture › Image build and CI](../specs/architecture/index.md#image-build-and-ci) owns that the image holds only the natives for its platform. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.** It can land before or after [0032](0032-merge-gate.md); only with 0032's smoke test does CI prove that the smaller image works.

## Design

- `bun.lock` gains the `libc` fields, which a fresh resolve writes by itself. The musl packages are then never installed and the Dockerfile's list goes.
- What remains lies inside packages that ship every platform at once, so the lockfile cannot select it: the foreign folders of `onnxruntime-node`, and `onnxruntime-web`, which the Node build of the model library does not import. The dependency stage deletes these by one rule, "everything but this platform", not by a list of names.
- A check in the same stage walks the tree for native files of another platform or libc and fails the build.

### Decisions

- **Decision:** Let a check, not a list, say whether the tree is right.
  - **Why:** The list was right once and went stale without a signal.

### Non-Goals

- Multi-platform images.
- Changing the base image, or upgrading its system packages at build time.

## Tasks

- [x] `libc` fields in `bun.lock`, without moving any version; replace the list in the Dockerfile; add the foreign-native check; add `.dockerignore` (everything but the files the Dockerfile copies).
  - [x] Test for the check: a planted macOS library and a planted musl library fail it.
  - [x] Before merging, start the built image, write a note and find it by search with the real model. Record the size before and after in the pull request.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Architecture](../specs/architecture/)
