# Architecture

## Overview

`ob` is a single-process Bun server packaged as a single Docker image. Inside that one process it (a) supervises the official `obsidian-headless` CLI to keep one or more Obsidian vaults bidirectionally synced to local disk, (b) embeds and indexes the on-disk vault into an in-process LanceDB store, and (c) exposes both a REST API and a Streamable HTTP/SSE MCP server so an LLM agent can CRUD documents and search them by natural language.

This spec covers project-level concerns only: runtime, layout, build, container topology, configuration surface, and the standing testing/lint conventions every other spec inherits. Feature behavior lives in the feature specs listed below.

## Background

- The system is implemented, and the specs are normative: they describe what it does. A rule the code does not meet yet is marked **Planned** with a link to the change that delivers it, and that change removes the marker.
- Related specs:
  - [Obsidian Sync](../obsidian-sync/) — supervising `ob` and the on-disk vault layout
  - [Vault Indexer](../vault-indexer/) — chokidar → chunker → LanceDB pipeline
  - [REST API](../rest-api/) — HTTP CRUD + search surface
  - [MCP Server](../mcp-server/) — MCP HTTP/SSE transport mirroring REST

## Requirements

### Single-Process Topology

- The container MUST run exactly one long-lived Bun process.
- That process MUST be the only owner of the HTTP listener, the LanceDB connections, the chokidar watchers, and every spawned `ob` child process.
- The container MUST NOT use a process supervisor (`s6`, `supervisord`, `runit`). Child-process supervision MUST be implemented in TypeScript inside the Bun process.
- `tini` MAY be used as PID 1 only as a thin signal/zombie reaper that `exec`s the Bun process; it MUST NOT be configured to launch any other service.

#### Scenario: Container start-up

- **GIVEN** a container started with `OBSIDIAN_AUTH_TOKEN` and `VAULTS_JSON` set
- **WHEN** the container starts
- **THEN** exactly one Bun process is visible to the host
- **AND** any `ob` child processes appear as descendants of that Bun process

#### Scenario: SIGTERM

- **GIVEN** the running container
- **WHEN** the orchestrator sends SIGTERM to PID 1
- **THEN** the Bun process stops accepting new HTTP requests within 1s
- **AND** sends SIGTERM to every spawned `ob` child
- **AND** flushes/closes all LanceDB tables
- **AND** exits with code 0 within 10s

#### Scenario: SIGTERM during startup

- **GIVEN** a process that has started its `ob` children and is still loading the embedding model
- **WHEN** it receives SIGTERM
- **THEN** it ends every child, opens no port, and exits with code 0 within 10s
- **AND** what it waits for during that stop is bounded by a 9-second startup stop budget counted from the signal, so the exit itself also falls inside the 10s

### Runtime & Language

