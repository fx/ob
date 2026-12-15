# Vault Indexer

## Overview

The vault indexer watches each on-disk vault directory for Markdown changes, splits notes into semantic chunks, embeds those chunks with a pluggable embedding provider, and stores the result in an embedded LanceDB table — one table per vault. It is the read path behind natural-language search and keeps itself eventually consistent with the working tree owned by `ob sync`.

In v1 the indexer covers Markdown only (`.md` / `.markdown`). Binary files (images, PDFs, audio, attachments) are stored on disk and round-tripped through `ob sync` and the REST `files` surface, but they are NOT embedded or returned by `search`. Image/PDF embeddings are a future change.

## Background

- LanceDB is an embedded vector store usable directly from TypeScript via `@lancedb/lancedb`. There is no separate database process.
- For v1 the default embedder MUST be `Xenova/all-MiniLM-L6-v2` via `@huggingface/transformers` (Transformers.js), 384-dim, fully in-process. OpenAI-compatible HTTP embedders MUST be selectable via env (`EMBEDDING_PROVIDER=openai`).
- Related specs: [Architecture](../architecture/), [Obsidian Sync](../obsidian-sync/), [REST API](../rest-api/).

## Requirements

### Indexable paths

> The `isIndexablePath` predicate and the drop guard below were introduced by change [0019](../../changes/0019-unified-list-and-delete.md), whose deletes use both. Change [0020](../../changes/0020-move-and-copy.md) adopted the predicate in the scan, the watcher, the pipeline, and every direct reindex, and added the startup sweep.

Indexability is always evaluated against the real vault root with the vault-relative path, never against a scoped root: a session scoped to `node_modules/pkg` sees `note.md`, but the path that is judged is `node_modules/pkg/note.md`, which is not indexable. The predicate is therefore reached through the indexer, which already deals in vault-relative paths, as `Indexer.isIndexable(slug, path)`; service code never calls it with its own (possibly scoped) root, and a scoped session's wrapper prefixes the path exactly as it does for `reindex` and `drop`.

One predicate, `isIndexablePath`, decides what the index may hold, and the initial scan, the watcher, the pipeline, and every direct `reindex` (writes, moves, copies, link rewrites) MUST all apply it — inside `reindex`, not before it: every writer calls `reindex` for every path it writes, and `reindex` itself indexes the path or, if it is not indexable, drops its rows — so no route into the index admits a path another route would refuse. A vault-relative path is indexable iff all of these hold:

- its extension is `.md` or `.markdown`, case-insensitively;
- no segment starts with `.` (which covers `.obsidian/`, `.trash/`, and dotfiles at any depth);
- no segment is `node_modules`;
- the entry is a regular file, and neither it nor any folder between it and the vault root is a symlink, checked without following links at the moment the file is read.

A path that fails the rule is never embedded or stored, whichever route it arrived by, and a reindex of such a path drops any rows it has rather than indexing it.

