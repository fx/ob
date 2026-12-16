# ob

`ob` is a single-process Bun server, packaged as a single Docker image, that
keeps one or more Obsidian vaults bidirectionally synced via the official
`obsidian-headless` CLI, embeds and indexes their Markdown into an in-process
LanceDB store, and exposes both a REST API and a Streamable HTTP/SSE MCP
server so an LLM agent can CRUD documents and search them by natural
language. One container, one process, one image — no orchestration required.

Landing page: <https://ob.fx.gd>

## What an agent gets

**A folder of its own.** Hand each agent a scoped MCP URL and it works in one
folder of a shared vault, presented as the vault root, with nothing to
provision on the server:

| URL | Session sees |
|-----|--------------|
| `/mcp` | Every configured vault. |
| `/mcp/<slug>` | One vault. |
| `/mcp/<slug>/<folder>/<subfolder>` | That folder, at any depth, presented as the vault root. |

Scoping confines a cooperating client and is not an access control; see
[Scoped MCP sessions](#scoped-mcp-sessions) for the details and caveats.

**Fourteen MCP tools**, with the same names in every scope:

- Files and folders alike: `list` (`ls`), `delete` (`rm`, `rm -r` with
  `recursive: true`), `move` (`mv -T`: to an exact destination, refusing
  to clobber unless `overwrite: true`, rewriting internal links to what
  moved unless `updateLinks: false`), and `copy` (`cp -T`, `cp -r -T` with
  `recursive: true`). REST: `POST /v1/vaults/:slug/paths/*path:move` and
  `POST /v1/vaults/:slug/paths/*path:copy`.
- File content: `read_file`, `write_file`, `append_file`, `patch_file`
- Folders: `create_folder`
- Vaults and search: `list_vaults`, `vault_status`, `search`
- Tags: `list_tags` — the inline tags in the search index with how many
  notes carry each, so an agent can reuse the vault's tag vocabulary; every
  listed tag works as `search`'s `filter.tag`. REST:
  `GET /v1/vaults/:slug/tags?prefix=&limit=`.
- Exact text: `grep` — a literal substring (or an ECMAScript regex with
  `regex: true`) matched line by line in the text files on disk, returning
  path, line, column, and the line itself, optionally with context lines.
  Text files are those `PATCH` accepts, by extension: `.md`, `.markdown`,
  `.txt`, `.json`, `.yaml`, `.yml`, `.csv`, `.toml`, `.html`, `.xml`, `.svg`,
  `.geojson`. Every other file — PDFs, images, other binaries — is neither
  searched nor counted in `filesSkipped`, which counts only text files skipped
  for being over 1 MiB, containing a NUL byte, or failing the containment
  check (see [REST API › Grep](docs/specs/rest-api/index.md#grep)). Results
  are capped at `limit` matches, 64 MiB of file bytes read (skipped files'
  reads included), and 5 seconds, and a capped response says
  `truncated: true`. Use `search` to find notes by meaning. REST:
  `POST /v1/vaults/:slug/grep`.

## Run

The `ghcr.io/fx/ob` image is private, so pulling it needs access to the
package. Without that, build the image from a clone and run it as `ob` in
place of `ghcr.io/<org>/ob:<tag>` below:

```bash
git clone https://github.com/fx/ob.git && cd ob
docker build -t ob .
```

The canonical invocation:

```bash
docker run --rm \
  -p 3000:3000 \
  -v ob-data:/data \
  -e OBSIDIAN_AUTH_TOKEN=... \
  -e VAULTS_JSON='[{"name":"v"}]' \
  ghcr.io/<org>/ob:<tag>
```

- `-p 3000:3000` — REST + MCP listener.
- `-v ob-data:/data` — persists synced vaults, the LanceDB store, and the
  embedding-model cache.
- `OBSIDIAN_AUTH_TOKEN` — bootstrapped to
  `${XDG_CONFIG_HOME:-${HOME:-/home/ob}/.config}/obsidian-headless/auth_token`
  on first start. Mounting a token file at the same path also works.
- `VAULTS_JSON` — the vaults to sync; see the env-var table below.

## Configuration

All runtime configuration is environment-variable driven (no config files
baked into the image). The architecture spec is the single source of truth;
this table mirrors it for convenience, and `test/docs/env.test.ts` fails when
either table, or `.env.example`, disagrees with the code.

| Variable | Required | Description |
|---|---|---|
| `OBSIDIAN_AUTH_TOKEN` | yes (unless token file mounted) | Token written verbatim to `${XDG_CONFIG_HOME:-${HOME:-/home/ob}/.config}/obsidian-headless/auth_token` at startup if the file is missing. If both env and file are present, the env value wins (file overwritten, mode `0600`). |
| `VAULTS_JSON` | yes | JSON array of vault objects: `[{"name":"v","slug":"v","e2eePassword":"..."}]`. `slug` defaults to `name` lower-cased + kebab-cased. `e2eePassword` is optional. Missing or non-array `VAULTS_JSON` causes a non-zero exit before any port opens. |
| `DATA_DIR` | no | Root directory for vaults, LanceDB store, and model cache. Default `/data`. |
| `HTTP_PORT` | no | HTTP listener port. Default `3000`. |
| `HTTP_HOST` | no | Bind host. Default `0.0.0.0`. |
| `EMBEDDING_PROVIDER` | no | `transformers` (default) or `openai`. |
| `EMBEDDING_MODEL` | no | Provider-specific model id. Default `Xenova/all-MiniLM-L6-v2` (384-dim) for `transformers`, `text-embedding-3-small` for `openai`. Changing it or `EMBEDDING_PROVIDER` re-embeds every vault on the next start. |
| `OPENAI_API_KEY` | when `EMBEDDING_PROVIDER=openai` | API key. |
| `OPENAI_BASE_URL` | no | Override OpenAI base URL (for OpenAI-compatible endpoints), without a trailing `/v1`: ob appends `/v1/embeddings` itself, so `https://host/v1` would request `https://host/v1/v1/embeddings`. |
| `LOG_LEVEL` | no | `trace`, `debug`, `info`, `warn`, `error`. Default `info`. |
| `OB_SYNC_FILE_TYPES` | no | Comma-separated subset of `image,audio,pdf,video,unsupported` passed to `ob sync-config --file-types`. Empty string clears the list (sync everything). Unset preserves the on-disk value. |
| `OB_SYNC_EXCLUDED_FOLDERS` | no | Forwarded verbatim to `ob sync-config --excluded-folders`. Empty string clears. |
| `OB_SYNC_MODE` | no | One of `bidirectional`, `pull-only`, `mirror-remote`. Forwarded to `ob sync-config --mode`. Empty string clears. |
| `OB_SYNC_CONFLICT_STRATEGY` | no | One of `merge`, `conflict`. Forwarded to `ob sync-config --conflict-strategy`. Empty string clears. |
| `OB_SYNC_DEVICE_NAME` | no | Forwarded verbatim to `ob sync-config --device-name`. Empty string clears. |
| `OB_SYNC_CONFIGS` | no | Comma-separated subset of `app,appearance,appearance-data,hotkey,core-plugin,core-plugin-data,community-plugin,community-plugin-data`. Forwarded to `ob sync-config --configs`. Empty string clears. |
| `OB_SYNC_STALL_TIMEOUT_SECONDS` | no | Seconds of sync-log silence after which a running `ob sync` child is treated as crashed and killed (SIGTERM, then SIGKILL after 10 s). Default `300`. `0` disarms the kill while leaving resolution, tailing, and `lastSyncActivityAt` in place. Must match `^\d+$` and be at most `86400`; anything else exits 78 at startup. |
| `OB_SYNC_STALL_POLL_SECONDS` | no | Seconds between polls of the resolved sync log. Default `30`. Must be at least `1`, at most `86400`, and — when the timeout is greater than `0` — no greater than the timeout. |
| `OB_SYNC_LOG_TAIL` | no | `true` (default) or `false`. When `true`, newly appended sync-log lines are forwarded to the parent's structured logs as `ob output` with `stream: "sync.log"`. |
| `OB_SYNC_MAX_CRASHES` | no | Opt-in crash-loop ceiling: a vault goes `failed` (no more restarts) once this many `ob sync` attempts end within a fixed 5-minute window. Default `0` — no ceiling: the `ob sync` child is restarted forever with backoff capped at 60 s (the 5-attempt `sync-setup` / `sync-config` limits are separate and unchanged). Must match `^\d+$` and be at most `10000`; values above about `10` can never be reached. |
| `OB_SYNC_MAX_STALL_KILLS` | no | Opt-in stall-loop ceiling: a vault goes `failed` once this many stall kills land within a fixed 60-minute window. Default `0` — no ceiling. Same validation; values above about `12` can never be reached, and it is inert with `OB_SYNC_STALL_TIMEOUT_SECONDS=0`. |
| `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD` | no | `GET /healthz` returns 503 once any vault has failed this many `ob sync` attempts in a row without one recovering, or any vault is `failed`. Default `3`; `0` takes sync out of `/healthz` (always `200 {"ok":true}`). Same validation. |

The `OB_SYNC_*` family runs `ob sync-config` once per vault between
`ob sync-setup` and `ob sync --continuous`. Unset vars omit the
corresponding flag entirely (preserving whatever was on disk); empty
strings forward verbatim as the upstream "empty to clear" sentinel; if
every sync-config var above (`OB_SYNC_FILE_TYPES` through `OB_SYNC_CONFIGS`)
is unset the call is skipped; the watchdog and ceiling vars never reach it. Invalid enum values
fail fast with exit 78 before any vault is touched. For example,
`-e OB_SYNC_FILE_TYPES=image,audio,pdf,video,unsupported` keeps the
default attachment types AND syncs everything else (the typical fix for
"my `.json`/`.txt`/`.docx` files are missing in the cloud").

### First-run latency

With the default `transformers` embedding provider, ob loads the model before
it opens the port, so the first start downloads `Xenova/all-MiniLM-L6-v2`
(~90 MB) into `/data/models/` and answers no request, `/healthz` included,
until that download has finished. The image's health check allows a 60-second
start period for it. Later starts read the model from the cache, so mounting
`/data` on a persistent volume pays that cost once. Set
`EMBEDDING_PROVIDER=openai` to skip the local model entirely.

### Health & readiness

- `GET /healthz` — liveness; returns 200 `{"ok":true}` once the process is up,
  and 503 `{"ok":false,"unhealthy":[…]}` only while a vault's sync is down:
  the vault is `failed`, or it has failed `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD`
  (default 3) `ob sync` attempts in a row without one recovering. Each
  `unhealthy` entry names the vault's `slug`, `reason` (`failed` or
  `failed_attempts`), `state`, `consecutiveFailures`, and `lastError`. Never
  reflects indexer state. Wired into the image's `HEALTHCHECK`.
- `GET /readyz` — readiness **and** the aggregate status surface. Returns
  `{ok, vaults, indexers}` on both paths, and 200 only when at least one vault
  is configured, every configured vault is `running`, and every configured
  vault's indexer is `ready`. Otherwise 503, with the same body.
- `GET /metrics` — text/plain Prometheus exposition. **Planned, not
  implemented yet**; alerting keys on `/readyz` in the meantime.

The image's `HEALTHCHECK` deliberately probes `/healthz` rather than
`/readyz` so a long initial scan doesn't flap the container as unhealthy.
It does mark the container `unhealthy` during a persistent sync outage;
plain Docker only reports that, it does not restart on it. Orchestrators
that want readiness-gated traffic should configure their own probe against
`/readyz`.

> **The Kubernetes liveness probe MUST stay pointed at `/healthz`.** Do not
> "improve" the deployment by repointing it at `/readyz`, which fails during
> every startup scan and every transient reconnect. `/healthz` fails only
> when a vault is `failed` or has failed `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD`
> attempts in a row without recovering — about 15 minutes of continuous
> wedge at the defaults (three 5-minute stall kills). By then in-process
> retries have demonstrably not brought sync back, so restarting the pod is
> the backstop. The container is a single process hosting the HTTP API *and*
> every vault child, so that restart takes the API and every healthy vault
> with it; until it happens the API keeps serving reads and writes for every
> vault, sync down or not. Set `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD=0` for the
> old always-200 behaviour. `/readyz` is the readiness probe and the alerting
> surface; `/healthz` is the restart decision.

#### Recognizing a stalled vault

An `ob sync --continuous` child can stop making progress while staying alive
and never exiting. The supervisor watches each vault's upstream `sync.log` and
treats prolonged silence as a crash: SIGTERM, then SIGKILL 10 seconds later,
then the ordinary restart backoff. Restarts of the child continue indefinitely unless
`OB_SYNC_MAX_STALL_KILLS` or `OB_SYNC_MAX_CRASHES` is set; reaching a
configured ceiling puts the vault in `failed`, where restarts stop and both
`/readyz` and `/healthz` report 503 with the vault listed.

What to look at in the `/readyz` body, per vault:

- **`lastSyncActivityAt`** — epoch-ms mtime of the vault's `sync.log` as of the
  last poll. A value far in the past is the primary signal; during a wedge it
  stays pinned at the moment the child stopped writing.
- **`watchdog.stallKills`** — cumulative stall kills for that vault over the
  process lifetime. Climbing means the vault keeps wedging and getting
  replaced.
- **`consecutiveFailures`** — `ob sync` attempts (exits and stall kills) in a
  row since the last one that recovered, i.e. showed sync-log activity at
  least 5 minutes after it spawned. It reads `0` again as soon as the running
  attempt recovers. At `OB_HEALTHZ_SYNC_FAILURE_THRESHOLD` it fails
  `/healthz`.
- **`lastError`** — reads `sync stalled: no sync.log activity for <N>ms (last
  activity <timestamp>)` after a stall kill, and — only when a ceiling is
  configured — `sync stall-loop: 3 stall kills within 3600000ms` once it is
  reached. That is what tells a
  stalled vault apart from a crashed one without reading logs.
- **`watchdog.state`** — `armed` (log resolved, stall detection active),
  `tailing` (resolved, kill disarmed via `OB_SYNC_STALL_TIMEOUT_SECONDS=0`),
  `resolving` (no log resolved for the current child — the vault is
  *unprotected*, though not unhealthy), or `disabled`. A `resolving` watchdog
  never affects the `/readyz` status code; it is a loss of the safety net, not
  a loss of service, and it is worth its own alert.

> A **fresh** `lastSyncActivityAt` proves only that the child is still
> *writing*, not that it is syncing. A vault stuck in a
> `Disconnected` → `Waiting to connect to server` → `Connecting...` reconnect
> loop keeps its log mtime current while syncing nothing, and the watchdog
> will not kill it. The watchdog detects total silence, not lack of progress.

The recommended rollout on a new deployment is
`OB_SYNC_STALL_TIMEOUT_SECONDS=0` for one cycle: resolution, tailing, and
`lastSyncActivityAt` all keep working, so you can see the real workload's
write cadence before arming the kill.

### Scoped MCP sessions

The MCP mount takes an optional scope in the URL path. A scoped session is
confined to one vault and one folder inside it, and that folder is presented
to the client **as if it were the vault root** — every path the client sends
and every path it receives is relative to the folder, and the client is never
told what the folder is.

| URL | Session sees |
|-----|--------------|
| `/mcp` | Every configured vault, addressed by `vault` + vault-relative path. Unchanged. |
| `/mcp/<slug>` | Vault `<slug>` only, whole-vault paths. |
| `/mcp/<slug>/<folder>/<subfolder>` | Vault `<slug>`, rooted at that folder. |

The intended use is **memory per agent**: give each agent its own folder in a
shared vault and hand it a scoped URL, with no server-side provisioning — no
registry, no credentials, nothing to create before an agent connects.

```jsonc
// agent "claude-1"
{ "mcpServers": { "memory": { "type": "http", "url": "https://ob.example/mcp/v/agents/claude-1" } } }
// agent "claude-2"
{ "mcpServers": { "memory": { "type": "http", "url": "https://ob.example/mcp/v/agents/claude-2" } } }
```

Each agent then writes `write_file { path: "decisions.md", … }` and searches
its own notes without seeing — or overwriting — the other's, and without
carrying its own folder name in any prompt, note body, or search filter. In a
scoped session the `vault` argument is optional and defaults to the session's
vault; `search` results, `list` pages, resource `obvault://` URIs, and
error messages are all folder-relative. The `vault_status` document and chunk
counts are the exception: they come from the per-vault indexer and stay
vault-wide.

The scope binds at `initialize` and is checked on every later request, so a
session id issued for one scope is rejected on another. `..`, absolute paths,
percent-encoded separators, hidden (leading-dot) segments, and a scope folder
that is a symlink out of the vault are all refused; a scope folder that does
not exist yet is fine — it lists as empty and is created on first write.

> **Scoping is not an authentication or authorization boundary.** The server
> has no auth (see the [MCP Server spec](docs/specs/mcp-server/index.md)), so
> anything that can reach `/mcp/v/agents/claude-1` can also reach `/mcp` and
> address the whole vault. Scoping confines a *cooperating* client that was
> configured with a scoped URL; it does not defend against a hostile one. Put
> the listener behind your own authenticated proxy if the network is not
> trusted.

## Specs

The system is fully spec-driven. Every behavior the running container exposes
is described in one of these documents:

- [Architecture](docs/specs/architecture/index.md) — single-process topology,
  runtime, configuration, container shape, and standing testing/lint
  conventions every other spec inherits.
- [Obsidian Sync](docs/specs/obsidian-sync/index.md) — auth-token bootstrap
  and per-vault `obsidian-headless` child-process supervision.
- [Vault Indexer](docs/specs/vault-indexer/index.md) — chokidar watcher,
  Markdown chunker, embedding providers, and per-vault LanceDB store.
- [REST API](docs/specs/rest-api/index.md) — vault-scoped HTTP CRUD over
  arbitrary files (`/v1/vaults/:slug/files/*path`), folder creation
  (`PUT /v1/vaults/:slug/folders/*path`), type-agnostic listing and deletion of
  files and folders (`GET /v1/vaults/:slug/paths`,
  `DELETE /v1/vaults/:slug/paths/*path`), exact-text grep over text files
  (`POST /v1/vaults/:slug/grep`), plus natural-language search over Markdown
  and tag listing.
- [MCP Server](docs/specs/mcp-server/index.md) — Streamable HTTP/SSE MCP
  server mirroring the REST surface as MCP tools and resources.

Change documents under [`docs/changes/`](docs/changes/) describe how the
project got from greenfield to today.

## Development

Every tool version lives once, in `mise.toml`: Bun, Node, `obsidian-headless`,
hadolint, actionlint, shellcheck, zizmor and lychee, and the minimum mise
version. `package.json` pins the npm dependencies (`@biomejs/biome`, `oxlint`,
`knip`, `@ast-grep/cli`, `typescript`, runtime deps). The `Dockerfile` writes the
Bun and Node versions and digests in its `FROM` lines and keeps an
`OBSIDIAN_HEADLESS_VERSION` argument; `test/tool-versions.test.ts` fails when
any copy of a version differs from `mise.toml`. `bun add` and `bun update`
take no version published less than 7 days ago (`minimumReleaseAge` in
`bunfig.toml` and `site/bunfig.toml`), except `@fx/ui`, the owner's own
package, which `site/` takes as soon as it is published; Dependabot proposes
updates weekly with the same 7-day wait and the same exception. CI installs its tools from `mise.toml` too.

`mise install` installs the tools but does not put them on the `PATH`. Either
activate mise in your shell (`mise activate`, see the mise documentation), or
run each command through `mise exec --` as below; the commands further down
assume one of the two.

```bash
mise install                    # install every pinned tool
mise exec -- bun install        # resolve deps from bun.lock
mise exec -- bun run check      # everything CI checks, see below
```

### Quality gates

`bun run check` runs every check CI runs other than building the image and
the landing site (the site's install needs a GitHub Packages token), uploading
coverage and checking the PR title. CI calls the same scripts, so a tree that
passes it locally passes those checks in CI:

```bash
bun run check:static # lint, types, actionlint, zizmor, lychee, bun audit, test/docs/ + test/site/
bun run check        # check:static, then the full suite with the coverage gate
bun run test:cov     # full test suite + 100% coverage gate on src/
```

`make build` (the default target) runs `bun run check`:

```bash
make build           # bun run check
make static          # bun run check:static
make test            # tests + coverage only
make image           # sudo docker build -t ob:dev .   (local sanity build)
```

The Docker targets run `docker` through `sudo`. `make image SUDO=` runs it
without, for a user in the `docker` group or with rootless Docker; the
[Docker E2E test](#docker-e2e-test) does the same with `OB_DOCKER_SUDO=""`.

### Releases and image publishing

Releases and image publishing are fully automated — there is no
`make image-push` ceremony any more. One GitHub Actions workflow,
`.github/workflows/ci.yml`, checks every pull request, every push to `main`
and every `vX.Y.Z` tag, and its `gate` job passes only when every check that
applies passed. Nothing is published from a commit whose `gate` failed:

- **Merge to `main`** → `publish` pushes the image that `image` built and
  smoke-tested in the same run as `ghcr.io/fx/ob:main` (rolling) and
  `ghcr.io/fx/ob:sha-<short>` (immutable). A merge that changes only docs or
  the site builds no image and republishes nothing. `release` runs
  release-please, and `deploy-site` deploys the landing site when it changed.
- **Merge the release-please PR** → release-please cuts a `vX.Y.Z` git tag;
  the tag's own run runs every job that applies to a tag (all but the
  pull-request `title` check) and publishes `ghcr.io/fx/ob:X.Y.Z`,
  `ghcr.io/fx/ob:X.Y`, `ghcr.io/fx/ob:X`, and updates `ghcr.io/fx/ob:latest`.

Pinning guidance for consumers:

| Tag | Use when |
|-----|----------|
| `:X.Y.Z` (e.g. `:1.5.0`) | You want exactly one immutable build. The strongest pin. |
| `:X.Y` (e.g. `:1.5`) | You want patch updates inside a minor line. |
| `:X` (e.g. `:1`) | You want minor + patch updates inside a major line; a breaking change moves to the next major. |
| `:latest` | You always want the newest stable release. |
| `:main` | You want the tip of `main` (rolling). Useful for testing pre-release fixes; not for production. |
| `:sha-<short>` | You want to pin a specific commit on `main`. |

The Makefile targets above are still useful for local sanity builds; they
are not part of the release path.

#### Repo secrets the release path needs

| Secret | Required | Purpose |
|--------|----------|---------|
| `RELEASE_PLEASE_TOKEN` | yes | A fine-grained PAT limited to this repository's contents and pull requests, used by the `release` job of `ci.yml`. The default `GITHUB_TOKEN` cannot start other workflow runs, so a release PR or `vX.Y.Z` tag it created would never run CI, and the semver image tags `:X.Y.Z` / `:X.Y` / `:X` / `:latest` would never be published. There is no fallback: `release` fails when the secret is missing. A GitHub App installation token does not fit, because it expires an hour after it is made. |

`bun run lint` runs Biome, oxlint, knip, the import check (`bun run lint:imports`,
which checks the dependency direction on resolved paths), the ast-grep rules under
`rules/`, the comment check and `hadolint Dockerfile`. The comment check, `bun run lint:comments`,
fails on any comment in a tracked code or config file (ast-grep for parsed
languages, `git grep` for the rest and for ast-grep's own ignore directive); see
[Code Comments](docs/specs/architecture/index.md#code-comments) for what it
covers and the few directives it allows. `bun run lint:workflows` runs
actionlint and zizmor over `.github/` (zizmor reads `.github/zizmor.yml`), and
`bun run lint:links` runs lychee offline over every tracked Markdown file and
fails on a link to a missing file or anchor, and `bun run audit` fails on any
advisory of level high or above. hadolint, actionlint, shellcheck, zizmor and
lychee come from `mise install` and are found only with mise activated or
under `mise exec --`.

The tests under `test/docs/` hold the documents to the code: the environment
tables here and in the architecture spec, and `.env.example`, against the
variables `src/config` reads and their defaults; the REST route headings and
the code-and-status table against the routes the server holds and
`src/http/errors.ts`; the MCP tool table against the registered tools; live
response bodies against the response schemas; and `docs/index.yml` and
`docs/index.md` against the specs and change documents. See
[Documentation checks](docs/specs/architecture/index.md#documentation-checks).

### Docker E2E test

`test/docker.test.ts` builds the production image, starts it with a stub `ob`
first on its `PATH`, waits for `/healthz` and `/readyz`, writes a note over
REST and finds it through search with the real embedding model, and checks
`ob --help` and that the image runs as uid 1000. CI's `image` job runs it
against the image it then publishes. It is gated behind `DOCKER_E2E=1` so the
default `bun test` suite skips it (no daemon required). `OB_IMAGE_PREBUILT=1`
uses an existing `ob:test` image instead of building one, `OB_E2E_MODELS`
names a directory to keep the downloaded model in between runs, and
`OB_DOCKER_SUDO=""` runs `docker` without `sudo`. The test hands that
directory and everything in it to the image's uid 1000 for the run and
back to the calling user afterwards (both through a root container, no
mode is changed), so give it a directory used for nothing else. An empty
value counts as unset, and the test refuses, before any `docker` call,
a directory that is `/`, your home directory or one containing it, or
the repository, a directory inside it or one containing it. Links are
judged by where they lead, a dangling one or a chain included, and a
link loop is refused; a directory inside your home directory, such as
CI's `$HOME/.cache/ob-models`, is fine. With a
rootful daemon it hands it back as your own uid and gid; with rootless
Docker, where root in a container is you on the host, as `0:0`. A daemon
with `userns-remap` maps both to subordinate ids, so the test refuses to
run against one. To exercise it locally:

```bash
sudo service docker start
DOCKER_E2E=1 bun test --no-env-file test/docker.test.ts
```
