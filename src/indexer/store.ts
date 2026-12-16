import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { Field, FixedSizeList, Float32, Int32, Int64, List, Schema, Utf8 } from "apache-arrow";
import type { Logger } from "../log.ts";

export const VECTOR_INDEX_THRESHOLD = 256;
export const FTS_INDEX_THRESHOLD = 256;

export const PIPELINE_VERSION = 3;

export const UPKEEP_COMMIT_INTERVAL = 50;
export const UPKEEP_RETENTION_MS = 10 * 60_000;
export const UPKEEP_CUTOFF_SLACK_MS = 60_000;

export interface StoreRow {
  readonly path: string;
  readonly chunkIndex: number;
  readonly headingPath: readonly string[];
  readonly text: string;
  readonly embedText: string;
  readonly frontmatter: Record<string, unknown>;
  readonly links: readonly string[];
  readonly tags: readonly string[];
  readonly mtimeMs: number;
  readonly sha256: string;
  readonly vector: Float32Array;
}

export interface SearchHit {
  readonly path: string;
  readonly chunkIndex: number;
  readonly headingPath: string[];
  readonly text: string;
  readonly score: number;
  readonly frontmatter: Record<string, unknown>;
  readonly links: string[];
  readonly tags: string[];
}

export interface SearchOpts {
  readonly limit?: number;
  readonly filter?: {
    readonly pathPrefix?: string | undefined;
    readonly tag?: string | undefined;
  };
}

export interface SearchHybridHooks {
  readonly onVectorSearch?: () => void;
  readonly onFtsSearch?: () => void;
}

export type SearchMode = "hybrid" | "vector" | "fts";

export interface SearchHybridOpts {
  readonly limit?: number;
  readonly mode?: SearchMode;
  readonly filter?: {
    readonly pathPrefix?: string | undefined;
    readonly tag?: string | undefined;
  };
  readonly rrfK?: number;
  readonly perArmCandidates?: number;
  readonly hooks?: SearchHybridHooks;
}

