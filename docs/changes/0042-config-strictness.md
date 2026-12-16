# 0042: Configuration strictness

## Summary

Reject configuration mistakes by name, keep secrets out of messages and child environments, and start with a read-only token mount.

**Spec:** [Architecture](../specs/architecture/), [Obsidian Sync](../specs/obsidian-sync/)
**Status:** complete
**Depends On:** —

## Motivation

Reproduced at 446edc0:

- **A password can be printed in the startup error.** An unquoted value in `VAULTS_JSON` gives `Unexpected identifier "hunter2secret"`.
- **Typos are ignored.** `e2eePasword` is dropped, so the vault is set up without its password. A misspelt `OB_SYNC_*` name leaves the default in place.
- **Empty values are taken literally.** `DATA_DIR=` puts the data in a relative folder, and `EMBEDDING_MODEL=` asks for a model without a name.
- **Every `ob` child gets `VAULTS_JSON`**, with the passwords of all vaults, and the OpenAI key.
- **A token on a read-only mount stops startup**, because its mode cannot be changed, even when it is already right.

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

[Architecture › Configuration](../specs/architecture/index.md#configuration) owns mistakes, empty values and secrets in messages; [Obsidian Sync](../specs/obsidian-sync/index.md) the [token's mode](../specs/obsidian-sync/index.md#credential-bootstrap) and [child environments](../specs/obsidian-sync/index.md#process-spawning). Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **One PR.**
- **It can stop a deployment that starts today:** one with an unknown key in `VAULTS_JSON`. The release notes say so, and the error names the key.

## Design

- `VAULTS_JSON` is read with a strict schema. On a syntax error the message gives the position, not the parser's text.
- Empty values are removed once, before anything reads the environment, except those of the six sync-config variables, which are passed on empty.
- The spawn helper removes the two variables. The token bootstrap changes a mode only when it is wrong, and warns if it cannot.
- The logger survives what it cannot serialise: a `BigInt` or a cycle is written as text, an `Error` with its message.

### Decisions

- **Decision:** Fail on an unknown key, but only warn on an unknown variable.
  - **Why:** The JSON is ob's alone. The environment is shared, and a variable left from an older version should not stop an upgrade.

### Non-Goals

- Reading secrets from files.
- The password in the arguments of `ob sync-setup`.

## Tasks

- [x] Implement all of the above in `src/config/`, `src/obsidian/bootstrap.ts`, `src/obsidian/spawn.ts` and `src/log.ts`.
  - [x] Secret test: for every way to break `VAULTS_JSON` around a marker password (unquoted, unterminated, bad escape, wrong type, the value of an unknown key), the marker is in no output; the unknown key's name is.
  - [x] Empty value for every variable gives the same configuration as leaving it out, except the six sync-config ones.
  - [x] The environment of a scripted `ob` has neither variable.
  - [x] A read-only token with mode `0600` starts silently, with `0644` it starts with one warning.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Architecture](../specs/architecture/), [Obsidian Sync](../specs/obsidian-sync/)