- The implementation language MUST be TypeScript with `"strict": true` and `"noUncheckedIndexedAccess": true`.
- The runtime MUST be Bun, pinned to one exact version (see [Image build and CI](#image-build-and-ci)). Source files MUST run directly under Bun without a separate transpile step in development.
- `obsidian-headless` MUST be installed via `npm install -g obsidian-headless` against an embedded Node 22 toolchain in the same image, because the upstream CLI is published for Node and is not guaranteed to run under Bun.
- If a chosen npm dependency is incompatible with Bun, the project MUST replace the dependency rather than introduce a second long-lived runtime in the container.

### Configuration

All runtime configuration MUST come from environment variables. The container MUST NOT read config files baked into the image. Required and optional variables:

| Variable | Required | Description |
|---|---|---|
| `OBSIDIAN_AUTH_TOKEN` | yes | Token written, without surrounding whitespace, to `${XDG_CONFIG_HOME:-${HOME:-/home/ob}/.config}/obsidian-headless/auth_token` at startup when the file is missing or holds another value. |
| `VAULTS_JSON` | yes | JSON array of vault objects: `[{"name":"v","slug":"v","e2eePassword":"..."}]`. `slug` MUST default to `name` lower-cased and kebab-cased. `e2eePassword` is OPTIONAL. |
| `DATA_DIR` | no | Root directory for vaults, LanceDB store, and model cache. Default `/data`. |
| `HTTP_PORT` | no | HTTP listener port. Default `3000`. |
| `HTTP_HOST` | no | Bind host. Default `0.0.0.0`. |
| `EMBEDDING_PROVIDER` | no | `transformers` (default) or `openai`. |
| `EMBEDDING_MODEL` | no | Provider-specific model id. Default `Xenova/all-MiniLM-L6-v2` (384-dim) for `transformers`, `text-embedding-3-small` for `openai`. |
| `OPENAI_API_KEY` | when provider=openai | API key. |
| `OPENAI_BASE_URL` | no | Override OpenAI base URL (for compatible endpoints), without a trailing `/v1`: ob appends `/v1/embeddings`. |
| `LOG_LEVEL` | no | `trace` `debug` `info` `warn` `error`. Default `info`. |
| `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD` | no | Consecutive failed sync attempts on any one vault at which `GET /healthz` returns 503. Default `3`; `0` takes sync out of liveness. Owned by the [Obsidian Sync](../obsidian-sync/index.md#restart-ceilings-and-liveness) spec; the `/healthz` rule itself by [REST API › Health endpoints](../rest-api/index.md#health-endpoints). Validated at startup; an invalid value exits 78. |
| `OB_SYNC_*` | no | The sync-behavior family, owned by the [Obsidian Sync](../obsidian-sync/) spec: `ob sync-config` flags (see [Sync configuration bootstrap](../obsidian-sync/index.md#sync-configuration-bootstrap)) and the sync-log watchdog knobs `OB_SYNC_STALL_TIMEOUT_SECONDS` / `OB_SYNC_STALL_POLL_SECONDS` / `OB_SYNC_LOG_TAIL` (see [Sync stall watchdog](../obsidian-sync/index.md#sync-stall-watchdog)), and the opt-in restart ceilings `OB_SYNC_MAX_CRASHES` / `OB_SYNC_MAX_STALL_KILLS` (see [Restart ceilings and liveness](../obsidian-sync/index.md#restart-ceilings-and-liveness)). Every member is optional and every member is validated at startup, before any `ob` child is spawned; an invalid value exits 78. |

- A configuration mistake MUST be reported, never guessed around: a vault object in `VAULTS_JSON` with a key that is not defined fails startup naming the key, and an environment variable with the prefix `OB_SYNC_` that ob does not know is logged as a warning at startup.
- An empty value counts as unset for every variable except the six sync-config ones, where it is passed on.
- No startup message or log line may contain an `e2eePassword` from `VAULTS_JSON`, or any part of `OBSIDIAN_AUTH_TOKEN` or `OPENAI_API_KEY`. Of `VAULTS_JSON` a message may quote only key names, array positions and vault names and slugs, and never the text around a syntax error.
- Missing `VAULTS_JSON` MUST cause the process to exit non-zero before opening any port.
- Missing `OBSIDIAN_AUTH_TOKEN` MUST cause the process to exit non-zero **only when** no `auth_token` file is present at `${XDG_CONFIG_HOME:-${HOME:-/home/ob}/.config}/obsidian-headless/auth_token`. A pre-existing token file (e.g. mounted volume) is an acceptable substitute, per [Obsidian Sync › Auth-token bootstrap](../obsidian-sync/index.md#credential-bootstrap).
- Invalid `VAULTS_JSON` (not a non-empty array of `{name: string}` objects) MUST cause the process to exit non-zero with an actionable message naming the offending field.

#### Scenario: Auth token bootstrap

- **GIVEN** the container starts and `${XDG_CONFIG_HOME}/obsidian-headless/auth_token` does not exist
- **WHEN** `OBSIDIAN_AUTH_TOKEN` is set
- **THEN** the process writes the token to that path with mode `0600` before spawning any `ob` child
- **AND** subsequent `ob sync` calls inherit the credential without prompting

#### Scenario: Auth token already present

- **GIVEN** the container starts and the auth_token file already exists (e.g. mounted volume)
- **WHEN** `OBSIDIAN_AUTH_TOKEN` is also set with a different value
- **THEN** the env var wins — the file is overwritten with the env value, mode `0600`

### Directory Layout (in-container)

- `/data/vaults/<slug>/` — synced vault working tree owned by `ob sync`.
- `/data/lancedb/` — LanceDB store directory. One table per vault, named by slug.
- `/data/models/` — Transformers.js model cache (when provider is `transformers`).
- `/home/ob/.config/obsidian-headless/auth_token` — credential file. This is the concrete in-container resolution of the XDG base defined below, with neither `XDG_CONFIG_HOME` nor `HOME` set; it is deliberately not written as the expression, per the exemption stated there.

The XDG config base is `${XDG_CONFIG_HOME:-${HOME:-/home/ob}/.config}`. `XDG_CONFIG_HOME` wins when set to a non-empty value; otherwise `HOME` is used with `/.config` appended; `/home/ob` is the last resort when neither is set. A variable that is empty or holds only whitespace counts as unset, so it can never resolve the base to a path relative to the working directory.

A normative statement that names the base **as a path expression** — one that must hold across environments — MUST use exactly that expression. All three layers are load-bearing there and none may be dropped for brevity. The two abbreviations to reject, quoted here deliberately as counter-examples and not as usage: `${XDG_CONFIG_HOME:-/home/ob/.config}` loses the `HOME` layer, and `${XDG_CONFIG_HOME:-$HOME/.config}` loses the container default. Anything sweeping this corpus for non-canonical forms will match those two strings on this line; they are the definition of what is wrong, not an instance of it.

A **concrete resolved path is correct, and MUST NOT be rewritten into the expression**, wherever the surrounding context fixes `HOME` and `XDG_CONFIG_HOME` — the in-container directory listing above, a scenario whose GIVEN pins the container environment, a quoted production log path, and a verbatim error string operators grep for. Canonicalizing those would make them wrong: an error message must match the text the code actually emits, and a directory listing describes one filesystem rather than every possible one. Everything the supervisor keeps under that base — the credential file and the per-vault `obsidian-headless/sync/` tree the [stall watchdog](../obsidian-sync/index.md#sync-activity-log) reads — MUST resolve it identically. Two components disagreeing about the base is not a cosmetic difference: the watchdog would search a tree the credential bootstrap never wrote to, never resolve a log, and sit dormant on exactly the machines where `HOME` is set and differs from `/home/ob`.

The container MUST run as a non-root user (uid `1000`, name `ob`) that owns `/data` and `/home/ob`.

### Project Layout (source tree)

```text
src/
  config/         # env parsing, Vault config types
  obsidian/       # ob child-process supervisor, sync lifecycle
  indexer/        # chokidar watcher, chunker, embedder, LanceDB writer
  embeddings/     # provider abstraction (transformers, openai)
  vault/          # SHARED CORE: file CRUD service (any file type), search wrapper, vault status, path/contentType helpers — used by both REST and MCP
  frontmatter.ts  # SHARED CORE: the one frontmatter parser and serializer (see REST API › Frontmatter)
  errors.ts       # SHARED CORE: typed error classes (one per closed-set error code) used by both adapters
  schemas/        # SHARED CORE: Zod input/output schemas reused by REST body parsing and MCP tool inputs
  http/           # ADAPTER: Hono routes, content-type negotiation, error→HTTP-status mapping
  mcp/            # ADAPTER: MCP server, tool registration, Streamable HTTP transport, error→isError mapping
  server.ts       # entrypoint: load config, wire everything, listen
test/             # bun test specs mirroring src/ structure
docs/             # this folder (specs + changes)
site/             # standalone static landing site for ob.fx.gd — own package + lockfile, never in the image (see Landing Site spec)
Dockerfile
.dockerignore     # everything but the files the Dockerfile copies
biome.json
.oxlintrc.json    # oxlint's type-aware rules (see Testing & Lint)
knip.json         # knip's entry files and what it may not report (see Testing & Lint)
sgconfig.yml      # ast-grep project file: runs every rule under rules/ (see Testing & Lint)
rules/            # one ast-grep rule file per rule, each naming the paths it covers
  no-comments.yml   # the comment ban (see Code Comments)
  literal-replacement.yml  # replace/replaceAll take a string literal or a function (see Testing & Lint)
  no-undefined-cast.yml  # no undefined cast through unknown (see Testing & Lint)
  vault-fs.yml      # src/vault reaches the filesystem only through its guard (see Testing & Lint)
  fetch-signal.yml  # every fetch in src/ passes a signal (see Testing & Lint)
  no-wall-clock.yml  # no Date.now in src/obsidian/ (see Testing & Lint)
  no-fixed-sleep.yml  # a test waits for a condition, not a time (see Test trustworthiness)
  no-raw-tempdir.yml  # a test makes temporary directories only with tempDir (see Test trustworthiness)
tsconfig.json
package.json
mise.toml         # every tool version, installed locally and in CI (see Image build and CI)
.github/zizmor.yml  # zizmor's action pinning policy (see Image build and CI)
.env.example
```

- Production source MUST live under `src/`. Tests MUST live under `test/` mirroring the `src/` layout.
- New top-level directories MUST NOT be added without a change document amending this spec.

The repo-owned coverage gate script, `test/check-coverage.ts`, lives under `test/` for that reason, named without `.test.ts` so `bun test` does not collect it.

The image's native check, `test/check-natives.ts`, lives there for the same reason, and the `Dockerfile` copies it into the dependency stage (see [Image build and CI](#image-build-and-ci)).

### Shared Service Core

REST and MCP MUST be two interfaces to the same functionality, not two implementations of the same functionality. Concretely:

- All vault behavior — file list/read/write/patch/append/delete, search, vault status — MUST live in `src/vault/` and `src/indexer/`. Adapter code under `src/http/` and `src/mcp/` MUST NOT contain any of this logic.
- An adapter handler is a "thin adapter" if its body is restricted to: (1) parse and validate input via a shared schema, (2) call exactly one core service function, (3) translate the result and any thrown typed error into the adapter's response envelope. Anything beyond this — branching on file type, computing hashes, walking directories, formatting frontmatter, applying edits — MUST live in the core.
- Typed error classes MUST live in `src/errors.ts`. Each has a single canonical `code` from the closed set in [REST API › Error model](../rest-api/index.md#error-model). Both adapters MUST translate the same error class to the same `code`; only the transport envelope differs (HTTP status vs. MCP `isError` payload).
- Input validation schemas MUST live in `src/schemas/` (Zod). REST handlers parse request bodies and query params with these schemas; MCP tool registrations derive `inputSchema` from the same Zod schemas (via Zod's native `z.toJSONSchema()`). A field MUST NOT be defined twice.
- Adding a capability MUST be a one-place edit: a new function in `src/vault/`, a new schema in `src/schemas/`, a new error class if needed, then a thin adapter binding in each of `src/http/` and `src/mcp/`. A capability that exists in only one of the two adapters is a defect.
- The dependency direction MUST hold: `schemas`, `errors` and `config` import nothing from other `src/` folders; the core (`vault`, `indexer`, `embeddings`, `obsidian`) never imports an adapter; `http` may import `mcp`, because it mounts it, and never the reverse. Import cycles between modules are not allowed, type-only ones included.

#### Scenario: Adding a new file operation

- **GIVEN** a hypothetical "stat" capability
- **WHEN** it is implemented
- **THEN** the change adds one core function under `src/vault/`, its schemas under `src/schemas/`, and (if needed) an error class to `src/errors.ts`
- **AND** `src/http/` gains a route and `src/mcp/tools/` a tool, each only parse → call → respond
- **AND** a parity test covers both

### Build & Container

- The Docker image MUST be a single multi-stage build producing one runnable image: one stage installs `obsidian-headless` with the Node 22 toolchain, one installs the Bun production dependencies from the lockfile, and the final stage, based on the pinned Bun image, holds the Bun runtime, the Node 22 binary, the global `ob` binary, the app source, and `tini` as PID 1.
- The image MUST `EXPOSE 3000` and define `HEALTHCHECK` against `GET /healthz`.
- The image MUST NOT bake any secrets.
- The runtime stage's apt packages (`tini`, `curl`, `ca-certificates`) MUST be installed unpinned. Debian removes superseded versions from the archive on every point release, so an exact `=<version>` pin turns into `E: Version '...' was not found` and breaks every build — including unrelated PRs — until someone hand-edits the string. apt-level reproducibility is deliberately traded for build resilience; image reproducibility instead rests on the base images, which MUST be pinned by exact version and multi-arch index digest written out in each `FROM` line (`node:<version>-bookworm-slim@sha256:…`, `oven/bun:<version>@sha256:…`), so Dependabot can read and refresh them, and on the `OBSIDIAN_HEADLESS_VERSION` build ARG, which MUST stay pinned to an exact version.
- Hadolint's DL3008 ("pin versions in apt get install") MUST therefore be suppressed narrowly, via a bare `# hadolint ignore=DL3008` directive line on the affected instruction. It MUST NOT be disabled repo-wide. The directive carries no reason and no comment sits beside it (see [Code Comments](#code-comments)); the reason is the bullet above. hadolint 2.12 (the version CI installs) does not parse a reason on the directive line anyway.

### Testing & Lint

- Unit and integration tests MUST be written with `bun test` (no Jest, no Vitest).
- Coverage MUST be measured by `bun test --coverage`, and CI fails unless every file under `src/` has 100% line coverage and 100% function coverage, each file on its own and not only in total. `bunfig.toml` sets Bun's threshold for lines and functions, the two measures Bun enforces, and `test/check-coverage.ts` checks each `src/` file in the lcov report and fails on one that is missing from it because no test loads it. Branch coverage is not a gate: Bun's coverage records no branches, so there is nothing to enforce, and whether a test notices a broken branch is what the mutation floor measures (see [Test trustworthiness](#test-trustworthiness)). New code without tests is a defect. Only `src/` is measured: `bunfig.toml` leaves every file under `test/` out of the coverage report, so test support code (helpers, fakes, the reference copy of a replaced algorithm) is neither gated nor uploaded to Codecov, and the coverage check's list of files that must be loaded is drawn from `src/` alone.
- Bun's `mock.restore()` does not undo a module mock, so a test that mocks a module lives in its own file and restores the real exports when it finishes.
- Three tests are opt-in and skipped by default: the Docker image test with `DOCKER_E2E=1` (see the [README](../../../README.md#docker-e2e-test)), the end-to-end Transformers.js test with `INDEXER_E2E=1`, and the `ob` smoke test when `OB_BIN` is set or `ob` is on `PATH`.
- Network calls to Obsidian's servers and to OpenAI MUST be mocked in unit tests. LanceDB MUST be exercised with a real store in its own temporary directory — it is embedded, so isolation is cheap.
- The `ob` binary MUST be exercised in at least one integration test per top-level change (a smoke test that runs `ob --help` and asserts exit 0). Tests MUST NOT call `ob login`, `ob sync-setup`, or `ob sync` against real Obsidian servers.
- Biome MUST be the only formatter, and the linter for every rule that needs only syntax or imports, except the dependency direction and the package restrictions, which `test/check-imports.ts` checks on resolved paths. oxlint, with `oxlint-tsgolint`, is the one type-aware linter beside it and runs only rules that need types (see [Static checks](#static-checks)). ast-grep is used only for rules specific to this repository, today the comment ban (see [Code Comments](#code-comments)), the literal replacement rule, the undefined cast rule, the vault filesystem rule, the fetch signal rule, the wall clock rule, and the fixed sleep and temporary directory rules (see [Test trustworthiness](#test-trustworthiness)); hadolint lints the `Dockerfile`. `bun run lint` is the one lint script: it runs `biome check --error-on-warnings`, `oxlint --type-aware --deny-warnings` over `src/` and `test/`, `knip`, the import check (`bun run lint:imports`), every ast-grep rule (`bun run lint:rules`), the comment ban with its `git grep` checks (`bun run lint:comments`) and hadolint, and any one failing fails CI (see [Merge gate](#merge-gate)). No tool has a warning level that passes: Biome and oxlint fail on a warning. `biome.json` MUST extend `recommended`, keep `noExplicitAny` an error, turn `complexity/noUselessConstructor` off, and ignore: `node_modules/`, `dist/`, `data/`, `coverage/`, `*.md`, and lockfiles. It checks `site/src/` and `site/vite.config.ts` with the same rules, the size limits aside, which are measured in `src/` only, and turns on the CSS parser's `tailwindDirectives`, because the site's stylesheet uses Tailwind's `@source`. Biome reads the site from the root without its dependencies, so it needs no GitHub Packages token; oxlint does not cover `site/`, because its type-aware rules need the types only the site's install brings. `site/tsconfig.json` sets every strict flag the root `tsconfig.json` sets, which `test/site/strictness.test.ts` checks (see [Landing Site › Architecture](../landing-site/index.md#architecture)).
- TypeScript MUST be type-checked in CI via `tsc --noEmit`. A failing type-check fails CI (see [Merge gate](#merge-gate)).
- A lint or type error MUST be fixed in the code, or settled for the whole repo by a rule setting in `biome.json` whose reason is recorded in this section. Inline suppressions (`biome-ignore`, `@ts-expect-error`, `@ts-ignore`, `eslint-disable`) are comments and are not allowed.
- For every capability exposed by both REST and MCP, a **parity test** MUST exist that drives both adapters with the same inputs against the same fixture vault and asserts structurally identical successful payloads (modulo each adapter's transport envelope) and identical error `code`s on failure. Parity tests live under `test/parity/`.

The literal replacement rule (`rules/literal-replacement.yml`, run by `bun run lint` over every tracked file outside `docs/`) requires the second argument of every `.replace` and `.replaceAll` call in TypeScript, TSX and JavaScript to be a string literal or a function. Any other replacement, such as a variable or a template literal, is read as a pattern in which `$&`, `$$`, `` $` `` and `$'` have a meaning, so text that comes from data would not be written as sent.

The undefined cast rule (`rules/no-undefined-cast.yml`, run by `bun run lint` over every tracked file outside `docs/`) rejects `undefined as unknown as T` in TypeScript and TSX. The cast tells the compiler that a value exists where none does, so a missing field is never reported; an object is built once its fields exist instead.

The vault filesystem rule (`rules/vault-fs.yml`, run by `bun run lint` over `src/vault/`) enforces the [containment precondition](../rest-api/index.md#path-operations): a mutating filesystem call is the whole operation of `guarded` on a path the guard names, both paths for a rename or a link, or of `stagingInterior` on its target, meaning the operation is an arrow function whose body is that one call with no `await` in its arguments, so no earlier step or await can come between the check and the call; a write through a file handle is the whole operation of one of them too; `fs` is imported only as `promises as fs`, besides `constants` and types, and is used only as the object of a direct call, never aliased, passed or indexed; and nothing calls a synchronous function, `require`, a dynamic import, or Bun's file and process API. A read is not a mutating call, except that opening a file is, so `guardedRead` opens through `guarded` too.

The fetch signal rule (`rules/fetch-signal.yml`, run by `bun run lint` over `src/`) rejects a call whose callee is named `fetch`, or starts with `fetch` such as an injected `fetchImpl`, unless its second argument is an object literal with a `signal` property. The name is taken from the identifier of a plain call, the property of a member or optional member call (`deps.fetch`, `getDeps().fetch`, `deps?.fetch`, `deps.fetchImpl?.()`), or the string index of a subscript call (`globalThis["fetch"]`). A request without a signal has no time limit and cannot be stopped, so one connection that never answers holds whatever waits on it for good ([Vault Indexer › Embedding providers](../vault-indexer/index.md#embedding-providers)). Options passed in a variable are rejected too, because the rule cannot see inside them.

The wall clock rule (`rules/no-wall-clock.yml`, run by `bun run lint` over `src/obsidian/`) rejects `Date.now` in TypeScript under `src/obsidian/`. The supervisor measures elapsed time on a monotonic clock, so a suspend or a time correction never reads as a stalled child ([Obsidian Sync › Supervision](../obsidian-sync/index.md#supervision)).

`complexity/noUselessConstructor` is off because Bun's coverage counts a synthesised constructor as an uncovered function, so a class whose constructor only calls `super` declares it explicitly to stay at 100%.

`suspicious/noTemplateCurlyInString` is off under `test/`, because tests hold source code and shell commands as strings, where `${` is the text under test, not a forgotten template literal. It stays on in `src/`.

`biome.json` also makes these fail: `correctness/noUndeclaredDependencies`, so a package imported without a line in `package.json` is caught even when another package brings it in; `style/noCommonJs`; `suspicious/noUnassignedVariables`; and, for `src/`, the three size limits of [Static checks](#static-checks): cognitive complexity 47, function length 319 lines, and file length 877 lines, each the worst value in `src/` when the limits were introduced. An earlier reading, at 446edc0, found 53, 247 and 720; the longest function and file grew before the limits landed, and a limit starts at the code's worst value rather than at a refactoring.

oxlint's configuration, `.oxlintrc.json`, turns its default rules off and enables only rules that need types: `no-floating-promises`, `no-misused-promises` and `switch-exhaustiveness-check` over `src/` and `test/`, and `await-thenable`, `no-unsafe-call`, `no-unsafe-member-access` and `no-unsafe-return` over `src/` only. `await-thenable` stays out of `test/` because Bun's types declare the `rejects` and `resolves` matchers synchronous, while they return a promise that a test must await; the rule would ask for every such `await` to be removed. A promise a test or the code does not wait for is discarded with `void`, so the discard is visible.

Biome's `noImportCycles` runs with `ignoreTypes: false`, so a cycle of `import type` statements fails too.

The [dependency direction](#shared-service-core) and the package restrictions are checked on what each module reference resolves to, not on how it is spelled, by `test/check-imports.ts` (`bun run lint:imports`). It parses every tracked `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` file under `src/` and `test/` with `oxc-parser` and collects every module reference: static `import` and `import type`, `export … from`, `import()` calls, `import("…")` types, `import x = require(…)`, `require(…)`, `import.meta.resolve(…)`, `new URL(…, import.meta.url)` and `new Worker(…)`. A specifier is taken after the parser decodes its escapes. Each relative or package specifier is then resolved by Bun's own resolver, `Bun.resolveSync`, from the importing file's folder, so extension mapping, folder indexes, `package.json` `main` and `exports`, and symlinks behave as at run time; a module URL is joined to the file's folder, as `new URL` does. The result is followed through symlinks. A builtin (`node:` or `bun:`, or a bare builtin name) is allowed. A resolved path under `node_modules/` counts as the package that owns it, in `src/` and `test/` alike, and a package specifier is reduced to its package name, so a subpath counts as its package. The rules:

- `src/errors.ts` imports nothing from a `src/` folder; `src/schemas/` and `src/config/` import nothing from another `src/` folder. Root files such as `src/errors.ts` stay importable.
- The core (`src/vault/`, `src/indexer/`, `src/embeddings/`, `src/obsidian/`) imports nothing from `src/http/` or `src/mcp/`, and `src/mcp/` nothing from `src/http/`.
- `src/mcp/tools/` does not import `zod`, so a tool takes its input schema from `src/schemas/`.
- `gray-matter` and `js-yaml` are imported only by `src/frontmatter.ts`, in `src/` and `test/`, so the one reading of [REST API › Frontmatter](../rest-api/index.md#frontmatter) has no second implementation.
- In `src/`, a reference that Bun cannot resolve fails, and so does one that cannot be resolved statically: one that is not a plain string literal (a template literal included), an absolute path, a URL with a scheme other than `node:` or `bun:`, and a path with a backslash, a percent sign, a query, a fragment or an empty segment. `import.meta` in `src/` is read only through a static property, `import.meta.url` or `import.meta["url"]` alike, so a computed key or an alias cannot hide `url` or `resolve`. A worker in `src/` starts from `new URL(…, import.meta.url)`, written inline or held by a module-level `const` that nothing else in the file rebinds; anything else, such as a parameter or a concatenation, fails.

`test/check-imports.test.ts` plants one file per spelling: a folder root, an `index` with and without extension, a `./..` path, a path through `src/`, escapes, absolute paths and `file:` URLs, backslashes, percent-encoding, `export` forms, `import()` types, template literals and variables, `require` forms, module URLs and workers, a symlinked folder, an extensionless symlink, a folder whose `index` is a symlink, `.js`, `.jsx`, `.mjs` and `.cjs` names that Bun maps to a `.ts`, `.tsx`, `.mts` or `.cts` symlink, a folder whose `package.json` `main` and a package whose `exports` lead into an adapter, missing files and packages, package files reached through `node_modules/` (a linked store included), workers from parameters, concatenations, `let` and shadowed bindings, and package subpaths, each next to a passing control; a repository test runs the script over every source extension.

The check guards against honest mistakes and against every spelling of a direct module reference; loading a module at run time through code written to hide it is out of its reach. What the check still does not see: a module reached only at run time, through a string the code builds and hands to something other than the forms above (for example `Bun.file` or `fs` reading source), and a file in `test/` reaching a forbidden module through a non-literal specifier, which `test/` may use. A file that is not tracked by git is not checked.

knip runs with `ignoreExportsUsedInFile`: an export that only its own file uses is not reported. `knip.json` names as entry files the scripts Bun runs directly: the grep worker, which `src/vault/grep.ts` starts by URL, every test, the scripts at the top of `test/`, the test fixtures and `test/relevance/eval.ts`. It ignores the binaries that mise installs (hadolint, actionlint, zizmor, lychee), and two packages that are used through paths knip does not read: `@ast-grep/cli`, whose binary the lint scripts call through `xargs`, and `@stryker-mutator/core`, which `test/mutation.ts` runs from `node_modules/.bin/stryker`.

ast-grep runs from `sgconfig.yml`, which loads every rule file under `rules/`. Each rule names the paths it covers in its own `files` and `ignores`. `bun run lint:rules` hands `ast-grep scan` the list `git ls-files` prints, so a tracked file in a hidden folder or under an ignored path is checked like any other, and an untracked file is not checked until it is added. `bun run lint:comments` runs the comment ban alone on the same list, with its `git grep` checks, and the Pages workflow runs it too. `test/lint.test.ts` plants a violation in a tracked file under `.github/` and under an ignored folder and shows both scripts fail.

### Test trustworthiness

- A source file that no test loads MUST fail the coverage check, whatever its extension: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` or `.cjs`. Declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and files that hold only types have nothing to load and are the one exception. The check transpiles an unloaded file with the loader its extension names (`tsx`, `jsx`, `ts` for `.ts`, `.mts` and `.cts`, `js` for `.js`, `.mjs` and `.cjs`) to tell the two apart, and a file that does not transpile fails the check by name.
- Every test MUST make at least one assertion, which the preload checks, and no test is committed skipped or focused, which Biome's `noSkippedTests` and `noFocusedTests` reject. No check catches a to-do or a test made conditional with `skipIf`: review holds both, and the opt-in tests listed above are the only conditional ones.
- Tests MUST pass in any order and in parallel, which CI runs them in, and MUST NOT depend on a developer's `.env`, which every run leaves out, on tools on the `PATH`, which the coverage run has none of, or on the network, which no check blocks and review holds. The opt-in tests listed above are the one exception, and only when opted in.
- A test waits for a condition, never for a fixed time, and removes the temporary files it created; the fixed sleep rule rejects any other timed wait, and the coverage run fails when it leaves its `TMPDIR` not empty. The only timed waits are the helpers in `test/helpers/wait.ts`. Review holds a quiet period to the places the paragraph below lists, since no check can tell one from another.
- Supervisor fixtures keep a finite crash ceiling, which review holds. Unlimited restarts with a sleep that returns at once are a microtask loop, which hangs the whole test file.
- One test MUST compare every REST route with every MCP tool and fail when either side has no counterpart and no recorded reason, and when a capability has no parity test.
- A mutation run MUST execute on a schedule, and fail when a module's score drops below its recorded floor. A floor is only ever raised, which review holds.

100% line coverage says that code ran, not that a test would notice it breaking, and Bun reports no branch data. The mutation floor is the measure of that second property.

The mutation run is `.github/workflows/mutation.yml`, weekly and on demand. Stryker uses its command runner with `bun test`, because no Stryker runner speaks Bun. `stryker.config.json` lists the modules under `modules`: each has the files it mutates, the test paths that run against them, and its floor. A test path is a `bun test` path filter, so `test/server` selects every test file whose path contains it, such as `test/server.test.ts` and `test/server.lifecycle.test.ts`. Every file under `src/` belongs to exactly one module, and every module has test paths that each select at least one test file; `bun test/mutation.ts modules` and a test check both. Each module runs as its own job, against its own tests rather than the whole suite, and with `--bail`, so the run fits a job's time limit; a mutant killed only by another module's tests counts as survived. Each test run gets its own `TMPDIR`, made inside a scratch directory that `test/mutation.ts` creates for the whole Stryker run and removes when Stryker exits: Stryker ends a timed-out run by sending SIGKILL to its whole process tree, so the run's own cleanup never runs and only a parent outside that tree can remove what it left. `bun --no-env-file test/mutation.ts run <module>` runs one module and fails below its floor, and suggests a higher floor when the score exceeds it by a point or more. The score is Stryker's mutation score: killed and timed-out mutants count as detected, survived and uncovered ones as not, and mutants that do not compile, crash the test run or are ignored count as neither, because they say nothing about the tests. The score is rounded down. The first floors are the scores of a local run of every module on 2026-12-16, rounded down to a whole percent.

LanceDB writes the scratch directory of an index build in `TMPDIR`, in tests and in production alike. LanceDB 0.42.1 removes it when the build ends; 0.27.2 left it behind, and a process killed mid-build still does. So the preload gives every test file its own `TMPDIR` under the run's, set in the C environment as well so LanceDB's native code uses it, and removes it with everything in it when the file ends. `test/tmp-isolation.test.ts` watches the file's `TMPDIR` and its parent during an index build, so it sees the scratch being written even though nothing of it is left afterwards, and fails when any lands in the parent. No test file can delete another file's scratch, however many run at once, and a run still leaves its `TMPDIR` empty. A test makes its temporary directories with `tempDir` from `test/helpers/tmp.ts`, which removes them when the file ends; the temporary directory rule (`rules/no-raw-tempdir.yml`, run by `bun run lint` over every tracked file under `test/` except that one) rejects `mkdtemp` and `mkdtempSync` anywhere else. `bun run test:cov` runs the suite with `PATH=/nonexistent`, so a test that reaches for a tool on the `PATH` fails in CI; a test that needs a child process runs a script through `process.execPath`, the scripted `ob` (`test/helpers/scripted-ob.sh`) is started as `/bin/bash` by its `/bin/sh` wrapper with a `PATH` of its own (`/usr/bin:/bin`), and a rule test runs ast-grep directly when its installed launcher is the native binary and through `process.execPath` when it is the JavaScript shim.

Bun loads `.env` from the working directory for every process it starts, and a developer's `.env` can hold `OPENAI_API_KEY` or `VAULTS_JSON`. So every `bun test` run in `package.json`, `stryker.config.json` and the workflows passes `--no-env-file`, and so does every Bun run of a script under `test/` that they call (`check-coverage.ts`, `check-tmpdir.ts`, `mutation.ts`) and every Bun child a test starts: a script run through `process.execPath`, a generated script's shebang, and ast-grep's JavaScript shim. A parent matters as much as a child: `test/mutation.ts` hands its whole environment to Stryker and so to every `bun test` it runs, so the workflow, the usage line and this spec all start it with `--no-env-file`. `bun run` does not hand `.env` to the script it runs, so the `package.json` wrappers need no flag of their own. Tests check every run in `package.json`, `stryker.config.json`, the workflows, the README and the scripts' usage lines, and show that a planted `.env` value reaches neither the suite, nor the shim, nor a `bun run` script.

A test waits through `test/helpers/wait.ts`, and the fixed sleep rule (`rules/no-fixed-sleep.yml`, run by `bun run lint` over every tracked file under `test/` except that one) rejects any other `setTimeout` or `setInterval` with a non-zero delay, `Bun.sleep` and `Bun.sleepSync`. It catches both families however they are reached. A timer is caught called bare, on an object or with optional chaining, read by name, taken by subscript with a quoted or template-literal key, destructured in any property form (shorthand, with a default, renamed with or without a default, quoted, computed from a literal, beside a rest element, or in an assignment), and imported or re-exported by name, quoted or not. `Bun.sleep` and `Bun.sleepSync` are caught as members, with optional chaining, by quoted or template subscript, and destructured out of `Bun` in any of those property forms. `timers` and `timers/promises` are caught through a namespace or default import, an import or re-export of `scheduler` (and so `scheduler.wait`) or `promises`, a re-export of the whole module, and any `require` or dynamic `import()`, whatever the quotes. The rule fails closed where it cannot read a name: a subscript of `Bun`, `globalThis`, `global`, `window` or `self`, a key destructured from one of them, or an imported or re-exported name from `timers`, that is anything but a plain string or template literal, or that holds an escape sequence, is rejected, and so is any rest element taken from `Bun`. A zero delay stays allowed in every call form, with or without arguments for the callback, and so do the other properties of `Bun`, `setImmediate` and the `clear` functions, imported or not, and a string that names a timer anywhere but in one of those access positions, such as an expected value. `test/no-fixed-sleep.test.ts` holds the whole matrix of these forms for both families, each form a fixture that must be reported or must not. Two bypasses are left to review, because following them would mean tracking values: an alias of the whole object (`const B = Bun; B.sleep(5)` or `const g = globalThis; g[key](cb, 5)`), and an escape sequence in a name taken from any other object. The helpers are:

- `waitFor(predicate)`: polls until the condition holds and fails at its deadline. Every wait for something to happen uses it, or a gate the test controls: a promise it resolves itself, a stepping hook at a named site, or `nextWaiter` from `src/vault/lock.ts`, which resolves when a caller queues behind a held path lock.
- `nextMacrotask()`: yields one turn of the event loop.
- `simulatedLatency(ms)`: stands for work that takes time, such as a slow embedder or scan callback, or the pace at which LanceDB's version timestamps age past a retention window. It never waits for an outcome.
- `heartbeat(ms)`: counts timer ticks while slow work runs elsewhere, to show the event loop kept turning.
- `quietPeriod(ms)`: waits to show that something does not happen, where nothing can be observed instead.
- `withImmediateTimers(fn)`: runs `fn` with `setTimeout` firing at once, for code whose default backoff sleeps.

That something does not happen is shown where possible by an event that must come after it: a sentinel file written after the change is seen by the watcher only once any earlier event has been, and a caller seen by `nextWaiter` is queued behind the lock. The quiet periods that remain have no such event: a failed `startIndexer` starts no indexing in the 300 ms after it throws (`test/indexer/model-record.test.ts`), 49 commits after a failed upkeep run start no new run within 100 ms, and a store's `close` is still waiting for a held upkeep run after 50 ms (`test/indexer/upkeep.test.ts`), a stopped sweep scheduler with a 1 ms interval runs no sweep in the next 5 ms (`test/mcp/lifecycle.test.ts`), a store whose scan failed, or whose indexer is stopping, is not closed within 100 ms while a search on it is held, and a startup whose fingerprint lookup is held closes nothing within 100 ms (`test/indexer/faults.test.ts`), a note that was retried into the index is not embedded again within 60 ms, and a stopped pipeline runs no pending retry within 100 ms (`test/indexer/retry.test.ts`), a stopped embedding batcher sends no further batch within 30 ms (`test/indexer/pipeline.test.ts`), and a start that failed on a later vault starts no scan of the others within 50 ms (`test/indexer/stop.test.ts`).

### Documentation checks

A fact that exists both in code and in the specs, the README or `.env.example` is compared by a test, so neither side can change alone: environment variables with their defaults, REST routes, MCP tools with their inputs and hints, error codes with their HTTP status, response fields, and the links between documents. The test reads the document itself; there is no second list to keep.

- The tests live in `test/docs/`, so `bun run check:static`, and with it the `static` job on a docs-only pull request, runs them, and `bun run test:cov` runs them with the rest of the suite. Links are checked by `bun run lint:links`, part of `check:static`.
- Each test also runs its comparison on a copy of its document with one planted error, and that run MUST fail, so a parser that stops reading a table cannot pass by finding nothing.
- A document whose facts a test cannot read is changed, not the parser: a fact is written in a table, a route heading or an object literal, not only in running prose.

#### Scenario: A default changed on one side

- **GIVEN** the Configuration table above documents `HTTP_PORT` with default `3000`
- **WHEN** `loadConfig` starts defaulting to another port, or the table to another value
- **THEN** `test/docs/env.test.ts` fails and names `HTTP_PORT`

#### Scenario: A link to a heading that was renamed

- **GIVEN** a document that links to `../rest-api/index.md#search`
- **WHEN** the heading `Search` is renamed
- **THEN** `bun run lint:links` exits non-zero and names the link

### Static checks

Everything a tool can decide is decided by a tool, on every PR, with no warnings level: a rule either fails the build or is not enabled. A rule that is considered and left off is recorded with its reason in the change document that decided it.

- The compiler MUST reject: an optional property assigned an explicit `undefined`, an unused local or parameter, a code path that returns nothing where others return a value, unreachable code, an import whose target does not resolve, and syntax that cannot be erased to JavaScript. These hold for `src/` and `test/`.
- Lint MUST fail on a promise that is neither awaited, returned, nor explicitly discarded, in `src/` and `test/`, filesystem calls included. A fire-and-forget call is written so that the discard is visible in the code.
- Lint MUST fail on a `switch` over a closed set that misses a member, and on calling, reading from, or returning a value of type `any` in `src/`.
- Lint MUST fail on a package that is imported but not declared, an import cycle, and an import against the [dependency direction](#shared-service-core).
- Lint MUST fail on an unused file, export, or dependency.
- Function length, file length, and cognitive complexity in `src/` MUST NOT exceed the recorded maximum. Each limit starts at the worst value in the code when it is introduced and is only ever lowered.

Biome is the only formatter and owns every rule that needs only syntax or imports, except the dependency direction and the package restrictions: those are decided on what a module reference resolves to, which Biome's import patterns do not see. One type-aware linter is used beside it, limited to rules that need types, because Biome's own floating-promise rule does not see `fs` calls. ast-grep owns rules that are specific to this repository, such as the comment ban and the [vault filesystem rule](../rest-api/index.md#path-operations). knip finds unused files, exports and dependencies.

#### Scenario: A dropped await fails lint

- **GIVEN** a statement in `src/vault/` that awaits a filesystem rename
- **WHEN** the `await` is removed
- **THEN** `bun run lint` exits non-zero and names the line

#### Scenario: A tool defines its own schema

- **GIVEN** a file under `src/mcp/tools/` that imports the schema library directly
- **WHEN** lint runs
- **THEN** it fails and names the import

### Merge gate

> **Pending, owner only:** [Change 0032](../../changes/0032-merge-gate.md) task 4. Everything this section asks of the repository is in place. The ruleset on `main` (pull request required, `gate` required from GitHub Actions and up to date, no force push), the squash commit title set to the pull request title, the read-only default workflow token, the Dependabot secrets `PACKAGES_READ_TOKEN` and `CODECOV_TOKEN`, and the throwaway pull request that proves a red one cannot be merged are repository settings only the owner can make. Until the ruleset exists `gate` is not required, and a red pull request can still be merged.

- One command, `bun run check`, MUST run every check CI requires other than building the image, uploading coverage, and checking the PR title. CI calls the same scripts and adds no check of its own to them, so a tree that passes locally passes in CI.
- `main` MUST accept changes only through a pull request whose required check `gate` has passed on a branch that is up to date with `main`. Force pushes to `main` are refused.
- `gate` guards against mistakes and red code, not against a pull request written to defeat it. A pull request's own run executes that pull request's `ci.yml` and `test/ci.ts`, so it can change or remove what `gate` checks. That boundary MUST be held by the ruleset on `main`: `gate` required from the GitHub Actions app, so no other app or status can stand in for it, and, where authors are not trusted, a required workflow that runs `ci.yml` from the default branch rather than from the pull request.
- `gate` MUST run on every pull request, whatever files it touches and whatever its branch is called, and MUST fail unless every job it stands for succeeded. A job may be left out only because the changed files cannot affect it; a job that failed, was cancelled, or never reported is never a pass.
- A pull request title MUST be a Conventional Commit, and the squash commit on `main` MUST carry exactly that title, because release-please reads it.
- An image tag or a release artifact MUST be published only for a commit whose gate passed, `v*` tags included. Code from a pull request MUST NOT run in a job that can write packages, deploy, or obtain an id-token.
- Before an image is published, that same image MUST have been started and have answered `GET /healthz` with 200, accepted a write, and returned the written note from a search.
- Every third-party tool CI runs MUST have its version recorded once, and each copy of a toolchain version that cannot be removed MUST be checked for equality by a test.

#### Scenario: Docs-only pull request

- **GIVEN** a pull request that changes only files under `docs/`
- **WHEN** CI runs
- **THEN** the static checks and the documentation checks run, the test, image and site jobs are left out, and `gate` passes

#### Scenario: Red tests never publish

- **GIVEN** a commit on `main` whose tests fail
- **WHEN** its workflows finish
- **THEN** no image tag points at that commit

### Code Comments

Tracked code and config files carry no comments. Code states intent through names, types and structure; a test pins behaviour; a contract, or a constraint a maintainer would otherwise break, is written in the spec that owns the area — a contract in its normative section, anything else as Design prose — and a fact a spec already states is not repeated. Everything else is deleted.

- **Covered**, decided by tracked path: `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.css`, `.html`, `.yml`, `.yaml`, `.toml`, `.sh`, `Dockerfile`, `Makefile`, and `.gitignore`, `.dockerignore` and `.npmrc` files. Code under `test/fixtures/` is covered like any other. Nothing else is covered: not `docs/`, Markdown, `.env.example` (its comments are its documentation), lockfiles, JSON, non-code test input such as PDFs, or generated files such as `CHANGELOG.md`.
- A covered file MUST NOT contain a comment, other than exactly these: a shebang on line 1; `# syntax=…` on line 1 of a `Dockerfile`; and a `Dockerfile` line consisting only of `# hadolint ignore=<rules>`. The ban includes suppressions, TODOs, license headers, JSDoc, JSX comments (`{/* … */}`), comments inside a `<script>` or `<style>` block of an HTML file, and comment lines inside scripts embedded in YAML (a workflow's `run:` block).
- `bun run lint` MUST fail while any covered file has a comment, naming the file and line of each. In `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.css`, `.html` and `.sh` files a comment is found by parsing, so a `//`, `/*`, `#` or `<!--` inside a string, template literal, regular expression or JSX text MUST NOT be reported. In the line-checked files (YAML, TOML, `Dockerfile`, `Makefile`, ignore files, `.npmrc`) a `#` at the start of a line or after whitespace is reported even inside a quoted string; such a literal is reworded, never exempted.
- The check MUST fail closed: an error in any of its steps fails lint, never passes it.
- No in-file directive can exempt a comment. Any occurrence of `ast-grep-ignore` in a file the check scans MUST fail lint, wherever it stands in the file.
- `site/` is covered. The `static` job runs `bun run lint`, comment check included, on every pull request, site-only ones too, so a violation fails `gate` before anything is deployed.

The line check sees the allowed directives only in their bare form (`# syntax=<ref>`, `# hadolint ignore=<rules>`, at the start of the line and alone on it); it cannot see line numbers or file type, so a bare directive line in the wrong place is left to review. So is a `.sh` shebang after leading blank lines: the parsed check cannot tell it from one on line 1. The check reads the files git tracks, hidden folders and ignored paths included, so an untracked file is not checked until it is added; CI checks every committed file. A fixture whose test needs comment syntax as input is excluded by name in the `ignores` of `rules/no-comments.yml`; none is today.

#### Scenario: A comment fails lint

- **GIVEN** a tracked `src/vault/files.ts` whose line 12 ends with `// fast path`
- **WHEN** `bun run lint` runs
- **THEN** its output names `src/vault/files.ts` line 12 and it exits non-zero

#### Scenario: Comment syntax inside a literal is not a comment

- **GIVEN** covered files containing only `const u = "http://x/#a";`, ``const t = `/* ${x} */`;``, `const r = /\/\//;`, and `<p>// hi</p>` in a `.tsx` file
- **WHEN** the comment check runs
- **THEN** it reports nothing

#### Scenario: Comments the parsers do not see are still caught

- **GIVEN** a `# note` line inside a workflow's `run: |` block, a `// note` line inside an HTML `<script>`, and a `# note` line in `bunfig.toml`
- **WHEN** the comment check runs
- **THEN** each is reported

#### Scenario: The allowed directives pass

- **GIVEN** a `Dockerfile` whose line 1 is `# syntax=docker/dockerfile:1.7` and which has a bare `# hadolint ignore=DL3008` line above one `RUN`
- **WHEN** the comment check runs
- **THEN** it reports nothing for the `Dockerfile`
- **AND** a `# hadolint ignore=DL3008 apt pins dropped` line is reported

#### Scenario: An ignore directive does not hide a comment

- **GIVEN** a tracked `src/vault/files.ts` whose line 1 is `// ast-grep-ignore`, whose line 2 is blank, and whose line 12 ends with `// fast path`
- **WHEN** the comment check runs
- **THEN** its output names `src/vault/files.ts` line 1 and it exits non-zero
- **AND** a file whose only comment is a trailing `// ast-grep-ignore` on a line of code fails the same way

#### Scenario: A failing step does not pass

- **GIVEN** a tree with no comments
- **WHEN** a step of the comment check errors instead of completing (for example its `git grep` exits 128)
- **THEN** `bun run lint` exits non-zero

### Observability

- Structured JSON logs MUST be emitted to stdout. Each log line MUST include `level`, `msg`, `vault` (when applicable), and `ts`, the wall-clock time in ISO 8601 (UTC).
- The HTTP server MUST expose:
  - `GET /healthz` — liveness, returns 200 once the process is up and fails only on persistent sync failure.
  - `GET /readyz` — readiness **and** the aggregate process-health surface. Returns 503 whenever any critical component is not healthy, and its body reports the state of every critical long-lived component. The exact 200/503 conditions and the body shape are owned by [REST API › Health endpoints](../rest-api/index.md#health-endpoints).
- `/healthz` MUST reflect sync health only through the persistent-failure rule owned by [REST API › Health endpoints](../rest-api/index.md#health-endpoints) — a vault in `failed`, or one whose `consecutiveFailures` has reached `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD` — and MUST NOT depend on indexer state or any other subsystem, nor read any state that can block. The container is a single process hosting the API and every vault child, so a liveness failure restarts all of them. In-process supervision (restarting the individual `ob` child, forever by default) remains the first line and handles transients; liveness is the backstop once those retries have demonstrably not brought sync back. [Change 0017](../../changes/0017-sync-liveness.md) records why this reverses [0015](../../changes/0015-sync-stall-watchdog.md)'s "no sync health on `/healthz`": once a ceiling made `failed` terminal, a dead sync was invisible to everything outside the process and stayed dead until someone restarted the pod by hand.
- Sync health MUST NOT gate request handling: while `/healthz` reports a vault's sync down, the API keeps serving reads and writes for it.
- `/readyz` MUST be the single aggregate status surface: every critical long-lived in-process component MUST be represented in its body. Today that is the per-vault `ob sync` children and the per-vault indexers. Introducing another long-lived component MUST extend the body rather than add a fourth health route — a status surface that does not enumerate everything long-lived is worse than none, because it reads as an all-clear.

#### Scenario: A transient wedge does not restart the pod

- **GIVEN** two configured vaults, one of whose `ob sync` children has stopped making progress and been stall-killed once
- **WHEN** the orchestrator polls `GET /healthz`
- **THEN** the response is 200 — one failed attempt is below the threshold
- **AND** `GET /readyz` reports 503 with the affected vault's state, `lastError`, and `lastSyncActivityAt` in the body
- **AND** the healthy vault's child and the HTTP listener are untouched

#### Scenario: A persistently down vault fails liveness

- **GIVEN** a vault whose last three `ob sync` attempts all failed without one recovering
- **WHEN** the orchestrator polls `GET /healthz`
- **THEN** the response is 503 naming that vault, so the liveness probe restarts the pod
- **AND** until it does, the API keeps serving reads and writes for every vault

## Design

### Process model

```text
PID 1: tini
  └─ bun src/server.ts
       ├─ ob sync --continuous --path /data/vaults/v        (child)
       ├─ ob sync --continuous --path /data/vaults/work     (child)
       └─ HTTP listener on :3000 (REST + MCP SSE)
```

Each `ob` child is a long-lived process owned by the supervisor in `src/obsidian/`. Watchers, embedder, and LanceDB connections live in the parent's event loop.

### Data flow

```text
remote vault ──ob sync─→ /data/vaults/<slug>/  ──chokidar─→ chunker ──embedder─→ LanceDB(<slug>)
                            ▲                                                          │
                            │                                                          ▼
            REST/MCP ───────┴──── write file ────────────────────────────────── search/read
```

A REST `PUT /v1/vaults/v/files/foo.md` writes the file to `/data/vaults/v/foo.md` and reindexes it before responding; chokidar reports the same write afterwards, and that reindex stops at the unchanged `sha256` ([Vault Indexer › Reindex](../vault-indexer/index.md#reindex)); `ob sync --continuous` pushes the change to the remote.

### Entry point shape

```ts
// src/server.ts (sketch)
import { loadConfig } from "./config";
import { startSupervisor } from "./obsidian";
import { startIndexer } from "./indexer";
import { buildHttpApp } from "./http";

const cfg = loadConfig(process.env);
const sup = await startSupervisor(cfg);
const idx = await startIndexer(cfg);
const app = buildHttpApp({ cfg, sup, idx });
const server = Bun.serve({ port: cfg.httpPort, hostname: cfg.httpHost, fetch: app.fetch });

const shutdown = async () => {
  server.stop();
  await sup.stop();
  await idx.stop();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
```

The sketch leaves out failure handling. Startup runs in that order, and the supervisor writes the credential before it touches any vault. An invalid configuration, a missing credential, or an embedding-dimension mismatch exits 78; any other startup failure exits 1, after stopping whatever already started and waiting at most the same 10 seconds as shutdown for those stops. The signal handlers are installed before the supervisor starts: a SIGTERM or SIGINT during startup aborts it and takes the same cleanup path, opens no port, and exits 0. Startup waits for that cleanup until the 9-second startup stop budget counted from the signal runs out, or the 10-second budget from the cleanup's start if that ends sooner, and then exits, so the process exits within 10 seconds of the signal whatever is still pending; normal shutdown keeps its own 10-second budget. The deadline ends the wait, not the work: a supervisor or indexer start, or a stop, still pending when it passes is not awaited and gets only the time before the exit. The startup abort is handed to the supervisor as its stop signal, so every `ob` child already started is sent `SIGTERM` when the signal comes, the setup commands of a supervisor still starting end at once, and a supervisor still starting is waited for only within the startup stop budget and is stopped from a continuation if it finishes later while the process still runs; and startup checks the abort after every step it waits on, the last check in the same synchronous turn that opens the listener, so a signal is handled either by the startup path or by shutdown, never by neither. An indexer still loading when the signal comes is waited for within the startup stop budget: if it finishes loading in that time, its stop is awaited too, so no store closes while an operation runs on it; one that never loads holds the exit for that budget at most, and one that finishes loading after the budget is stopped from a continuation, without being waited for, if the process still runs. A startup that ends without serving, whether it failed or was stopped, removes the signal handlers it installed; a server that started keeps one handler per signal for its shutdown. Shutdown ends the MCP sessions and then drains the listener, letting requests in flight finish; the supervisor stops alongside, since no request depends on it. The indexer stops once the listener has drained, because stopping it marks its pipeline stopped and a REST write still reindexing its note would answer `indexed: false`. It also stops when the drain fails, or when half the budget has passed without it, so one failing or stuck stop never keeps the others from draining their `ob` children or watchers. It exits 0, or 1 when any stop fails or the 10 seconds run out. A failed shutdown is not remembered: a second signal tries again.

### Image build and CI

- **Every tool version is recorded once.** `mise.toml` holds the exact version of every tool development and CI run: Bun, Node, `obsidian-headless`, hadolint, actionlint, shellcheck, zizmor and lychee, and as `min_version` the version of mise itself. `mise install` sets up a machine, where the tools are on the `PATH` only with mise activated in the shell or under `mise exec --`, and the workflows install from the same file through `jdx/mise-action`, each step naming only the tools its job runs; no workflow installs Bun or Node with a setup action of its own. A job that runs a package script, `bunx` or `npx` installs Node too, because `tsc`, Biome, ast-grep, Vite and Stryker start through a `node` shebang that would otherwise reach the runner's own Node. The copies that cannot be removed are the Bun and Node versions in the `Dockerfile`'s `FROM` lines and its `OBSIDIAN_HEADLESS_VERSION`, `engines.bun` in `package.json`, and the `version` of every `jdx/mise-action` step. `test/tool-versions.test.ts` fails while any of them differs from `mise.toml`, or while a job that runs a package script leaves Node out, so development, CI and the image run the same toolchain.
- **The image carries linux/amd64 glibc natives only.** `bun.lock` carries the `os`, `cpu` and `libc` fields the native packages declare, so the dependency stage installs only the linux x64 glibc packages. What the lockfile cannot select lies inside packages that ship every platform at once, and the stage deletes it by one rule, everything but this platform: every `onnxruntime-node` binary folder other than `linux/x64`, and `onnxruntime-web`, which the Node build of Transformers.js bundles rather than imports. The stage then runs `test/check-natives.ts` over `node_modules`. It reads every regular file without following links and fails the build on an ELF, Mach-O or PE file that is not a 64-bit little-endian x86-64 Linux ELF, or that links against musl (a `ld-musl-` interpreter, or a needed `libc.so` or `libc.musl-` library); it also fails when it finds no native file at all, since that means it looked in the wrong place. A check, not a list of package names, decides whether the tree is right, because a list goes stale without a signal. `.dockerignore` excludes everything but the files the `Dockerfile` copies.
- **The health check allows a slow first start.** Its 60 s start period covers the first vault sync setup and model download, so a cold container is not marked unhealthy while they run.
- **CI verifies the hadolint download.** mise checks the binary against the `.sha256` file published with its release before it installs it, so a tampered or truncated download fails the job.
- **One entry point for the checks.** `bun run check:static` runs lint (`bun run lint`, which includes knip and the import check `bun run lint:imports`), the type check, `bun run lint:workflows` (actionlint, which also runs shellcheck over every `run:` block, and zizmor with `--offline`, so its result does not depend on a token), `bun run lint:links` (lychee over every tracked Markdown file, see [Documentation checks](#documentation-checks)), `bun audit` at level high, and the tests under `test/docs/` and `test/site/`; `bun run check` runs it and then `bun run test:cov`, and `make build` runs `bun run check`. CI's `static` job runs `bun run check:static` and `test` runs `bun run test:cov`. Building the landing site is left out of `check`, because its install needs a GitHub Packages token. `.github/zizmor.yml` sets zizmor's `unpinned-uses` policy to a tag for every action, since pinning by commit SHA waits on the open question in [0032](../../changes/0032-merge-gate.md), and turns its `cache-poisoning` audit off for `ci.yml` for the reason below; its other audits run as shipped. A workflow passes a step output or matrix value to a script through `env`, never by expanding it into the script, and the jobs whose output is published take nothing from a cache into it (see below).
- **One workflow, one required check.** `.github/workflows/ci.yml` runs on every pull request, every push to `main` and every `v*` tag, with no path filter and no exception for any branch name. Its jobs are those of [0032](../../changes/0032-merge-gate.md#design): `changes`, `static`, `title`, `test`, `coverage`, `image`, `site`, `gate`, `publish`, `release` and `deploy-site`; every job has a time limit, the workflow grants no permission by default and each job asks for its own, and a newer run of the same pull request cancels the older one, while runs on `main` and on tags are never cancelled. A pull request also runs again when it is edited, so a changed title is checked; this reruns every job, because a workflow cannot run part of itself. The scheduled mutation and convergence runs stay in their own workflows.
- **What a change leaves out.** `changes` diffs the pull request against its merge base, or a push against the commit it replaced, and `bun --no-env-file test/ci.ts changes` sorts the files. The diff runs with `--no-renames`, so a renamed file is listed at both its old and its new path, and moving a file out of `src/` or `site/` counts as a change there, and with `-z`, so paths arrive NUL-separated and unquoted (git would otherwise quote a path with non-ASCII bytes, and `"site/caf\303\251.md"` does not start with `site/`); the list goes through a file, since a shell variable cannot hold a NUL. An empty diff leaves out every job it can, and a failed `git diff` counts as a change to everything: everything under `docs/`, and Markdown files at the top of the repository, are documentation; everything under `site/` is the site; anything else is code, Markdown deeper in the tree included. `ci.yml` and `mise.toml` count as both code and site, because the `site` job runs the workflow's steps with the Bun and Node `mise.toml` names; the `site` job reads nothing else outside `site/`, and everything the image build reads (the `Dockerfile`, `.dockerignore` and the files it keeps) is code, both checked by `test/ci.test.ts`. `test`, `coverage` and `image` are left out when no code changed, and `site` when no site file did. A tag, a new branch, or a diff that cannot be computed counts as a change to everything, so no job is left out of a release. `static` and `changes` are never left out, and `title` only outside a pull request.
- **The gate decides from a table.** `gate` needs every job above, runs whatever they did, and runs `bun --no-env-file test/ci.ts gate` over their results: a job passes when it succeeded, or when it was skipped and the table's rule for it says it is left out. A failure, a cancellation, a skip the rule does not explain, a job that never reported, and a job the table does not know all fail it. If `changes` fails, its outputs are missing, every rule requires its job, and the jobs it held back fail the gate too. `test/ci.test.ts` holds the table's cases and checks that each job's `if` in `ci.yml` is the one the table assumes. The ruleset on `main` requires `gate` alone, so the list of jobs can change without touching repository settings; until the repository owner sets it (task 4 of [0032](../../changes/0032-merge-gate.md)), a red pull request can still be merged.
- **The gate's trust boundary.** `gate` stops mistakes and red code from merging. It does not stop a pull request written to defeat it: on a `pull_request` event GitHub runs the workflow and the scripts from the pull request's own commit, so a pull request controls `ci.yml` and `test/ci.ts` in its own run and can rewrite the table, the `changes` classification or `gate` itself. Running them from the base instead, with `pull_request_target`, would hand a write token to the pull request's code and is not used. The boundary is the ruleset on `main`: `gate` required from the GitHub Actions app, and, for authors who are not trusted, a required workflow that runs `ci.yml` from the default branch. A defect that lets an honest change pass `gate` wrongly is a bug in `ci.yml` or `test/ci.ts`; a pull request that edits them to pass is a matter for the ruleset and for review of workflow changes.
- **The title is a Conventional Commit.** `title` checks the pull request title against `TITLE` in `test/ci.ts`: one of `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style` or `test`, an optional scope in parentheses, an optional `!`, a colon, a space and a description.
- **Nothing ships unless the gate passed.** `publish`, `release` and `deploy-site` need `gate` and run only when its result is `success`; their conditions are a plain conjunction with no status function, which `test/ci.test.ts` checks, so a failed or cancelled gate skips them. `publish` runs on a push to `main` or a tag, `release` and `deploy-site` on a push to `main` only. Neither of the last two may act for a commit other than its own, because a later commit's run may still be checking, or may have failed. `test/ci.test.ts` checks that `publish` and `deploy-site` are the only jobs in a concurrency group, each in its own queued group (see below).
  - `release` runs release-please twice. First it asks the API which pull requests `github.sha` merged, and only when one of them came from this repository's `release-please--` branch does it run release-please with `skip-github-pull-request`, which tags and releases the merged release pull request at its own merge commit. That commit is this run's, so its gate passed; a run for any other commit creates no release, whatever the branch holds by then. Then it runs release-please with `skip-github-release`, which opens or updates the release pull request; that is safe on any commit, because the pull request has to pass its own `gate` before it is merged. The one window left is a second release pull request merged while the first one's run is still on its way to `release`, because release-please releases every merged release pull request it finds; release-please opens the next one only after the previous is tagged, so this needs a release pull request opened, checked and merged within one run.
  - Whether a newer commit on `main` has taken over is decided inside the job that acts, just before it acts, from the API: `gh api repos/$REPO/compare/$SHA...main`, with the job's own token. It never reads `main` from the checkout: on a push, `actions/checkout` points `origin/main` at the run's own commit, so the diff would always be empty; `test/ci.test.ts` checks that no step reads `origin/main`. `identical` means nothing newer; `ahead` means the listed files are what changed since, each rename by both its `filename` and its `previous_filename`, sorted with the same `classify` that `changes` uses: the image is current when none of them is code, and the site when none is a site input. The file list is checked before the status decides, `identical` included: it must be an array whose entries are objects with a string `filename` and, when present, a string `previous_filename`, and `identical` must list no file. `behind` or `diverged` means `main` no longer contains the commit, and any other answer cannot be trusted; each counts as stale. A failed API call or unreadable answer fails the step: every `run:` step uses the workflow's `bash` default, which GitHub runs with `pipefail`, so a failure inside a pipeline fails its step, and `test/ci.test.ts` checks that no job or step overrides that shell. The decisions are tested on hand-written answers; that the live API answers in that shape is not, short of a run on GitHub. A newer commit that changes code brings a run whose `image` and `publish` run; one that changes the site brings a run whose `site` and `deploy-site` run; a newer docs-only commit brings neither, so it never stops the older run.
  - The compare answer lists at most 300 files. When it lists that many, it may be cut short, and a large docs-only commit after this one would otherwise keep this commit's image and site stale for good. `publish` resolves `main` to a sha once (`git/ref/heads/main`) and uses that sha for the compare and every page after it, so a push that lands meanwhile cannot make the reads disagree. At the cap it reads the changes commit by commit: the commits between `github.sha` and that sha from the compare's paginated `commits`, and each commit's files from `GET /repos/{owner}/{repo}/commits/{sha}`, paginated up to the API's 3000 files a commit, one JSON line per commit, carrying the sha it asked for. `bun --no-env-file test/ci.ts fresh` takes that path only for an answer that is otherwise well formed (status `ahead`, every file entry of the right shape), and classifies the union. It counts the answer as stale when `total_commits` is not a positive integer, when the answer's own `commits` list is missing or malformed, longer than `total_commits`, or names a commit that was not read, when the number of lines is not `total_commits`, and when a line's sha is not a 40-digit sha, differs from the one asked for, or repeats, when a commit lists 3000 files or a malformed one, or when a commit is a merge, whose file list is not the change it brought. `deploy-site` does not read further, because that takes more than `jq` should hold: at the cap, for an answer that is otherwise well formed and `ahead`, it fails with a message (a malformed one is stale, as in `publish`), so a site that cannot be checked is never deployed and never silently left behind.
  - `publish` pushes `:sha-<short>` and the semver tags for its own commit whatever else happened, and then decides about the rolling `:main` tag just before pushing it, with `bun --no-env-file test/ci.ts fresh` over the answer, and moves `:main` only when that says `image_current=true`, failing when it says neither `true` nor `false`. Otherwise the newer commit's run moves it, so a slower older run cannot roll `:main` back, and a docs-only or site-only commit after it cannot leave `:main` without its image. `:latest` moves with each `v*` tag's run and has no such check: two releases are at least one release pull request apart.
  - `deploy-site` decides with `jq`, because the job holds `id-token: write` and so runs no project code: the same checks on the answer as `freshFromCompare`, and stale when any listed path, `filename` or `previous_filename`, starts with `site/` or is one of the files `classify` counts as site inputs. When the site is current it deploys; when it is stale the step says so, the deployment step is skipped and the job succeeds, because the newer commit that changed the site deploys it in its own run. `test/ci.ts` exports the prefix and the list, and `test/ci.test.ts` checks that the `jq` program names exactly those, and runs it with the system `jq` on a table of answers, each of which must give the same result as `freshFromCompare`, or `capped` where the answer is at the cap; that test needs `jq` installed, as it is on GitHub's runners.
  - Deciding in `gate` alone would leave the time until `publish` or `deploy-site` starts, which a busy runner queue can stretch past a whole newer run; deciding inside the job still leaves the seconds between the API answer and the push or deployment. Both close because `publish` and `deploy-site` each run in one concurrency group shared by every run, `publish-main` and `pages`, with `queue: max` and `cancel-in-progress: false`. Since [GitHub's change of 2026-05-07](https://github.blog/changelog/2026-05-07-github-actions-concurrency-groups-now-allow-larger-queues), such a group keeps up to 100 pending jobs and runs them one after another, instead of keeping one pending job and replacing it with whichever queued last, which is why these jobs had no group before. So only one `publish` and one `deploy-site` act at a time, each decides and acts before the next starts, and an older run that comes later sees the newer commit and leaves `:main` or the site alone. A newer run whose gate fails moves nothing, so `:main` and the site wait for a later commit that passes. `release` stays out of any group: it decides by which pull request the run's own commit merged, not by what came after it. actionlint 1.7.12, the newest release, does not know the `queue` key yet, so `.github/actionlint.yaml` ignores exactly that message, `unexpected key "queue" for "concurrency" section`, in `ci.yml` only; zizmor accepts it.

- **The image that is pushed is the image that was tested.** `image` builds the image once into the runner's daemon as `ob:test`, with the labels `docker/metadata-action` computes, and runs `test/docker.test.ts` against it (`DOCKER_E2E=1`, `OB_IMAGE_PREBUILT=1`). The test starts the image with a stub `ob` first on its `PATH`, which exits 0 for every command and sleeps for `sync`, because the real one would contact Obsidian and a failing sync turns `/healthz` to 503; it waits for `/healthz` and `/readyz`, writes a note with `PUT`, and finds it with a search, then checks `ob --help` and that the image runs as uid 1000. The embedding model is the real one, so loading it proves the native libraries are present: `/data/models` is mounted from a directory that `actions/cache` restores, and a push to `main` saves it when it was missing. The test hands that directory to the image's uid 1000 through a root container before the run and back to the calling user after it, so it never has to be made writable to every user. On a push, `image` records the image ID, saves the image with `docker save` and hands it to `publish` as an artifact; `publish` loads it, fails unless its ID is the recorded one, and pushes it under the tags `image` computed: `:main` and `:sha-<short>` for `main`, and `:X.Y.Z`, `:X.Y`, `:X` and `:latest` for a `v*` tag. `publish` is the only job with `packages: write`; it checks out its own commit, without credentials, only to run the `:main` recheck.
- **Caches never reach what is published.** `image` builds with no layer cache, and `image` and `site` run `jdx/mise-action` with `cache: false`; the model cache only feeds the test, never the image. Other jobs keep their caches, because GitHub scopes a cache to the branch that wrote it: a run on `main` or a tag restores only what runs on `main` saved. zizmor's `cache-poisoning` audit flags every cache in a workflow that publishes on a tag, whatever the job, so `.github/zizmor.yml` turns it off for `ci.yml`, and `test/ci.test.ts` checks the narrower rule instead: in `image`, `site`, `publish` and `deploy-site` every mise step has `cache: false`, no step uses `actions/cache`, the only restore is the model's, and the image build has no `cache-from`.
- **Project code never runs next to a write token or an id-token.** `test` hands `coverage/lcov.info` to `coverage` as an artifact. `coverage` runs no project code and uploads to Codecov through OIDC; it uploads even when the tests failed, and is left out only when `test` was. Fork PRs get no id-token and fall back to Codecov's tokenless upload. `deploy-site` deploys the page `site` built in the same run, and is the other job with `id-token: write`, which GitHub Pages requires; it runs no step but the recheck, which calls only `gh` and `jq`, and `actions/deploy-pages`, one deployment at a time in the `pages` group. `release` holds the only `contents: write`, and `publish` the only `packages: write`. `publish` runs project code in one step, the `:main` recheck: the commit's own `test/ci.ts`, which passed its gate, with no token in that step's environment, after the step that pushed the other tags logged out of the registry and before the step that logs in again for `:main`; every login is undone by a `trap` when its step ends. That code could still leave something on the runner for the later step, such as a `GITHUB_ENV` entry, so the protection there is that it is `main`'s own gated code, not isolation. `test/ci.test.ts` checks that no other step of `publish`, `deploy-site`, `coverage` or `release` runs project code, and that no step with a token in its environment does.
- **Dependencies wait a week, and Dependabot proposes them.** `bunfig.toml` sets `install.minimumReleaseAge` to 604800 seconds, 7 days, so `bun add` and `bun update` never pick a version published less than a week ago, when a compromised release is most often still undiscovered. A frozen install (`bun install --frozen-lockfile`, as CI and the image run it) installs exactly what `bun.lock` names, whatever its age. Bun reads only the `bunfig.toml` beside the `package.json` it installs, so `site/` has its own with the same age; it exempts `@fx/ui`, the owner's own package on GitHub Packages, which the site takes as soon as it is published. `.github/dependabot.yml` checks weekly, on Mondays: Bun at the root and in `site/`, the workflows' actions, and the `Dockerfile`'s base images. Each entry has a cooldown of the same 7 days, with the same exception for `@fx/ui` in `site/`, so it never proposes a version the install would refuse to pick, and groups minor and patch updates into one pull request (every action update for `github-actions`). Its titles are Conventional Commits that pass `title`: `build(deps): …` or `build(deps-dev): …`, and `ci(deps): …` for actions; a dependency update starts no release by itself, and the next `feat` or `fix` release carries it, while `:main` gets it as soon as it merges. The base images move only by digest: their versions are copies of `mise.toml`, so a new Bun or Node version is one pull request by hand that moves every copy, and a version bump from Dependabot alone could only fail `test/tool-versions.test.ts`. For that, every `FROM` names its image, version and digest literally, since Dependabot does not resolve `ARG`s. `site/` installs `@fx/ui` from GitHub Packages, which Dependabot reaches through the `PACKAGES_READ_TOKEN` Dependabot secret. A Dependabot run cannot read the repository's Actions secrets nor, reliably, obtain an id-token, so `coverage` uploads from it with `CODECOV_TOKEN`, which must exist as a Dependabot secret; without it, or without `PACKAGES_READ_TOKEN`, Dependabot's pull requests fail `gate` or are never opened for a reason that is not their change, and both are the owner's to add (task 4 of [0032](../../changes/0032-merge-gate.md)). `test/dependabot.test.ts` and `test/site/release-age.test.ts` hold all of this.
- **Releases need their own token.** `release` runs release-please with `RELEASE_PLEASE_TOKEN` and no fallback, and fails before release-please starts when the secret is empty. Events made with the workflow's own token start no workflow, so a release pull request or `v*` tag created with it would never run `ci.yml`; with the secret, they run it like any other. Release pull requests get no exception: they run every job and need `gate` like any other. CodeRabbit skips them through `ignore_title_keywords`, a case-insensitive substring match on the title that covers both `chore(main): release` and `chore: release`.

### Documentation tests

How each [documentation check](#documentation-checks) reads its document and what it compares it with:

| Check | Reads | Compares with |
|---|---|---|
| `test/docs/env.test.ts` | the Configuration tables of this spec and the README, and `.env.example` | the names `src/config/index.ts` reads and the result of `loadConfig` |
| `test/docs/rest.test.ts` | the route headings of the REST API spec, the MCP spec's session routes, and the code-and-status table with the closed set of codes | the routes the Hono app holds, and `HTTP_STATUS` in `src/http/errors.ts` |
| `test/docs/mcp.test.ts` | the MCP spec's tool table | each registered tool's input schema and annotations, the keys of a live result of each tool, and the routes the Hono app holds |
| `test/docs/responses.test.ts` | — | live REST and MCP bodies against the response schemas in `src/schemas/` |
| `test/docs/index.test.ts` | `docs/index.yml` and `docs/index.md` | the files under `docs/specs/` and `docs/changes/`, each change's status and open tasks, and the **Planned** markers in the specs |
| `bun run lint:links` | every tracked Markdown file | the files and headings its links name |

- **Environment.** The variable names come from the `env.NAME` reads in `src/config/index.ts`, and a test shows that setting each one changes what `loadConfig` returns under at least one provider, so a name left in dead code cannot count as read. The README table lists every one of them by name; this spec's table may group a family under a wildcard row such as `OB_SYNC_*`. A default is read from a description's ``Default `value` `` or `` `value` (default) ``, or per provider from ``Default `a` for `transformers`, `b` for `openai` ``, and holds when setting the variable to that value gives the same result as leaving it unset: under the provider it names, or under every provider, the default one included, when it names none. `.env.example` names the same variables; a value it sets for an optional variable, or shows in a commented-out line, must change nothing under any provider, which is why it leaves `EMBEDDING_MODEL` unset.
- **Routes.** A route is documented by a heading of the form ``#### `METHOD /path` `` in the REST API spec, or by a row of the MCP spec's session routes table. Hono's `:name{.+}` and `:name{.+:verb}` patterns read as `*name` and `*name:verb`, the form the specs use. Middleware registered for every method is not a route.
- **Tools.** The Input and Output columns of the tool table begin with an object literal whose top-level keys are compared, a key marked `?` being optional (not in the schema's `required`, or not always in the result); `[]` after the literal means the result is an array of such objects. The Hints column names the annotations a tool sets to `true`. Each tool is called once on a fixture vault, in the order the test lists, to get a live result. The table has exactly one row per registered tool.
- **Parsed names.** A key read from a document, such as a file, provider or tool name, is looked up as an own property only, so a name such as `constructor` never finds a value on `Object.prototype`.
- **Responses.** The MCP side calls every registered tool, each with a sample call and a schema from `src/schemas/`, and fails on a registered tool that has none, so a new tool cannot be left out. A body parses strictly when the schema accepts it and the parsed value drops no key at any depth, so a field the code adds without the schema, or the schema without the code, both fail.
- **Index.** Every spec folder and change document is listed in both index files exactly once, with the same path, spec, status and dependencies, so a second, stale row or entry cannot hide behind the first; a change's status equals its document's `**Status:**`; a `complete` change has no open item under `## Tasks`; and a **Planned** or **Pending** marker in a spec never names a `complete` change.
- **Links.** lychee runs with `--offline --include-fragments` over the files `git ls-files -z '*.md'` lists, so a link to a missing file or a missing heading fails and no network request is made; external URLs are not checked. The names reach lychee as arguments through `xargs -0`, never through `--files-from`, because git quotes a name with a non-ASCII byte or a space unless `-z` is given and lychee would look for the quoted name; `test/lint.test.ts` runs the script on such names. lychee reads an argument holding `*`, `?` or `[` as a glob pattern, so a Markdown file with one of those in its name would be skipped with a warning; none is tracked, and such a name is not to be added.

## Constraints

- The container MUST run rootless (uid 1000).
- No outbound calls except: Obsidian Sync (`ob`), HuggingFace model CDN (first run, then cached), OpenAI (only when `EMBEDDING_PROVIDER=openai`).
- Memory budget target ≤ 1 GiB resident with one small vault (≤ 5k notes).
- The HTTP API MUST NOT require auth in v1 (per user direction); deployment MUST therefore be private network only. This is documented as a deliberate non-goal in [Change 0004](../../changes/0004-rest-api.md).

## Open Questions

- **Metrics endpoint.** A Prometheus `GET /metrics` (indexed documents, search queries, sync errors) was specified and never built; the README lists it as planned. **Default**: not exposed; `/readyz` and the logs are the operational surface until someone needs it.
- **Model cache warm-up.** On first run, Transformers.js downloads ~90 MB. Should the Dockerfile pre-bake the model into `/data/models` to avoid the download on first start? **Default**: no — keep the image small; warm on first start and document the latency in the README.
- **OpenAI-compatible endpoints (Ollama, vLLM).** `OPENAI_BASE_URL` covers most, but some servers diverge on the `embeddings` schema. **Default**: target the OpenAI v1 schema strictly; document which servers are known to work.

## References

- [obsidianmd/obsidian-headless](https://github.com/obsidianmd/obsidian-headless)
- [LanceDB JS docs](https://lancedb.github.io/lancedb/js/globals/)
- [MCP Streamable HTTP transport](https://modelcontextprotocol.io/)
- [Hono](https://hono.dev/) — chosen HTTP framework for Bun-native fit

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-05-03 | Initial spec created | — |
| 2026-05-03 | Landed: CI workflow (`.github/workflows/ci.yml`) runs `bun run lint` / `bunx tsc --noEmit` / `bun run test:cov` on every PR and push to `main`, with a `continue-on-error` Codecov upload. The `CI / ci` check is the intended merge gate; branch-protection wiring is held until the path-skipped-PR shim described in [0009 — CI test suite](../../changes/0009-ci-test-suite.md#ciyml--merge-gate) lands, so until then the gate is enforced by reviewer discipline rather than a required-status rule. No new spec rules; this is the enforcement mechanism for the existing Testing & Lint section. | [0009 — CI test suite](../../changes/0009-ci-test-suite.md) |
| 2026-05-03 | Landed: release automation (`.github/workflows/release-please.yml`) cuts `vX.Y.Z` tags + a `CHANGELOG.md` from squash-merged Conventional Commits, and image publishing (`.github/workflows/docker.yml`) builds on every `v*` tag plus PR / push-to-`main` events that touch non-doc paths (the workflow `paths-ignore`s `docs/**` / `**.md` / `.gitignore`), publishing to `ghcr.io/fx/ob` under six tags across two schemes: channel tags `:main` + `:sha-<short>` on main pushes; semver tags `:X.Y.Z` + `:X.Y` + `:X` + `:latest` on `v*` tags. The push path is gated on a smoke test of the locally-built image (`bun test test/docker.test.ts`); PRs build but don't push. Adds `ARG GIT_SHA=dev` + OCI labels to the Dockerfile and `release-please-config.json` / `.release-please-manifest.json` at repo root; `package.json` version is now release-please-managed (`0.1.0` floor). Provisioning a `RELEASE_PLEASE_TOKEN` PAT/App secret is recommended so that release-please-created tags trigger downstream `docker.yml` (the default `GITHUB_TOKEN` does not chain workflow events). | [0010 — Release and image publishing](../../changes/0010-release-and-image-publishing.md) |
| 2026-08-09 | Policy change: the runtime stage's apt packages (`tini`, `curl`, `ca-certificates`) are now installed unpinned, and hadolint's DL3008 is silenced by an inline directive on that one instruction. The exact `=<version>` pins were breaking unrelated builds every time Debian dropped a superseded version on a point release; apt-level reproducibility is deliberately traded for build resilience. The toolchain ARGs (`NODE_VERSION`, `BUN_VERSION`, `OBSIDIAN_HEADLESS_VERSION`) and the base image stay pinned and remain the basis for image reproducibility. Supersedes the "`tini` pinned" detail recorded in [0006 — Production image](../../changes/0006-production-image.md), which stands as the historical record of the original decision. | — |
| 2026-08-21 | Observability: `/healthz` is pinned as a dependency-free liveness probe that MUST NOT reflect sync or indexer state, and `/readyz` is designated the single aggregate status surface that MUST enumerate every critical long-lived component. Rationale recorded: the container is one process hosting the API and every vault child, so failing liveness on a wedged vault would restart the API and the healthy vaults to recover one child. Config table gains a row for the `OB_SYNC_*` family (owned by the Obsidian Sync spec), covering both the existing `sync-config` vars and the new watchdog knobs. | [Change 0015](../../changes/0015-sync-stall-watchdog.md) |
| 2026-09-15 | Project Layout gains a `site/` top-level directory for the static landing site at `ob.fx.gd`. It is a standalone package outside the root lint/typecheck/coverage scope, with `site/` excluded from root Biome through `biome.json`'s ignore list, and is never copied into the image; its behavior is owned by the [Landing Site spec](../landing-site/index.md). | [Change 0016](../../changes/0016-landing-site.md) |
| 2026-10-15 | Observability: `/healthz` now fails on persistent sync failure — a `failed` vault, or `consecutiveFailures` at `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD` — reversing 0015's dependency-free rule, with the rationale recorded; it still never reflects indexer state or reads blocking state, and sync health never gates request handling. Config table gains `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD`, and the `OB_SYNC_*` row gains `OB_SYNC_MAX_CRASHES` / `OB_SYNC_MAX_STALL_KILLS`. | [Change 0017](../../changes/0017-sync-liveness.md) |
| 2026-11-14 | Build & Container: every `FROM` now pins its base image by multi-arch index digest (`NODE_DIGEST` for `node:${NODE_VERSION}-bookworm-slim`, `BUN_DIGEST` for `oven/bun:${BUN_VERSION}`), so a republished tag cannot change the image. Each digest is bumped or overridden together with its version ARG, and the digests join the toolchain ARGs as the basis for image reproducibility. | — |
| 2026-11-15 | Policy change: CI's Codecov upload now authenticates via GitHub OIDC (fork PRs fall back to Codecov's tokenless upload), so no `CODECOV_TOKEN` secret is needed; it runs in a separate `coverage` job, which holds the workflow's only `id-token: write` grant and runs no project code, and an upload failure now fails `CI / coverage` (`fail_ci_if_error: true`, no `continue-on-error`) so coverage silently going to the wrong place or nowhere is caught. Supersedes the token auth and non-blocking-upload details recorded in [0009 — CI test suite](../../changes/0009-ci-test-suite.md), which stands as the historical record of the original decision. | — |
| 2026-12-15 | Design gains Image build and CI, holding what the `Dockerfile`, workflow, `mise.toml` and `.coderabbit.yaml` comments recorded: the toolchain version lockstep, the amd64-glibc native prune, the health-check start period, push-what-was-tested, the hadolint checksum, the id-token isolation, and the release-PR skips. No behaviour change. | [0023 — Zero code comments](../../changes/0023-zero-code-comments.md) |
| 2026-12-15 | Policy change: tracked code and config files carry no comments (new [Code Comments](#code-comments) section), enforced by ast-grep plus `git grep` checks over every tracked file outside `docs/`, all run by `bun run lint` and by the Pages workflow. Inline suppressions are no longer allowed: errors are fixed in code or settled by a `biome.json` rule setting with its reason recorded here, and `complexity/noUselessConstructor` is turned off. Biome stays the only formatter and the only TypeScript style and correctness linter, and ast-grep is added for the comment ban only; the DL3008 directive is bare with its reason in Build & Container. Testing & Lint states that the coverage gate is per file with function coverage standing in for branch coverage, that a module-mocking test lives in its own file, and which tests are opt-in. Supersedes the same-comment justification rule recorded in earlier change documents, which stand as the historical record. | [0023 — Zero code comments](../../changes/0023-zero-code-comments.md) |
| 2026-12-15 | Directory Layout states that an empty or whitespace-only `XDG_CONFIG_HOME` or `HOME` counts as unset, and Design › Entry point shape records startup failure exit codes, cleanup after a failed start, and the parallel, time-bounded shutdown, as the entrypoint's code comments held them. No behaviour change. | [0023 — Zero code comments](../../changes/0023-zero-code-comments.md) |
| 2026-12-15 | Stale text corrected against the code: implementation status, PID 1 and image stages, token trimming, `OPENAI_BASE_URL` form, `ts` as wall-clock time, the Biome ignore list, and the finished 0004/0005 ordering rule. `GET /metrics` moves to Open Questions because it was never built. "Blocks merge" becomes "fails CI": `main` has no required checks today. | — |
| 2026-12-16 | Planned: documentation checks, strict configuration input with no secret in messages, and a clean stop during startup. Recorded: a failed shutdown can be tried again. | [0037](../../changes/0037-process-lifecycle.md), [0042](../../changes/0042-config-strictness.md), [0043](../../changes/0043-docs-parity.md) |
| 2026-12-16 | New planned section [Test trustworthiness](#test-trustworthiness). | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-15 | New planned sections [Static checks](#static-checks) and [Merge gate](#merge-gate), and an explicit dependency direction in Shared Service Core. Retires Biome as the only TypeScript linter once 0030 lands. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md), [0032 — Merge gate](../../changes/0032-merge-gate.md), [0033 — Image contents](../../changes/0033-image-contents.md) |
| 2026-12-16 | Image build and CI: the lockfile selects the native packages through their `libc` field, the dependency stage deletes the `onnxruntime` files of other platforms by rule instead of a hand-kept list of packages, and `test/check-natives.ts` fails the build on a native file for another platform or libc. `.dockerignore` limits the build context to the files the `Dockerfile` copies. | [0033 — Image contents](../../changes/0033-image-contents.md) |
| 2026-12-15 | Data flow: a REST write reindexes the note before it responds, and chokidar's later event for the same write stops at the unchanged `sha256`; the sentence had credited chokidar with the reindex. | [0024 — Incremental embedding](../../changes/0024-incremental-embedding.md) |
| 2026-12-16 | Project Layout: `src/frontmatter.ts` exists. Testing & Lint records why `noRestrictedImports` bans `gray-matter` and `js-yaml` outside it. | [0025](../../changes/0025-frontmatter-safety.md) |
| 2026-12-16 | Testing & Lint gains the literal replacement rule: ast-grep's `literal-replacement.yml`, run by `bun run lint`, requires the replacement passed to `.replace` and `.replaceAll` to be a string literal or a function. Project Layout lists the rule file. | [0026 — Exact file edits](../../changes/0026-exact-file-edits.md) |
| 2026-12-16 | Testing & Lint gains the undefined cast rule: ast-grep's `no-undefined-cast.yml`, run by `bun run lint`, rejects `undefined as unknown as T`. Project Layout lists the rule file. | [0041 — Search results](../../changes/0041-search-results.md) |
| 2026-12-16 | Testing & Lint gains the vault filesystem rule: ast-grep's `vault-fs.yml`, run by `bun run lint`, keeps every mutating filesystem call in `src/vault/` inside its guard. It replaces a test that read four named files. Project Layout lists the rule file. | [0027](../../changes/0027-single-write-path.md) |
| 2026-12-16 | Testing & Lint states that coverage is measured for `src/` only: `bunfig.toml` leaves files under `test/` out of the report, so test support code no longer reaches Codecov's patch check. | [0035](../../changes/0035-move-link-scan.md) |
| 2026-12-16 | Testing & Lint gains the fetch signal rule: ast-grep's `fetch-signal.yml`, run by `bun run lint`, requires every `fetch` in `src/` to pass a signal. Project Layout lists the rule file. | [0040](../../changes/0040-bounded-embedding.md) |
| 2026-12-16 | Landed: a signal during startup stops what already started, ends the setup commands of a supervisor still starting, waits for each stop it begins and for an indexer still loading and its stop only until a 9-second startup stop budget from the signal runs out, then exits whatever is still pending, stops from a continuation one that finishes loading after the budget, opens no port, removes its signal handlers and exits 0, and startup checks the abort after every step it waits on; Design › Entry point shape records that the handlers are installed before the supervisor starts. Testing & Lint gains the wall clock rule: ast-grep's `no-wall-clock.yml`, run by `bun run lint`, rejects `Date.now` under `src/obsidian/`. Project Layout lists the rule file. | [0037](../../changes/0037-process-lifecycle.md) |
| 2026-12-16 | Landed: [Test trustworthiness](#test-trustworthiness). The coverage check requires every `src/` file in the report and no longer looks for branch records; the suite runs with `--parallel --randomize`, an 8 s timeout and an assertion preload; the entrypoint test has no network, `.env` or `ob`; a capability table checks REST routes against MCP tools; a weekly Stryker run checks each module against its mutation floor. | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-16 | Test trustworthiness: every wait goes through `test/helpers/wait.ts`, and the fixed sleep rule, `no-fixed-sleep.yml` run by `bun run lint`, rejects any other timed wait in `test/`. The quiet periods that remain are listed. Project Layout lists the rule file. | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-16 | Test trustworthiness: the coverage check covers every script extension; test paths of a mutation module must select a test file, and errored mutants stay out of the score as in Stryker; every `bun test` run and Bun child skips `.env`; the fixed sleep rule catches qualified and aliased timers; the temporary directory rule, `no-raw-tempdir.yml` run by `bun run lint`, keeps temporary directories in `tempDir`. Project Layout lists the rule file. | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-16 | Test trustworthiness: the Bun runs of the test scripts, `test/mutation.ts` as the parent of Stryker, and ast-grep's JavaScript shim skip `.env` too. | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-16 | Testing & Lint: the coverage gate is stated as enforced, 100% line and function coverage for each `src/` file with unloaded files counted; branch coverage is not a gate, because Bun records no branches. Test trustworthiness names what enforces each rule, and which ones review holds. No behaviour change. | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-16 | Test trustworthiness: the fixed sleep rule is checked against a matrix of every way to reach `Bun.sleep`, a timer or the `timers` modules, each form a fixture; a string naming a timer passes outside an access position, and the aliasing and escape bypasses are named as left to review. | [0031 — Test gates](../../changes/0031-test-gates.md) |
| 2026-12-16 | Image build and CI: every tool version lives once in `mise.toml`, which gains hadolint, actionlint, shellcheck, zizmor, lychee and mise's own `min_version`; the workflows install from it through `jdx/mise-action`, and `test/tool-versions.test.ts` holds the copies that remain equal. `bun run check:static` and `bun run check` are the one entry point, called by `make build` and CI; `bun audit` at level high passes with `cross-spawn` overridden to 7.1.1. Merge gate stays planned until the rest of 0032 lands. Project Layout lists `mise.toml` and `.github/zizmor.yml`. | [0032 — Merge gate](../../changes/0032-merge-gate.md) |
| 2026-12-16 | Testing & Lint: oxlint joins Biome as the one type-aware linter, Biome 2.6.11 and oxlint fail on warnings, and `bun run lint` is the one lint script. The ast-grep rules move under `rules/` and run from `sgconfig.yml` over every tracked file, each naming its own paths. Records the size limits measured in `src/` (47, 319 and 877, above the 247 and 720 lines for functions and files read at 446edc0, because the code grew before the limits landed), why `noTemplateCurlyInString` is off under `test/` and why `await-thenable` covers `src/` only. Project Layout lists `.oxlintrc.json`, `sgconfig.yml` and `rules/`. Static checks stays planned for cycles, dependency direction and unused code. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Image build and CI: one `ci.yml` with the jobs of the merge gate design replaces the Docker, release-please and Pages workflows, its path filters and the release-branch skip. `gate` decides from the table in `test/ci.ts`; `publish`, `release` and `deploy-site` wait for it; `publish` pushes the image `image` built and smoke-tested, handed over as an artifact; `release` needs `RELEASE_PLEASE_TOKEN`. `test/docker.test.ts` starts the image with a stub `ob` and the real embedding model, writes a note and finds it through search. zizmor's cache-poisoning audit is off for `ci.yml`, replaced by a test that the publishing jobs use no cache. Code Comments: the `static` job, not the Pages workflow, runs the comment check on site-only changes. Merge gate stays planned until the ruleset and the dependency updates land. Merge gate's Planned marker lists what is in place and what waits. `publish` decides about `:main` just before pushing it, and `deploy-site` about the site just before deploying, with a `jq` program over the same answer that a test holds equal to `freshFromCompare`; `gate` no longer decides freshness. Both jobs run in queued concurrency groups (`queue: max`, GitHub's change of 2026-05-07), one at a time, so no older job can roll either back and no window is left. At the compare API's 300-file cap `publish` reads the changes commit by commit, checking every commit read against the answer, and `deploy-site` fails; a malformed answer at the cap is stale in both. The compare answer's file list is checked before its status, `identical` included. `changes` reads the diff NUL-separated, so a non-ASCII path is classified by its real name. `ci.yml` and `mise.toml` count as site inputs too; every `run:` step has `pipefail`. Merge gate and Image build and CI state the trust boundary: `gate` runs the pull request's own `ci.yml` and `test/ci.ts`, so the ruleset (`gate` required from GitHub Actions, a required workflow from the default branch) is what stops a pull request written to defeat it. | [0032 — Merge gate](../../changes/0032-merge-gate.md) |
| 2026-12-16 | Image build and CI: Dependabot updates Bun at the root and in `site/`, the workflow actions and the base images' digests, weekly, with a 7-day cooldown and Conventional Commit titles; `bunfig.toml` and a new `site/bunfig.toml` set a 7-day `minimumReleaseAge`, from which only the site's `@fx/ui`, the owner's own package, is exempt. The `Dockerfile` writes each base image's version and digest in its `FROM` line, where Dependabot can read them, instead of in `ARG`s. `coverage` uploads from Dependabot runs with a `CODECOV_TOKEN` Dependabot secret. Merge gate: the repository part is in place; the marker now names only the owner's settings and secrets. | [0032 — Merge gate](../../changes/0032-merge-gate.md) |
| 2026-12-16 | Static checks and Shared Service Core: the import cycle, dependency direction and unused-code rules are in place, and both Planned markers for them are removed. Biome's `noImportCycles` counts type-only imports, a `noRestrictedImports` override per folder enforces the dependency direction and keeps `zod` out of `src/mcp/tools/`, and knip 6.56.0 runs in `bun run lint`. Testing & Lint records why each override repeats the frontmatter restriction and what `knip.json` names and ignores. Project Layout lists `knip.json`. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Testing & Lint: the dependency direction patterns also catch a folder imported by its own path, its `index`, or a path through `./..`, and package subpaths of `zod`, `gray-matter` and `js-yaml`. Two ast-grep rules, `module-specifier-import-call` and `module-specifier-url`, close the module references Biome's patterns do not see. Project Layout lists them. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Testing & Lint and Static checks: the dependency direction and the package restrictions move from Biome's `noRestrictedImports` patterns and the two module specifier ast-grep rules to `test/check-imports.ts`, which checks what each module reference resolves to after decoding, and rejects in `src/` what cannot be resolved statically. Records what it still does not see. Project Layout drops the two rules. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Testing & Lint: the import check resolves extensionless specifiers and folder indexes as Bun does before following symlinks, applies the package rules to any path under `node_modules/`, accepts a worker only from a module URL inline or in a module-level `const`, covers every JavaScript and TypeScript extension, and states its threat model. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Testing & Lint: the import check resolves every relative and package specifier with Bun's own resolver instead of its own candidate list, and a reference in `src/` that Bun cannot resolve fails. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Testing & Lint: the import check reads `import.meta.url` and `import.meta.resolve` written with a string or template key too, rejects any other computed access to or alias of `import.meta` in `src/`, and tells a resolved file from a builtin with the platform's own absolute-path test. | [0030 — Strict static checks](../../changes/0030-strict-static-checks.md) |
| 2026-12-16 | Testing & Lint: `site/` leaves Biome's ignore list; Biome checks `site/src/` and `site/vite.config.ts` with Tailwind's CSS directives enabled, and the site's `tsconfig.json` takes the root's strict flags, checked by a static test. oxlint stays off the site, whose types need its token-gated install. | [0034 — Site gates](../../changes/0034-site-gates.md) |
| 2026-12-16 | Landed: [Documentation checks](#documentation-checks). Five tests under `test/docs/` compare the environment tables and `.env.example`, the REST routes and error codes, the MCP tool table, live response bodies, and the docs index with the code, each also on a copy with a planted error; `bun run lint:links` runs lychee offline over every tracked Markdown file as part of `check:static`. Design gains [Documentation tests](#documentation-tests). | [0043](../../changes/0043-docs-parity.md) |
| 2026-12-16 | Testing & Lint: LanceDB 0.42.1 removes an index build's scratch directory from `TMPDIR` when the build ends, so the isolation test watches where the scratch is written instead of looking for what is left. Per-file `TMPDIR` isolation is unchanged. | — |