export interface PathFingerprint {
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface VaultStore {
  readonly dim: number;
  upsert(path: string, rows: readonly StoreRow[]): Promise<void>;
  drop(path: string): Promise<void>;
  hasRows(path: string): Promise<boolean>;
  indexedPaths(prefix: string): Promise<string[]>;
  search(queryVector: Float32Array, opts?: SearchOpts): Promise<SearchHit[]>;
  searchHybrid(
    queryVector: Float32Array | null,
    queryText: string,
    opts?: SearchHybridOpts,
  ): Promise<SearchHit[]>;
  documentCount(): Promise<number>;
  tagCounts(pathPrefix?: string): Promise<Map<string, number>>;
  chunkCount(): Promise<number>;
  fingerprint(path: string): Promise<PathFingerprint | undefined>;
  fingerprints(): Promise<Map<string, PathFingerprint>>;
  storedVectors(path: string): Promise<Map<string, Float32Array>>;
  upkeep?(): Promise<void>;
  close(): void | Promise<void>;
}

export class StoreDimensionMismatchError extends Error {
  readonly tableDim: number;
  readonly providerDim: number;
  constructor(tableDim: number, providerDim: number) {
    super(
      `embedding dimension mismatch: table=${tableDim} provider=${providerDim}; recreate the table or switch back to a ${tableDim}-dim provider`,
    );
    this.name = "StoreDimensionMismatchError";
    this.tableDim = tableDim;
    this.providerDim = providerDim;
  }
}

export interface OpenVaultStoreOptions {
  readonly dataDir: string;
  readonly slug: string;
  readonly dim: number;
  readonly connect?: typeof lancedb.connect;
  readonly logger?: Logger;
  readonly upkeep?: UpkeepOptions;
}

export interface UpkeepOptions {
  readonly commitInterval?: number;
  readonly retentionMs?: number;
  readonly cutoffSlackMs?: number;
}

function retentionCutoff(versions: readonly lancedb.Version[], since: number): number {
  const sorted = [...versions].sort((a, b) => a.version - b.version);
  for (let i = 0; i + 1 < sorted.length; i++) {
    if ((sorted[i + 1] as lancedb.Version).timestamp.getTime() > since) {
      return (sorted[i] as lancedb.Version).timestamp.getTime();
    }
  }
  return (sorted[sorted.length - 1] as lancedb.Version).timestamp.getTime();
}

function makeSchema(dim: number): Schema {
  return new Schema([
    new Field("id", new Utf8(), false),
    new Field("path", new Utf8(), false),
    new Field("chunk_index", new Int32(), false),
    new Field("heading_path", new List(new Field("item", new Utf8(), false))),
    new Field("text", new Utf8(), false),
    new Field("embed_text", new Utf8(), false),
    new Field("frontmatter", new Utf8(), false),
    new Field("links", new List(new Field("item", new Utf8(), false))),
    new Field("tags", new List(new Field("item", new Utf8(), false))),
    new Field("mtime_ms", new Int64(), false),
    new Field("sha256", new Utf8(), false),
    new Field("vector", new FixedSizeList(dim, new Field("item", new Float32(), false))),
  ]);
}

function getTableDim(schema: Schema): number | null {
  const field = schema.fields.find((f) => f.name === "vector");
  if (field === undefined) return null;
  const t = field.type as { listSize?: number };
  if (typeof t.listSize !== "number") return null;
  return t.listSize;
}

function rowToInsert(slug: string, row: StoreRow): Record<string, unknown> {
  return {
    id: `${row.path}#${row.chunkIndex}`,
    path: row.path,
    chunk_index: row.chunkIndex,
    heading_path: Array.from(row.headingPath),
    text: row.text,
    embed_text: row.embedText,
    frontmatter: JSON.stringify(row.frontmatter),
    links: Array.from(row.links),
    tags: Array.from(row.tags),
    mtime_ms: BigInt(Math.floor(row.mtimeMs)),
    sha256: row.sha256,
    vector: Array.from(row.vector),
    ...(slug.length === 0 ? { _slug: "" } : {}),
  };
}

type StoredChunk = Omit<SearchHit, "score">;

function stringList(v: unknown): string[] {
  if (typeof v !== "object" || v === null || !(Symbol.iterator in v)) return [];
  return Array.from(v as Iterable<unknown>).filter((x): x is string => typeof x === "string");
}

function decodeFrontmatter(v: unknown): Record<string, unknown> {
  if (typeof v !== "string" || v.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(v);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function decodeChunk(row: Record<string, unknown>): StoredChunk {
  return {
    path: typeof row.path === "string" ? row.path : "",
    chunkIndex: asNumber(row.chunk_index) ?? 0,
    headingPath: stringList(row.heading_path),
    text: typeof row.text === "string" ? row.text : "",
    frontmatter: decodeFrontmatter(row.frontmatter),
    links: stringList(row.links),
    tags: stringList(row.tags),
  };
}

function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

interface Candidate {
  readonly rowId: string;
  readonly id: string;
  readonly distance: unknown;
  readonly ftsScore: unknown;
  readonly chunk: StoredChunk;
}

interface RankedHit extends Candidate {
  readonly rank: number;
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

function hasSearchableWord(query: string): boolean {
  return WORD_CHARACTER.test(query);
}

function rowIdOf(r: Record<string, unknown>): string {
  const v = r._rowid;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return v.toString();
  return String(v);
}

function decodeCandidate(row: Record<string, unknown>): Candidate {
  const chunk = decodeChunk(row);
  return {
    rowId: rowIdOf(row),
    id: `${chunk.path}#${chunk.chunkIndex}`,
    distance: row._distance,
    ftsScore: row._score,
    chunk,
  };
}

function distanceOf(c: Candidate): number {
  return typeof c.distance === "number" ? c.distance : 0;
}

function ranked(candidates: Candidate[]): RankedHit[] {
  return candidates.map((c, i) => ({ ...c, rank: i + 1 }));
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildFilterClause(filter?: SearchOpts["filter"]): string | undefined {
  if (filter === undefined) return undefined;
  const clauses: string[] = [];
  if (filter.pathPrefix !== undefined) {
    clauses.push(`starts_with(path, ${sqlString(filter.pathPrefix)})`);
  }
  if (filter.tag !== undefined) {
    clauses.push(`array_contains(tags, ${sqlString(filter.tag)})`);
  }
  if (clauses.length === 0) return undefined;
  return clauses.join(" AND ");
}

function vectorDistanceToScore(distance: number): number {
  return 1 / (1 + distance);
}

function ftsScoreToNormalized(score: unknown): number | null {
  if (typeof score !== "number" || !Number.isFinite(score) || score <= 0) return null;
  return score / (1 + score);
}

function hitOf(chunk: StoredChunk, score: number): SearchHit {
  return { ...chunk, score };
}

function toVector(v: unknown): Float32Array | undefined {
  if (typeof v !== "object" || v === null || !(Symbol.iterator in v)) return undefined;
  return Float32Array.from(v as Iterable<number>);
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  return undefined;
}

function release(...handles: ({ close(): void } | undefined)[]): void {
  for (const handle of handles) {
    try {
      handle?.close();
    } catch {}
  }
}

export async function openVaultStore(opts: OpenVaultStoreOptions): Promise<VaultStore> {
  const connect = opts.connect ?? lancedb.connect;
  const dbPath = lanceDbDir(opts.dataDir);
  const db = await connect(dbPath);
  let opened: lancedb.Table | undefined;
  let indices: Awaited<ReturnType<lancedb.Table["listIndices"]>>;
  try {
    const names = await db.tableNames();
    if (names.includes(opts.slug)) {
      opened = await db.openTable(opts.slug);
      const tableDim = getTableDim(await opened.schema());
      if (tableDim !== opts.dim) {
        throw new StoreDimensionMismatchError(tableDim ?? 0, opts.dim);
      }
    } else {
      opened = await db.createEmptyTable(opts.slug, makeSchema(opts.dim));
    }
    indices = await opened.listIndices();
  } catch (e) {
    release(opened, db);
    throw e;
  }
  const table: lancedb.Table = opened;
  let vectorIndexBuilt = indices.some((i) => i.columns.includes("vector"));
  let ftsIndexBuilt = indices.some((i) => i.columns.includes("embed_text"));
  let indexBuildChain: Promise<void> = Promise.resolve();

  async function buildIndexSerialised(work: () => Promise<void>): Promise<void> {
    const prev = indexBuildChain;
    let resolveSlot!: () => void;
    indexBuildChain = new Promise<void>((res) => {
      resolveSlot = res;
    });
    try {
      await prev;
      await work();
    } finally {
      resolveSlot();
    }
  }

  async function maybeBuildIndex(): Promise<void> {
    if (vectorIndexBuilt) return;
    return buildIndexSerialised(async () => {
      if (vectorIndexBuilt) return;
      const rows = await table.countRows();
      if (rows < VECTOR_INDEX_THRESHOLD) return;
      await table.createIndex("vector");
      vectorIndexBuilt = true;
    });
  }

  async function maybeBuildFtsIndex(): Promise<void> {
    if (ftsIndexBuilt) return;
    return buildIndexSerialised(async () => {
      if (ftsIndexBuilt) return;
      const rows = await table.countRows();
      if (rows < FTS_INDEX_THRESHOLD) return;
      await table.createIndex("embed_text", {
        config: lancedb.Index.fts({
          baseTokenizer: "simple",
          lowercase: true,
          stem: true,
          removeStopWords: true,
          language: "English",
        }),
      });
      ftsIndexBuilt = true;
    });
  }

  const commitInterval = opts.upkeep?.commitInterval ?? UPKEEP_COMMIT_INTERVAL;
  const retentionMs = opts.upkeep?.retentionMs ?? UPKEEP_RETENTION_MS;
  const cutoffSlackMs = opts.upkeep?.cutoffSlackMs ?? UPKEEP_CUTOFF_SLACK_MS;
  let commitsSinceUpkeep = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingUpkeep: Promise<boolean> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  async function runUpkeep(mark: boolean): Promise<void> {
    if (closed) return;
    await table.optimize({ cleanupOlderThan: new Date(0) });
    if (mark) await table.delete("false");
    const cutoff = retentionCutoff(await table.listVersions(), Date.now() - retentionMs);
    await table.optimize({ cleanupOlderThan: new Date(cutoff - cutoffSlackMs) });
  }

  function upkeep(mark = false): Promise<boolean> {
    commitsSinceUpkeep = 0;
    const run = buildIndexSerialised(() => runUpkeep(mark)).then(
      () => true,
      (e: unknown) => {
        opts.logger?.warn("indexer: store upkeep failed", {
          vault: opts.slug,
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      },
    );
    pendingUpkeep = run;
    void run.then(() => {
      if (pendingUpkeep === run) pendingUpkeep = undefined;
    });
    return run;
  }

  function scheduleQuietRun(delayMs: number, followUp: boolean): void {
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void upkeep(followUp).then((ok) => {
        if (closed || idleTimer !== undefined) return;
        if (!ok) scheduleQuietRun(retentionMs, true);
        else if (followUp) scheduleQuietRun(retentionMs, false);
      });
    }, delayMs);
    idleTimer.unref();
  }

  function noteCommit(): void {
    if (closed) return;
    commitsSinceUpkeep++;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    scheduleQuietRun(2 * cutoffSlackMs, true);
    if (commitsSinceUpkeep >= commitInterval) void upkeep();
  }

  async function commit(write: () => Promise<unknown>): Promise<void> {
    await write();
    noteCommit();
  }

  return {
    dim: opts.dim,
    async upsert(path: string, rows: readonly StoreRow[]): Promise<void> {
      if (rows.length === 0) {
        await commit(() => table.delete(`path = ${sqlString(path)}`));
        return;
      }
      const records = rows.map((r) => rowToInsert(opts.slug, r));
      await table
        .mergeInsert(["id"])
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .whenNotMatchedBySourceDelete({ where: `path = ${sqlString(path)}` })
        .execute(records);
      try {
        await maybeBuildIndex();
        await maybeBuildFtsIndex();
      } finally {
        noteCommit();
      }
    },
    async drop(path: string): Promise<void> {
      await commit(() => table.delete(`path = ${sqlString(path)}`));
    },
    async hasRows(path: string): Promise<boolean> {
      const rows = await table
        .query()
        .where(`path = ${sqlString(path)}`)
        .select(["path"])
        .limit(1)
        .toArray();
      return rows.length > 0;
    },
    async indexedPaths(prefix: string): Promise<string[]> {
      const rows = (await table
        .query()
        .where(`starts_with(path, ${sqlString(prefix)})`)
        .select(["path"])
        .toArray()) as { path: string }[];
      return Array.from(new Set(rows.map((r) => r.path))).sort();
    },
    async search(queryVector: Float32Array, searchOpts?: SearchOpts): Promise<SearchHit[]> {
      const limit = searchOpts?.limit ?? 20;
      let q = table.vectorSearch(queryVector).limit(limit);
      const where = buildFilterClause(searchOpts?.filter);
      if (where !== undefined) q = q.where(where);
      const rows = (await q.toArray()) as Record<string, unknown>[];
      return rows.map((r) => {
        const c = decodeCandidate(r);
        return hitOf(c.chunk, vectorDistanceToScore(distanceOf(c)));
      });
    },
    async searchHybrid(
      queryVector: Float32Array | null,
      queryText: string,
      hybridOpts: SearchHybridOpts = {},
    ): Promise<SearchHit[]> {
      const limit = hybridOpts.limit ?? 20;
      const mode = hybridOpts.mode ?? "hybrid";
      const perArm = hybridOpts.perArmCandidates ?? Math.max(60, 3 * limit);
      const k = hybridOpts.rrfK ?? 60;
      const filterClause = buildFilterClause(hybridOpts.filter);

      const runVector = async (): Promise<RankedHit[]> => {
        hybridOpts.hooks?.onVectorSearch?.();
        if (queryVector === null) throw new Error(`${mode} search needs a query vector`);
        let q = table.vectorSearch(queryVector).limit(perArm).withRowId();
        if (filterClause !== undefined) q = q.where(filterClause);
        const rows = (await q.toArray()) as Record<string, unknown>[];
        const candidates = rows.map(decodeCandidate);
        candidates.sort(
          (a, b) =>
            numOr(a.distance, Number.POSITIVE_INFINITY) -
              numOr(b.distance, Number.POSITIVE_INFINITY) || compareIds(a.id, b.id),
        );
        return ranked(candidates);
      };
      const runFts = async (): Promise<RankedHit[]> => {
        hybridOpts.hooks?.onFtsSearch?.();
        if (!hasSearchableWord(queryText)) return [];
        let q = table
          .search(queryText, "fts", "embed_text")
          .limit(perArm)
          .withRowId() as ReturnType<typeof table.query>;
        if (filterClause !== undefined) q = q.where(filterClause);
        const rows = (await q.toArray()) as Record<string, unknown>[];
        const candidates = rows.map(decodeCandidate);
        candidates.sort(
          (a, b) =>
            numOr(b.ftsScore, Number.NEGATIVE_INFINITY) -
              numOr(a.ftsScore, Number.NEGATIVE_INFINITY) || compareIds(a.id, b.id),
        );
        return ranked(candidates);
      };

      let arms: RankedHit[][];
      if (mode === "vector") {
        arms = [await runVector()];
      } else if (mode === "fts") {
        arms = [await runFts()];
      } else {
        arms = await Promise.all([runVector(), runFts()]);
      }

      const byRowId = new Map<string, RankedHit>();
      for (const arm of arms) {
        for (const hit of arm) {
          if (!byRowId.has(hit.rowId)) byRowId.set(hit.rowId, hit);
        }
      }

      let scored: { rowId: string; score: number }[];
      if (mode === "hybrid") {
        const fused = new Map<string, number>();
        for (const arm of arms) {
          for (const hit of arm) {
            fused.set(hit.rowId, (fused.get(hit.rowId) ?? 0) + 1 / (k + hit.rank));
          }
        }
        const maxPossible = arms.length / (k + 1);
        scored = [];
        for (const [rowId, v] of fused) {
          const score = maxPossible > 0 ? Math.min(1, v / maxPossible) : 0;
          if (score > 0) scored.push({ rowId, score });
        }
      } else {
        const arm = arms[0] ?? [];
        scored = [];
        for (const hit of arm) {
          let score: number;
          if (mode === "vector") {
            score = vectorDistanceToScore(distanceOf(hit));
          } else {
            const fromScore = ftsScoreToNormalized(hit.ftsScore);
            if (fromScore !== null) {
              score = fromScore;
            } else {
              const rrf = 1 / (k + hit.rank);
              score = rrf / (1 + rrf);
            }
          }
          if (score > 0) scored.push({ rowId: hit.rowId, score });
        }
      }

      const idOf = (rowId: string): string => byRowId.get(rowId)?.id ?? "";
      scored.sort((a, b) => b.score - a.score || compareIds(idOf(a.rowId), idOf(b.rowId)));
      const hits: SearchHit[] = [];
      for (const s of scored) {
        const hit = byRowId.get(s.rowId);
        if (hit === undefined) continue;
        hits.push(hitOf(hit.chunk, s.score));
      }
      return hits;
    },
    async documentCount(): Promise<number> {
      const rows = (await table.query().select(["path"]).toArray()) as {
        path: string;
      }[];
      const seen = new Set<string>();
      for (const r of rows) seen.add(r.path);
      return seen.size;
    },
    async tagCounts(pathPrefix?: string): Promise<Map<string, number>> {
      let q = table.query().select(["path", "tags"]);
      const where = buildFilterClause(pathPrefix === undefined ? undefined : { pathPrefix });
      if (where !== undefined) q = q.where(where);
      const rows = (await q.toArray()) as { path: string; tags: unknown }[];
      const byTag = new Map<string, Set<string>>();
      for (const r of rows) {
        for (const tag of stringList(r.tags)) {
          const paths = byTag.get(tag) ?? new Set<string>();
          paths.add(r.path);
          byTag.set(tag, paths);
        }
      }
      return new Map(Array.from(byTag, ([tag, paths]) => [tag, paths.size]));
    },
    chunkCount(): Promise<number> {
      return table.countRows();
    },
    async fingerprint(path: string): Promise<PathFingerprint | undefined> {
      const rows = (await table
        .query()
        .where(`path = ${sqlString(path)}`)
        .select(["sha256", "mtime_ms"])
        .limit(1)
        .toArray()) as { sha256: string; mtime_ms: unknown }[];
      const first = rows[0];
      if (first === undefined) return undefined;
      const mtimeMs = asNumber(first.mtime_ms);
      if (mtimeMs === undefined) return undefined;
      return { sha256: first.sha256, mtimeMs };
    },
    async fingerprints(): Promise<Map<string, PathFingerprint>> {
      const rows = (await table.query().select(["path", "sha256", "mtime_ms"]).toArray()) as {
        path: string;
        sha256: string;
        mtime_ms: unknown;
      }[];
      const out = new Map<string, PathFingerprint>();
      for (const r of rows) {
        const mtimeMs = asNumber(r.mtime_ms);
        if (mtimeMs === undefined) continue;
        const existing = out.get(r.path);
        if (existing === undefined || existing.mtimeMs <= mtimeMs) {
          out.set(r.path, { sha256: r.sha256, mtimeMs });
        }
      }
      return out;
    },
    async storedVectors(path: string): Promise<Map<string, Float32Array>> {
      const rows = (await table
        .query()
        .where(`path = ${sqlString(path)}`)
        .select(["embed_text", "vector"])
        .toArray()) as { embed_text: unknown; vector: unknown }[];
      const out = new Map<string, Float32Array>();
      for (const r of rows) {
        const vector = toVector(r.vector);
        if (typeof r.embed_text !== "string" || vector === undefined) continue;
        out.set(r.embed_text, vector);
      }
      return out;
    },
    async upkeep(): Promise<void> {
      await upkeep();
      if (!closed && idleTimer === undefined) scheduleQuietRun(2 * cutoffSlackMs, true);
    },
    close(): void | Promise<void> {
      if (closing !== undefined) return closing;
      closed = true;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      const shut = (): void => {
        release(table, db);
      };
      if (pendingUpkeep === undefined) {
        closing = Promise.resolve();
        shut();
        return;
      }
      closing = pendingUpkeep.then(shut);
      return closing;
    },
  };
}

export function clearStoreDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function lanceDbDir(dataDir: string): string {
  return join(dataDir, "lancedb");
}

export function pipelineVersionPath(dataDir: string): string {
  return join(lanceDbDir(dataDir), ".pipeline_version");
}

export function readPipelineVersion(dataDir: string): number | undefined {
  const file = pipelineVersionPath(dataDir);
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8").trim();
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || `${n}` !== raw) return undefined;
  return n;
}

export function writePipelineVersion(dataDir: string, version: number): void {
  const dir = lanceDbDir(dataDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(pipelineVersionPath(dataDir), `${version}\n`, "utf8");
}

export class PipelineVersionMismatchError extends Error {
  readonly dataVersion: number;
  readonly binaryVersion: number;
  constructor(dataVersion: number, binaryVersion: number) {
    super(
      `pipeline version mismatch: data_dir=${dataVersion} binary=${binaryVersion}; upgrade the binary or wipe DATA_DIR/lancedb`,
    );
    this.name = "PipelineVersionMismatchError";
    this.dataVersion = dataVersion;
    this.binaryVersion = binaryVersion;
  }
}

export interface EmbeddingModelRecord {
  readonly provider: string;
  readonly model: string;
}

export class EmbeddingModelReadError extends Error {
  readonly file: string;
  constructor(file: string, cause: string) {
    super(`embedding-model record ${file} exists but could not be read: ${cause}`);
    this.name = "EmbeddingModelReadError";
    this.file = file;
  }
}

export function embeddingModelPath(dataDir: string): string {
  return join(lanceDbDir(dataDir), ".embedding_model");
}

function isNotFound(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

export function readEmbeddingModel(
  dataDir: string,
): EmbeddingModelRecord | "malformed" | undefined {
  const file = embeddingModelPath(dataDir);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw new EmbeddingModelReadError(file, e instanceof Error ? e.message : String(e));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "malformed";
  }
  if (typeof parsed !== "object" || parsed === null) return "malformed";
  const { provider, model } = parsed as Record<string, unknown>;
  if (typeof provider !== "string" || typeof model !== "string") return "malformed";
  return { provider, model };
}

export function writeEmbeddingModel(dataDir: string, record: EmbeddingModelRecord): void {
  const dir = lanceDbDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.embedding_model.${randomUUID()}.tmp`);
  const body = JSON.stringify({ provider: record.provider, model: record.model });
  writeFileSync(tmp, `${body}\n`, "utf8");
  renameSync(tmp, embeddingModelPath(dataDir));
}

function describeModel(record: EmbeddingModelRecord | "malformed"): string {
  return record === "malformed" ? "unknown" : `${record.provider}/${record.model}`;
}

export interface ReconcileStoreOptions {
  readonly dataDir: string;
  readonly slugs: readonly string[];
  readonly dim: number;
  readonly model: EmbeddingModelRecord;
  readonly binaryVersion?: number;
  readonly logger?: Logger;
  readonly connect?: typeof lancedb.connect;
}

async function dropTable(
  db: lancedb.Connection,
  dbPath: string,
  slug: string,
  logger: ReconcileStoreOptions["logger"],
): Promise<void> {
  try {
    await db.dropTable(slug);
  } catch (e) {
    logger?.warn("indexer: table could not be dropped; removing its folder", {
      vault: slug,
      error: e instanceof Error ? e.message : String(e),
    });
    rmSync(join(dbPath, `${slug}.lance`), { recursive: true, force: true });
  }
}

async function assertTableDim(db: lancedb.Connection, slug: string, dim: number): Promise<void> {
  let table: lancedb.Table;
  try {
    table = await db.openTable(slug);
  } catch {
    return;
  }
  let tableDim: number | null;
  try {
    tableDim = getTableDim(await table.schema());
  } catch {
    return;
  } finally {
    release(table);
  }
  if (tableDim !== dim) throw new StoreDimensionMismatchError(tableDim ?? 0, dim);
}

export async function reconcileStore(opts: ReconcileStoreOptions): Promise<void> {
  const binary = opts.binaryVersion ?? PIPELINE_VERSION;
  const current = readPipelineVersion(opts.dataDir);
  if (current !== undefined && current > binary) {
    throw new PipelineVersionMismatchError(current, binary);
  }
  const recorded = readEmbeddingModel(opts.dataDir);
  const versionStale = current !== binary;
  const modelChanged =
    recorded !== undefined &&
    (recorded === "malformed" ||
      recorded.provider !== opts.model.provider ||
      recorded.model !== opts.model.model);
  const oldVersion = current ?? 1;
  const connect = opts.connect ?? lancedb.connect;
  const dbPath = lanceDbDir(opts.dataDir);
  if (existsSync(dbPath)) {
    const db = await connect(dbPath);
    try {
      const existing = new Set(await db.tableNames());
      if (recorded !== undefined && modelChanged) {
        for (const slug of existing) {
          opts.logger?.info(
            `embedding model changed: dropping table ${slug} (model: ${describeModel(recorded)} → ${opts.model.provider}/${opts.model.model})`,
          );
          await dropTable(db, dbPath, slug, opts.logger);
        }
        existing.clear();
      } else if (versionStale) {
        for (const slug of existing) {
          opts.logger?.info(
            `pipeline upgrade: rebuilding vault ${slug} (version: ${oldVersion} → ${binary})`,
          );
          await dropTable(db, dbPath, slug, opts.logger);
        }
        existing.clear();
      }
      for (const slug of opts.slugs) {
        if (existing.has(slug)) await assertTableDim(db, slug, opts.dim);
      }
    } finally {
      release(db);
    }
  }
  if (versionStale) writePipelineVersion(opts.dataDir, binary);
  if (recorded === undefined || modelChanged) writeEmbeddingModel(opts.dataDir, opts.model);
}