The check and the read are one sequence. The rule is checked, the file is opened without following a leaf link and without blocking, and the open file must be a regular file, so a FIFO or device at a note's path never stalls the indexer while it holds the path's lock. The rule is then checked again and the open file's identity compared with the path's; a mismatch means a parent was swapped after the first check, and the path is treated as not indexable. A swap made and undone again inside the residual instant between the checks and the open is outside the [threat model](../rest-api/index.md#path-operations). A filesystem error inside either check (the path vanished, a parent became a file, a folder on the path cannot be searched) means not indexable, and so does an open that finds the path gone, a parent no longer a folder, or the leaf a symlink; a reindex then drops the path's rows rather than keep content that is not there. Any other error opening or reading the file, such as a note that cannot be read, is not a verdict: a reindex rejects and is counted as an indexer error, the startup scan skips the file, and either way the path's rows stay as they were.

The rule gates only what is *added* to the index. Drops are never gated by it — a path that has just been moved away or deleted fails its filesystem half by definition, and dropping a path that has no rows is a no-op — and are guarded only by whether an indexable note exists at the path at drop time:

- **Drop guard.** A removed path's rows are kept only if what exists at that path when the drop runs is indexable (`isIndexablePath` is true): a note recreated in the meantime, whose rows are kept pending the writer's or the watcher's reindex (eventually consistent). In every other case — nothing there, or something non-indexable such as a symlink, a folder, or a file under a now-hidden name — the rows are dropped, because nothing will ever reindex them. For ob's own operations the check and the drop happen under the path's write lock. This applies to every removed path, and to no other drop: a deleted file, each indexed path under a deleted folder, each old path of a moved file or folder, and every path the watcher reports as unlinked.
- **Overwritten destination — not subject to the drop guard.** The one drop of a path that still exists: an `overwrite` move or copy replaced its content, and the drop of its old rows is unconditional — it runs under the destination's lock immediately before that same path is reindexed, without checking what exists there, because what exists there is exactly the replacement being indexed.
- **Reindex of a non-indexable or missing path.** It drops the path's rows, as stated above.

The watcher follows the same split. It prunes directories while traversing — a hidden directory, a `node_modules` directory, and a symlinked directory are never descended into — by the segment and symlink parts of the rule, not by the file predicate, which would reject every directory. It applies `isIndexablePath` to `add` and `change` events: an indexable path is reindexed, and a non-indexable one has any rows it still holds dropped, rather than being ignored, so a note replaced by a symlink loses its rows whichever event reports the replacement. It handles `unlink` by dropping the path's rows under the drop guard.

#### Scenario: Note replaced by a symlink loses its rows

- **GIVEN** indexed `notes/a.md`
- **WHEN** `notes/a.md` is replaced by a symlink of the same name (through a folder move that brings one in, or by an outside writer)
- **THEN** the rows for `notes/a.md` are dropped — by the drop guard, or by the watcher's `add` / `change` handling of the now non-indexable path — and nothing is indexed through the link

#### Scenario: Symlinked note is never indexed

- **GIVEN** a folder in the vault containing a symlink `ref.md` to a Markdown file outside the vault
- **WHEN** the watcher reports `ref.md` (for example after the folder is moved through the API), or a direct `reindex` is called for it
- **THEN** no row for that path is written and the outside file's content is never embedded

### Watcher

- For each configured vault, the indexer MUST watch `<DATA_DIR>/vaults/<slug>/` recursively with `chokidar` (or the Bun-native equivalent if it covers add/change/unlink semantics on Linux — to be confirmed in Change 0003).
- The watcher MUST prune and filter exactly as [Indexable paths](#indexable-paths) states — directories pruned by segment and symlink, `add` / `change` reindexing an indexable path and dropping a non-indexable one's rows, `unlink` dropping under the drop guard — and MUST NOT follow symlinks while watching.
- The watcher MUST coalesce events on the same path within a 250 ms debounce window.
- The watcher MUST handle `add`, `change`, and `unlink` events. Renames MUST be observable as `unlink` followed by `add` (chokidar default).

#### Scenario: New note created

- **GIVEN** the indexer is running for vault `v`
- **WHEN** a file `/data/vaults/v/notes/foo.md` is written
- **THEN** within 1s, a row set for `path = "notes/foo.md"` exists in the `v` LanceDB table

#### Scenario: Note deleted

- **GIVEN** previously indexed `notes/foo.md`
- **WHEN** the file is deleted
- **THEN** within 1s, all rows where `path = "notes/foo.md"` are removed from the `v` table

#### Scenario: Hidden file ignored

- **GIVEN** the indexer is running
- **WHEN** `/data/vaults/v/.obsidian/workspace.json` is written
- **THEN** no LanceDB write occurs and no embedder call is made

### Initial scan

- On startup (after `ob sync-setup` succeeds for a vault), the indexer MUST perform an initial scan of the vault directory.
- The scan MUST visit only [indexable](#indexable-paths) paths.
- Before a vault is reported ready, the indexer MUST reconcile its existing rows: every indexed path that fails `isIndexablePath` at that moment — including a path whose file is gone, and a path that is now a symlink, such as rows a pre-0020 watcher indexed through a symlink — has its rows dropped under the drop guard. This sweep runs on every start, so rows orphaned while ob was stopped are cleared too.

#### Scenario: Persisted symlink-derived rows are dropped at startup

- **GIVEN** a store holding rows for `notes/ref.md`, which on disk is a symlink to a Markdown file outside the vault (rows written by an earlier version whose watcher followed symlinks)
- **WHEN** the indexer starts
- **THEN** before the vault is reported ready, the rows for `notes/ref.md` are gone and no embedding call is made for it
- The scan MUST compare each file's `mtime_ms` and `sha256` against the latest indexed row for that path. Files whose `sha256` matches MUST be skipped (no embedding call). A file whose `mtime_ms` equals the stored one is skipped without being read, so a restart with no changes neither reads nor hashes the vault; only a file whose `mtime_ms` differs is read and its `sha256` compared.
- The scan MUST run with bounded concurrency (default 4 files in flight) to avoid swamping the embedder.
- The scan MUST mark `/readyz` as ready for that vault only after the initial scan completes.

#### Scenario: Restart with no changes

- **GIVEN** a vault that was fully indexed before the previous shutdown
- **WHEN** the process restarts
- **THEN** the initial scan completes without invoking the embedder
- **AND** `/readyz` reports 200 within seconds

### Reindex

Every reindex of an [indexable](#indexable-paths) path does only the work its content change needs, whichever route called it: the watcher, the initial scan, or a direct `reindex`.

- **Unchanged content.** When the file's `sha256` equals the one stored for the path, the reindex MUST stop before the note is chunked: no embedding call, no store write. The path's rows, their `mtime_ms`, `lastIndexedAt` and the chunk count stay as they were, the path still counts as a document, and the reindex resolves `{ indexed: true }`. If the stored fingerprint cannot be read, the reindex goes on as for changed content.
- **Changed content.** The note is chunked, and a chunk whose `embed_text` is exactly the `embed_text` of a row stored for the same path MUST reuse that row's vector. Only the other chunks are sent to the embedder. All of the path's rows are then replaced in one write, as before. Nothing is reused across paths: `embed_text` starts with the path, so a moved or copied note is embedded in full.
- A stored vector that is all zeros, or whose length is not the embedder's dimension, MUST NOT be reused; its chunk is embedded.
- If the path's stored vectors cannot be read, nothing is reused: every chunk is embedded and the reindex completes as usual. The failed read does not fail the reindex and is not counted in `IndexerStatus.errors`, but it MUST be logged at warn level with the vault, the path and the error, so a read that keeps failing, and the full re-embedding it causes, is visible.

#### Scenario: Watcher event after an API write

- **GIVEN** an indexed vault `v`
- **WHEN** `notes/a.md` is written through the API, which reindexes it before responding, and the watcher then reports the same write
- **THEN** the chunks of `notes/a.md` are embedded once, by the API write's reindex
- **AND** the watcher's reindex makes no embedding call and no store write

#### Scenario: Append to a long note

- **GIVEN** indexed `notes/log.md`, which chunks into many sections
- **WHEN** a paragraph is appended to its last section and the note is reindexed
- **THEN** only the chunks whose `embed_text` matches no row stored for `notes/log.md` are sent to the embedder — for an append at the end, the last chunk or chunks
- **AND** every other chunk is written with its stored vector

#### Scenario: Stored vectors cannot be read

- **GIVEN** indexed `notes/a.md`, and a store that fails to read the stored vectors of `notes/a.md`
- **WHEN** `notes/a.md` changes and is reindexed
- **THEN** every chunk of `notes/a.md` is embedded and its rows are replaced
- **AND** the reindex resolves `{ indexed: true }`, `IndexerStatus.errors` is unchanged, and a warning names the vault, `notes/a.md` and the error

### Chunker

- The chunker MUST split a Markdown note into chunks rooted at headings.
- Each chunk MUST contain: the heading-path (e.g. `["H1 Title","H2 Subsection"]`), the chunk body text, and the chunk index within the file.
- A chunk's text MUST NOT exceed 1500 characters. If a heading section exceeds the limit, the section MUST be split into multiple chunks at paragraph boundaries.
- A section whose root-level children are ≥ 70% top-level list items of a single list MUST be treated as a **flat-list section**. For flat-list sections, each top-level list item (together with its nested children) MUST become its own chunk rather than being packed with sibling bullets into a single ≤1500-char chunk. A single top-level item that itself exceeds 1500 chars MUST fall back to the paragraph-boundary splitter. A section with more than one top-level list is never a flat-list section. This rule prevents per-bullet signal dilution in task-list / inbox / daily-log files where unrelated bullets share a heading.
- Frontmatter (YAML between `---` fences at the top) MUST be parsed out and stored on each chunk as `frontmatter` (object), but MUST NOT be embedded. YAML dates are stored as ISO 8601 strings.
- Wikilink targets (`[[Note Name]]`) and inline tags (`#tag`) MUST be extracted and stored on each chunk for filtered search. A wikilink's target is its text before any `|` or `#`, trimmed (`[[Name#Section|alias]]` targets `Name`); an empty target is not a link. An inline tag is a `#` at the start of a line or after whitespace, followed by a letter or digit and then any letters, digits, `_`, `-` or `/`; nothing inside inline or fenced code is a tag, and a `#` inside a URL is not one.
- Each chunk MUST carry an `embedText` field — the text that is sent to the embedder AND indexed for full-text search. `embedText` MUST be composed as `<path>\n<headingPath joined by " > ">\n\n<text>` (heading-path line omitted when empty). The plain `text` field MUST remain the body alone so search hits return clean snippets. `embedText` is what the FTS index in [Search relevance](#search-relevance) tokenizes, so path tokens (e.g. `Alice` in `entities/Alice Example.md`) and heading tokens (e.g. `Tasks > Work`) become first-class lexical signal.

### Embedder

- The embedder MUST expose one async function: `embed(texts: string[]): Promise<Float32Array[]>` returning vectors of provider-fixed dimension.
- The provider abstraction MUST live in `src/embeddings/` with one file per provider.
- The default provider (`transformers`) MUST load `Xenova/all-MiniLM-L6-v2` via `@huggingface/transformers`, cache to `<DATA_DIR>/models/`, and run on CPU.
- The OpenAI provider MUST POST to `${OPENAI_BASE_URL ?? "https://api.openai.com"}/v1/embeddings` with `model = EMBEDDING_MODEL`, batched at ≤ 96 inputs per request, and exponentially back off on 429/5xx (initial 1s, factor 2, cap 30s, max 5 attempts).
- The embedder MUST batch chunks coming from the watcher: if multiple chunks arrive within a 100 ms window, they MUST be sent in a single `embed` call.
- An `embed` call MUST return exactly one vector per text sent. When it returns more or fewer, the whole batch fails: every reindex with chunks in that batch rejects and is counted in `IndexerStatus.errors`, each of their paths keeps its existing rows, and nothing from the batch is stored. A missing vector is never replaced by a zero vector or any other stand-in.

### LanceDB store

- One table per vault, named by slug, located under `<DATA_DIR>/lancedb/`.
- The table schema MUST be:

```text
id            string   PK   (path + "#" + chunk_index)
path          string        (relative to vault root, forward slashes, no leading slash)
chunk_index   int32
heading_path  list<string>
text          string        (display body; what hit snippets render)
embed_text    string        (composed: path + heading_path + text; embedded AND FTS-indexed)
frontmatter   string        (JSON-serialized object; empty string if none)
links         list<string>  (wikilink targets)
tags          list<string>
mtime_ms      int64
sha256        string        (sha256 of full note bytes)
vector        fixed_size_list<float32, DIM>
```

- `DIM` is fixed by the embedding model (384 for the default). A switch of model rebuilds the store, as the embedding-model record below states. A configured vault's table whose vector dimension still differs from the embedder's fails startup at the dimension check in the startup order below. That remains possible only where the record cannot see the switch: a store with no record yet, or a model that now returns another dimension under the same provider and model id.
- The chunker pipeline is versioned. The indexer MUST persist a `pipeline_version` integer alongside the LanceDB store (sidecar file `<DATA_DIR>/lancedb/.pipeline_version` is RECOMMENDED). On open, a mismatch between the on-disk version and the code's current version MUST trigger a full re-chunk + re-embed of every vault — drop the per-vault tables and rebuild from the working tree. This is how a chunker change ships safely without manual operator intervention. A missing sidecar, or one that does not hold a plain integer, triggers the rebuild too. An on-disk version newer than the code's is the exception: startup MUST fail with an error naming both versions before any table is dropped or row touched, because an older binary rebuilding a newer index would destroy it.
- The indexer MUST record which embedding model built the store, in a second sidecar, `<DATA_DIR>/lancedb/.embedding_model`. The record holds the provider (`EMBEDDING_PROVIDER`) and the model id in effect (`EMBEDDING_MODEL`, or the provider's default when it is unset), and nothing else: it MUST NOT hold the base URL, an API key, or any other credential. It is replaced atomically, so it is never seen half-written. At startup the record is compared with the configured provider and model id:
  - **Same:** nothing is rebuilt for the model.
  - **Different:** every table in the store MUST be dropped, including the tables of vaults that are no longer configured, and each configured vault is rebuilt from its working tree. If the process stops after the drop and before the new record is written, the next start finds the old record and drops again.
  - **Missing:** the current provider and model id are adopted and nothing is rebuilt for the model, so the first start after upgrading to a version that keeps the record does not re-embed every vault. The record is written only after the dimension check of the startup order, so on a mismatch startup fails and the record stays missing.
  - **Malformed:** a record that is read but does not hold a provider and a model id leaves the model unknown, and it is treated as different.
  - **Read fails:** when a record exists but cannot be read (a permission or I/O error), startup MUST fail before any table is dropped or any sidecar written.
- Startup MUST run in this order: probe the embedder; refuse an on-disk pipeline version newer than the code's, before the model record is read or any table is touched; read the model record; drop whatever a pipeline-version or model mismatch requires; check the vector dimension of every configured vault's table that still exists against the embedder's, failing with a clear message naming both dimensions on a mismatch; write both sidecars last; only then open the vaults. A failed probe, a refused version, a failed read of the record, or a failed dimension check leaves both sidecars and every table as they were, and creates no table and writes no row.
- A vector index MUST be created on `vector` once a vault has ≥ 256 rows.
- A full-text index MUST be created on `embed_text` once a vault has ≥ 256 rows. The tokenizer MUST be `simple` with `lowercase`, English `stem`, and `removeStopWords` enabled. See [Search relevance](#search-relevance) below.
- Updates to a path MUST be performed as: `DELETE WHERE path = ?` then `INSERT` the new chunks. Updates MUST be transactional from the perspective of search (no partial result visible).

#### Scenario: Embedding model switched

- **GIVEN** a store built with `EMBEDDING_PROVIDER=transformers` and its default model (384-dim), holding a table for the configured vault `v` and one for `old`, a vault no longer configured
- **WHEN** the process restarts with `EMBEDDING_PROVIDER=openai` and `EMBEDDING_MODEL=text-embedding-3-small` (1536-dim)
- **THEN** both tables are dropped before any vault is opened, and `v` is rebuilt from its working tree with 1536-dim vectors
- **AND** the record names `openai` and `text-embedding-3-small`, and startup does not fail on the dimension

#### Scenario: First start after an upgrade

- **GIVEN** a store with tables and a current pipeline version but no embedding-model record, written by a version that kept none
- **WHEN** the process starts with the provider and model that built the store
- **THEN** the record is written with that provider and model id and no table is dropped
- **AND** the initial scan makes no embedding call for notes that have not changed

#### Scenario: First start after an upgrade, with a model of another dimension

- **GIVEN** a store with 384-dim tables and no embedding-model record
- **WHEN** the process starts with a model whose vectors are 1536-dim
- **THEN** startup fails with `embedding dimension mismatch: table=384 provider=1536` and exits non-zero
- **AND** no table is dropped, no row is written, and the record is still missing

#### Scenario: Model record cannot be read

- **GIVEN** a store with tables and an embedding-model record that exists but cannot be read
- **WHEN** the process starts
- **THEN** startup fails with an error naming the record
- **AND** no table is dropped and neither sidecar changes

#### Scenario: Same model id, different dimension

- **GIVEN** a store whose record names the configured provider and model id, with 384-dim tables
- **WHEN** the process restarts and the embedder now returns 1536-dim vectors under that same model id
- **THEN** the indexer logs `embedding dimension mismatch: table=384 provider=1536` and exits non-zero
- **AND** does not write any rows, and creates no table for a configured vault that had none, even one listed first

#### Scenario: Newer on-disk pipeline version

- **GIVEN** a store whose pipeline version is newer than the code's, and whose embedding-model record names a model other than the configured one
- **WHEN** the process starts
- **THEN** startup fails with an error naming both pipeline versions
- **AND** no table is dropped and neither sidecar changes

### Search relevance

Pure-vector retrieval over a 384-dim local model (`Xenova/all-MiniLM-L6-v2`) underperforms on two query shapes that real users hit constantly:

1. **Proper-noun / verbatim queries** ("Promote Alice to Principal next year") where lexical match exists but semantic overlap is low.
2. **Single-source dominance** where a query about one topic returns 6–7 chunks of one file, hiding other relevant files.

The indexer MUST address these via four cooperating mechanisms.

The relevance evaluation (`test/relevance/`) runs a seed query set over a fixture vault and logs recall@1, recall@5 and MRR without asserting them; only its required cases, such as the verbatim query landing top-1, fail the build.

#### Hybrid retrieval

- `Indexer.search` MUST support three retrieval modes selected by an `opts.mode` argument: `"hybrid"` (default), `"vector"`, `"fts"`.
- In `hybrid` mode the indexer MUST execute a vector search and a full-text search (over `embed_text`) in parallel, then fuse the two ranked lists via Reciprocal Rank Fusion (RRF, k=60). LanceDB's bundled RRF reranker (`@lancedb/lancedb/rerankers/rrf`) MAY be used.
- Both arms MUST return up to `max(60, 3 × limit)` candidates so the fusion has headroom before the final cut.
- The fused score MUST be exposed as `SearchHit.score` (already in `(0, 1]`); per-arm scores MAY be exposed in `SearchHit.scores` (object keyed by arm name) for debugging.
- `vector` and `fts` modes MUST execute only their named arm — useful for evaluation and for clients that need one-or-the-other behavior.

#### Diversification (MMR)

- The fused candidate list MUST be diversified via Maximal Marginal Relevance before the final `limit` cut. The diversification axis MUST be source `path` (so multiple chunks of one file compete with each other for slots).
- The MMR mixing parameter MUST default to `λ = 0.5` and MUST be tunable via `opts.mmrLambda` (range `[0, 1]`; `1` = pure relevance, `0` = pure diversity).
- A single `path` MUST NOT contribute more than `opts.maxPerPath` hits (default 3) in the returned list.

#### Score threshold

- `Indexer.search` MUST accept `opts.threshold` (range `[0, 1]`). Hits with `score < threshold` MUST be dropped from the returned list.
- The default threshold MUST be `0` (no filtering). Callers wanting confident-only results pass an explicit value.
- The threshold MUST apply AFTER fusion and MMR (so it gates the final ordering, not raw arm scores).

Scores are absolute: none is normalised by the best hit of the current query, which would score the top hit of every non-empty query `1` and make `threshold` filter nothing on a weak query. A `vector` hit scores `1 / (1 + distance)`; an `fts` hit scores `s / (1 + s)` of its full-text relevance `s`, or `r / (1 + r)` with `r = 1 / (k + rank)` when the engine reports no usable relevance; a `hybrid` hit scores its RRF sum divided by the largest sum the arms run could give (`arms / (k + 1)`).

Ordering is deterministic. Each arm is ranked by its own score, never by the order rows come back in: an un-indexed full-text search (below 256 rows) returns rows in storage order, which varies with write concurrency. Every tie, within an arm or after fusion, breaks on `path#chunk_index` in code-unit order, so the same index and query always give the same order.

#### Scenario: Verbatim query lands on the verbatim chunk

- **GIVEN** indexed `self/tasks.md` containing the line `Promote Alice to Principal next year`
- **WHEN** the client searches `mode: "hybrid"`, `query: "promote Alice to Principal next year"`
- **THEN** the top-1 hit's `path` is `self/tasks.md`
- **AND** its `text` contains the verbatim line

#### Scenario: MMR caps per-source dominance

- **GIVEN** a query whose vector arm would return 8 chunks of `acme/2026/reviews/manager/alice-example.md` in the top 10
- **WHEN** the client searches with default `maxPerPath: 3`
- **THEN** the returned list contains at most 3 chunks of that file
- **AND** at least 4 distinct `path` values appear

#### Scenario: Threshold filters low-confidence noise

- **GIVEN** a query whose post-fusion top scores are all `< 0.5`
- **WHEN** the client passes `threshold: 0.5`
- **THEN** the response `hits` is `[]`
- **AND** the response is not an error

### Tag listing

`Indexer.tags(slug, opts)` reports the tags present in a vault's index and how many documents carry each. It backs `GET /v1/vaults/:slug/tags` and the MCP `list_tags` tool.

- The tags reported MUST be exactly those stored on the vault's chunks — the inline tags the [chunker](#chunker) extracts, without the leading `#`, code excluded — so every reported tag is a value `search` accepts as `filter.tag`.
- A tag's `count` MUST be the number of distinct document paths with at least one chunk carrying it, so it equals the number of distinct paths a `search` filtered on that tag can return.
- Tags MUST be reported exactly as stored: case-sensitively, and without rolling nested tags up into their parents. A document tagged only `#project/alpha` counts toward `project/alpha` and not toward `project`; `project` appears only when some document carries `#project` itself.
- With `opts.pathPrefix`, only documents whose path starts with it (literally, as in `search`'s `filter.pathPrefix`) are counted, and tags carried by no such document are not reported.
- Items MUST be ordered by `count` descending, then by tag in code-point order. At most `opts.limit ?? 100` items are returned (1–1000), and `total` MUST be the number of distinct tags before the limit.
- The listing reflects the index at the time of the call: while a vault is still `scanning`, it covers only what has been indexed so far.

#### Scenario: Tags counted by distinct document

- **GIVEN** an indexed vault where `a.md` carries `#todo` in two sections, `b.md` carries `#todo` and `#project/alpha`, and `c.md` carries `#project`
- **WHEN** `tags("v")` is called
- **THEN** `items` is `[{ tag: "todo", count: 2 }, { tag: "project", count: 1 }, { tag: "project/alpha", count: 1 }]` and `total` is 3

#### Scenario: Tags under a path prefix

- **GIVEN** the vault above, where only `b.md` lives under `work/`
- **WHEN** `tags("v", { pathPrefix: "work/" })` is called
- **THEN** `items` is `[{ tag: "project/alpha", count: 1 }, { tag: "todo", count: 1 }]`

### Public surface

```ts
interface IndexerStatus {
  slug: string;
  state: "starting" | "scanning" | "ready" | "failed";
  documents: number;
  chunks: number;
  lastIndexedAt: number | null;
  pending: number;
  errors: number;
}
interface SearchHit {
  path: string;
  chunkIndex: number;
  headingPath: string[];
  text: string;
  score: number;
  scores?: { vector?: number; fts?: number };
  frontmatter: Record<string, unknown>;
  links: string[];
  tags: string[];
}
type SearchMode = "hybrid" | "vector" | "fts";
interface SearchOptions {
  limit?: number;
  filter?: { tag?: string; pathPrefix?: string };
  mode?: SearchMode;            // default "hybrid"
  threshold?: number;           // default 0
  mmrLambda?: number;           // default 0.5
  maxPerPath?: number;          // default 3
}
interface Indexer {
  status(slug: string): IndexerStatus | null;
  list(): IndexerStatus[];
  search(slug: string, query: string, opts?: SearchOptions): Promise<SearchHit[]>;
  reindex(slug: string, path: string): Promise<{ indexed: boolean }>;   // indexed: false = not indexable, rows dropped
  drop(slug: string, path: string): Promise<void>;
  indexedPaths(slug: string, prefix: string): Promise<string[]>;   // distinct indexed paths starting with prefix
  isIndexable(slug: string, path: string): Promise<boolean>;      // isIndexablePath on the real vault root
  tags(slug: string, opts?: { pathPrefix?: string; limit?: number }): Promise<TagListing>;
  stop(): Promise<void>;
}
interface TagListing {
  items: { tag: string; count: number }[];
  total: number;
}
```

- `search` MUST return at most `limit ?? 20` hits ordered by descending fused score (after MMR and threshold).
- `reindex` and `drop` are imperative hooks called by REST writes, deletes, moves, and copies — they let the API skip waiting for the chokidar debounce when the API itself was the writer.
- `reindex` MUST resolve only when the path's rows reflect its current content (including the unchanged-`sha256` short-circuit, and including dropping the rows of a path that is gone or not indexable), resolving `{ indexed: true }` when the path was indexed and `{ indexed: false }` when it is not indexable and its rows (if any) were dropped, and MUST reject when the rows could not be brought there — a read, chunk, embed, or store failure after its retries. The failure is still counted in `IndexerStatus.errors`. This is what lets every API response's `indexed` flag report a failed index update.
- `indexedPaths` returns the distinct paths that have rows and start with `prefix` (a literal prefix, as in `filter.pathPrefix`). A recursive folder delete calls it with the folder's path followed by `/` after the removal and drops each returned path under the drop guard, so a note indexed into the folder after the delete collected its contents is dropped, while a path recreated as an indexable note after the removal keeps its rows (anything else recreated there loses them).
- A move is indexed as a drop of every path that left — for a folder move, every indexed path under the old folder's prefix (`indexedPaths`), so rows under hidden entries or symlinks that travelled with the folder are not left behind — never gated by `isIndexablePath` (rows exist only for paths that were indexable) and subject only to the drop guard (an old path's rows are kept only if an indexable note exists there at drop time), and a reindex of every path that arrived and that the path walk lists. An [indexable](#indexable-paths) one is indexed. A non-indexable one, such as a file under `node_modules`, has its rows dropped. Hidden entries and symlinks travel with a moved folder but are not reindexed. Rows are not renamed in place: `embed_text` starts with the note's path, so a moved note's vectors and full-text tokens MUST be recomputed for its new path, and a note whose content is unchanged is still re-embedded after a move.

#### Scenario: Moved note is re-embedded under its new path

- **GIVEN** indexed `inbox/idea.md`
- **WHEN** it is moved through the API to `projects/idea.md`
- **THEN** before the move responds, the table has no rows for `inbox/idea.md`
- **AND** the rows for `projects/idea.md` carry an `embed_text` starting with `projects/idea.md`, embedded from that text

## Design

### Architecture

```text
src/indexer/
  index.ts        # public Indexer factory
  watcher.ts      # chokidar wrapper, debounce, ignore rules
  scanner.ts      # initial directory walk + sha256 diff
  chunker.ts      # markdown → chunks
  store.ts        # LanceDB open, schema, upsert, delete, search
  pipeline.ts    # path → chunks → vectors → upsert
src/embeddings/
  index.ts        # provider selection from env
  transformers.ts # local Xenova model
  openai.ts       # OpenAI-compatible HTTP
```

### Pipeline

```text
fs change ──▶ debounce ──▶ read+hash ──▶ sha256 unchanged? skip
                                    │
                                    ▼
                                 chunker ──▶ reuse stored vectors ──▶ batcher ──▶ embedder ──▶ store.upsert
                                             (same path, same embed_text)  (other chunks only)
fs unlink ─────────────────────────────────────────────────────────────────────────────▶ store.delete
```

The initial scan and the watcher share one embed batcher per vault, which also flushes as soon as 32 chunks are queued. A section's text is sliced from the note's source rather than re-serialised from the parse tree, because re-serialising escapes `[[`; links and tags are always extracted from the source slice. The batcher hands each reindex its share of the batch's vectors by position, so a reply with the wrong number of vectors would give one note another note's vectors; that is why such a batch fails as a whole. Stored vectors are read only when the `sha256` differs or the fingerprint could not be read, so an unchanged note costs one read, one hash and one fingerprint lookup.

An API write reindexes the note before it responds, and the watcher reports the same write after its debounce. That second reindex finds the stored `sha256` equal and stops. API writes are not marked to bypass the watcher: the comparison is cheap, and the watcher's reindex still catches an outside write that lands between the API's reindex and the event.

Known limits:

- Reuse matches whole `embed_text`. Text inserted near the top of a long section moves the paragraph boundaries of every later chunk in that section, so all of them are embedded again. Changing the chunker to avoid this is a separate change.
- The record identifies a model only by provider and model id. An OpenAI-compatible server that starts serving another model under the same `EMBEDDING_MODEL` is not detected unless the dimension changes; the operator signals such a switch by changing `EMBEDDING_MODEL`.
- A model changed in the same restart as the upgrade that introduced the record is adopted as if it had built the store, because there is no record to compare with. It is caught only if its dimension differs, by the dimension check, which runs before the record is written so a wrong model is never recorded.
- A binary from before the record can still open the store, and it ignores the record. Run with another model of the same dimension, it stores that model's vectors and leaves the record naming the old model. When this version starts again with the recorded model, the record matches, so nothing is rebuilt, and later edits reuse those vectors for unchanged chunks; before the record, an edit re-embedded the whole note and replaced them. A model of another dimension is still caught by the dimension check. Telling the two apart would need the model stored on every row. To recover, stop the process and delete `<DATA_DIR>/lancedb`; the next start writes both sidecars afresh and embeds every configured vault again from its working tree. That directory holds only the index tables and the two sidecars, so nothing else is lost.

### Concurrency

Every reindex and drop of a path runs under one per-path lock, in arrival order, and a failed operation does not block the next. The drop guard's indexability check runs under that same lock, so a decision taken before a writer recreated the note can never delete the writer's fresh rows. For the same reason the watcher (for `unlink` as for `add` / `change`), the startup sweep, and a folder move's drop of rows under hidden entries all go through `reindex`, which re-applies the rule under the lock and drops only a path that is still not indexable, rather than dropping directly. After embedding, a reindex re-reads the path's stored fingerprint and does not commit when the store already holds a different `sha256` with a newer `mtime_ms`, so a slow write of older content (a scan racing a watcher event) cannot overwrite fresher rows. The `sha256` comparison and the read of stored vectors run under the same lock, so they see exactly the rows the previous operation on the path left.

### Store writes

- A drop first asks the store whether the path has any rows, and skips the delete when it has none: a LanceDB delete commits a new table version even when it matches nothing, and the watcher drops on every non-indexable event, such as each attachment write. The question goes to the store, not to in-memory counters, so rows another version wrote are still found. If the question fails, the delete runs.
- The vector and full-text indexes are built inside the write that crosses 256 rows, one build at a time per table, because LanceDB rejects two index creations committed against the same table version even on different columns. A failed build fails that write, which the store retry repeats. Whether an index exists is read from the table on open. The full-text index keeps token positions (LanceDB's default), so phrase queries work.

### Embedding providers

- The OpenAI provider retries a network failure on the same schedule as a 429 or 5xx. It learns the vector dimension from its first response rather than from a per-model table, because the model catalogue changes and a request can set its own dimensions.
- The Transformers.js provider sets the cache directory through the library option and through `TRANSFORMERS_CACHE` and `HF_HOME` (each only if unset), because the variable the library reads has changed between versions. A failed model load is not remembered: the next call retries it, so a network failure during the first download does not disable embedding for the life of the process.

### Startup and shutdown

The embedder is built and probed with one embed, which also yields its dimension for the table check, before the pipeline-version and embedding-model sidecars are reconciled ([order](#lancedb-store)). Reconciliation drops tables and rewrites the sidecars; if it ran first and the embedder then failed, the data directory would already carry the new state and the previous binary could no longer be rolled back to. A newer pipeline version is refused before the model record is read because a newer binary may write the record differently, and reading it as malformed would drop that binary's index. A record that exists but cannot be read fails startup instead of counting as unknown, because a passing disk or permission fault must not destroy an index that may cost money to rebuild. The sidecars are written last, so a crash during a rebuild repeats the drop on the next start rather than leaving old vectors under a new record. A model switch drops every table, not only those of configured vaults, because a vault configured again later would otherwise keep the old model's vectors under the new record; the pipeline-version rebuild still drops only configured vaults' tables. The dimension check covers every configured vault before the first one opens because vaults open and start scanning one at a time: a vault with no table, listed first, would otherwise get a table at the new dimension and start writing before a later vault's table failed the check. Opening a vault checks its table's dimension again, as a backstop. Per vault, the watcher starts before the initial scan so a write landing mid-scan is not missed (it does not report files that already exist; the scan does), and the document and chunk counters are loaded from the stored rows first, so `/readyz` and `/metrics` report real totals at once after a restart. If a vault fails to open, the vaults already started are torn down before the error propagates.

Shutdown stops accepting pipeline work, stops the watchers, waits for in-flight writes so no store closes mid-write, then closes the stores; the whole sequence is bounded by 10 s.

### Error handling

- A single bad file (parse error, embedder error after retries) MUST NOT halt the watcher. It MUST be logged, counted in `IndexerStatus.errors`, and the pipeline MUST continue.
- LanceDB write errors MUST be retried 3× with linear backoff. If still failing, the vault transitions to `failed`.

## Constraints

- The default embedder MUST run with no external network call after the initial model download.
- Per-call embedder latency MUST NOT block HTTP request handling — search is allowed to take whatever time the embedder needs (one call to embed the query), but indexing MUST happen on background tasks.
- Memory: a single in-flight scan MUST NOT load the entire vault into memory. Files MUST be processed one at a time (with concurrency `n=4`).

## Open Questions

- **Chokidar under Bun.** Chokidar uses Node fs.watch APIs. Bun ships compatibility shims; we need a smoke test before committing. **Default**: chokidar; fall back to `Bun.fs.watch` if compatibility breaks.
- **Re-chunking on Markdown spec edge cases.** Setext headings, malformed frontmatter, fenced code blocks containing `#`, etc. **Default**: use `remark`/`micromark` for parsing rather than regex.

## References

- [LanceDB JS reference](https://lancedb.github.io/lancedb/js/globals/)
- [Transformers.js](https://huggingface.co/docs/transformers.js)
- [OpenAI Embeddings API](https://platform.openai.com/docs/api-reference/embeddings)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-05-03 | Initial spec created | — |
| 2026-05-03 | Chunker: flat-list-section heuristic + `embed_text` composition. Schema adds `embed_text` column. Pipeline-version sidecar drives full re-embed on chunker change. | [Change 0007](../../changes/0007-indexer-relevance.md) |
| 2026-05-03 | New "Search relevance" section: hybrid retrieval (vector + FTS via RRF), MMR diversification, score threshold. Indexer interface gains `mode`, `threshold`, `mmrLambda`, `maxPerPath`. | [Change 0008](../../changes/0008-search-relevance.md) |
| 2026-11-09 | Moves are indexed as drop-old plus reindex-new, re-embedding moved notes because `embed_text` carries the path; `reindex` / `drop` are now also called by moves and copies. | [Change 0020](../../changes/0020-move-and-copy.md) |
| 2026-11-09 | New "Tag listing" section and `Indexer.tags()`: stored inline tags with distinct-document counts, no parent roll-up, ordered by count then tag, optional path prefix. | [Change 0021](../../changes/0021-list-tags.md) |
| 2026-11-09 | New "Indexable paths" section: one `isIndexablePath` rule (Markdown, no hidden or `node_modules` segment, regular file not reached through a symlink) and the drop guard, introduced with the deletes that use them, then adopted by the scan, the watcher (which stops following symlinks), the pipeline, and every direct reindex; `reindex` now rejects when the index could not be updated, so `indexed` reports failures. | [Change 0019](../../changes/0019-unified-list-and-delete.md), [Change 0020](../../changes/0020-move-and-copy.md) |
| 2026-11-09 | Startup reconciliation: before a vault is ready, rows whose path fails `isIndexablePath` (gone, symlinked, hidden, `node_modules`) are dropped, clearing rows indexed through symlinks by earlier versions and rows orphaned while ob was stopped. | [Change 0020](../../changes/0020-move-and-copy.md) |
| 2026-12-15 | Knowledge moved out of code comments: the checked read sequence and which read failures drop rows, the scan's mtime gate, tag and wikilink grammar, frontmatter dates, multi-list sections, refusal of a newer pipeline-version sidecar, absolute scores and deterministic tie-breaks, which relevance-evaluation cases fail the build; new Design notes on batching, per-path locking, store writes and index builds, embedding providers, and startup and shutdown order. | [0023 — Zero code comments](../../changes/0023-zero-code-comments.md) |
| 2026-12-15 | New "Reindex" section: an unchanged `sha256` stops a reindex before chunking, and changed notes reuse the path's stored vectors by exact `embed_text`, never all-zero or wrong-length ones. The embedder must return one vector per text or the batch fails. A new embedding-model sidecar rebuilds every table on a model switch, replacing the "Provider switch detected" exit with a rebuild; the dimension error stays for a store with no record and for a model id that changes dimension. LanceDB store gains the startup order. Design records the limits and settles the "Self-write loopback" open question, which assumed a pipeline short-circuit the code did not have. | [0024 — Incremental embedding](../../changes/0024-incremental-embedding.md) |
