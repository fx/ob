import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import {
  DocNotFoundError,
  InvalidBodyError,
  InvalidInputError,
  InvalidPathError,
  PatchAmbiguousError,
  PatchNoMatchError,
  UnsupportedMediaTypeError,
  VaultNotFoundError,
} from "../errors.ts";
import { serializeNote } from "../frontmatter.ts";
import type { Indexer } from "../indexer/index.ts";
import type { Logger } from "../log.ts";
import { detectContentType, isMarkdownPath, isTextPath } from "./contentType.ts";
import type { GrepWorkerHandle } from "./grep.ts";
import { assertContained, atStep, type GuardSite, guardContext, guardedRead } from "./guarded.ts";
import { pathLockKey, withPathLock } from "./lock.ts";
import { safeJoin, type VaultPath, vaultPath } from "./path.ts";
import { lstatDestination, publishFile, publishWithParents, warnTempLeft } from "./publish.ts";
import { decodeUtf8 } from "./utf8.ts";

export interface VaultDescriptor {
  readonly slug: string;
  readonly name: string;
  readonly root: string;
}

export interface VaultServiceDeps {
  vault(slug: string): VaultDescriptor | null;
  readonly indexer: Pick<
    Indexer,
    "reindex" | "drop" | "dropHidden" | "search" | "tags" | "indexedPaths" | "isIndexable"
  >;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly randomUUID?: () => string;
  readonly logger?: Logger;
  readonly hooks?: PathOpHooks;
  readonly linkScope?: (slug: string) => LinkScope | null;
  readonly spawnGrepWorker?: () => GrepWorkerHandle;
}

export interface LinkScope {
  readonly root: string;
  readonly prefix: string;
}

export interface PathOpHooks {
  readonly beforeRead?: (path: string) => Promise<void>;
  readonly beforeReadDir?: (path: string) => Promise<void>;
  readonly afterOpenDir?: (path: string) => Promise<void>;
  readonly beforeListRead?: (path: string) => Promise<void>;
  readonly beforeRemove?: (path: string) => Promise<void>;
  readonly afterRemove?: (path: string) => Promise<void>;
  readonly beforeStep?: (site: GuardSite, paths: readonly string[]) => Promise<void>;
  readonly onLinkParse?: (path: string) => void;
}

export interface ReadFileResult {
  readonly path: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
}

export type WriteBody =
  | { readonly kind: "raw"; readonly contentType: string; readonly bytes: Uint8Array }
  | {
      readonly kind: "markdown";
      readonly content: string | Uint8Array;
      readonly frontmatter?: Record<string, unknown>;
    };

export interface WriteFileResult {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly created: boolean;
  readonly indexed: boolean;
}

export interface AppendFileResult {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly indexed: boolean;
}

export interface PatchEditInput {
  readonly old: string;
  readonly new: string;
  readonly replaceAll?: boolean | undefined;
}

export interface PatchFileBody {
  readonly edits: readonly PatchEditInput[];
}

export interface PatchFileResult extends WriteFileResult {
  readonly edits: number;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function monotonicNow(): number {
  return performance.now();
}

export function resolveVault(deps: VaultServiceDeps, slug: string): VaultDescriptor {
  const v = deps.vault(slug);
  if (v === null) throw new VaultNotFoundError(slug);
  return v;
}

export async function tryReindexResult(
  deps: VaultServiceDeps,
  slug: string,
  path: VaultPath,
): Promise<{ ok: boolean; indexed: boolean }> {
  try {
    return { ok: true, indexed: (await deps.indexer.reindex(slug, path)).indexed };
  } catch (e) {
    deps.logger?.warn("indexer.reindex failed; chokidar will reconcile", {
      vault: slug,
      path,
      error: e instanceof Error ? e.message : String(e),
    });
    return { ok: false, indexed: false };
  }
}

async function tryReindex(deps: VaultServiceDeps, slug: string, path: VaultPath): Promise<boolean> {
  return (await tryReindexResult(deps, slug, path)).indexed;
}

export async function readFile(
  deps: VaultServiceDeps,
  slug: string,
  raw: string,
): Promise<ReadFileResult> {
  const path = vaultPath(raw);
  const { bytes, stat } = await guardedRead(guardContext(deps, slug), path);
  return {
    path,
    contentType: detectContentType(path),
    bytes,
    mtimeMs: stat.mtimeMs,
    size: bytes.byteLength,
    sha256: sha256(bytes),
  };
}

function serializeMarkdown(content: string, frontmatter?: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(serializeNote(content, frontmatter));
}

function markdownBytes(
  content: string | Uint8Array,
  frontmatter?: Record<string, unknown>,
): Uint8Array {
  const text = typeof content === "string" ? content : decodeUtf8(content);
  if (text === null) {
    throw new InvalidInputError("Markdown content is not UTF-8 text");
  }
  return serializeMarkdown(text, frontmatter);
}

interface Published {
  readonly stat: Stats;
  readonly existed: boolean;
}

async function publishLocked(
  deps: VaultServiceDeps,
  slug: string,
  abs: string,
  path: VaultPath,
  bytes: Uint8Array,
): Promise<Published> {
  const g = guardContext(deps, slug);
  await assertContained(g, abs);
  const existing = await lstatDestination(abs, path);
  if (existing !== null) refuseUnlessFile(existing, path);
  const uuid = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
  let stat: Stats | undefined;
  await publishWithParents(g, abs, path, async () => {
    stat = await publishFile({
      g,
      site: "write",
      dstAbs: abs,
      dst: path,
      bytes,
      replace: true,
      uuid,
      onTempLeft: warnTempLeft(deps.logger, slug, path),
    });
  });
  return { stat: stat as Stats, existed: existing !== null };
}

const FOLDER_IN_PLACE = "is a folder, not a file";

const NOT_REGULAR = "not a regular file";

function refuseUnlessFile(st: Stats, path: VaultPath): void {
  if (st.isDirectory()) throw new InvalidPathError(path, FOLDER_IN_PLACE);
  if (!st.isFile()) throw new InvalidPathError(path, NOT_REGULAR);
}

async function refuseEntry(
  deps: VaultServiceDeps,
  slug: string,
  root: string,
  path: VaultPath,
): Promise<string> {
  const abs = safeJoin(root, path);
  await assertContained(guardContext(deps, slug), abs);
  const st = await lstatDestination(abs, path);
  if (st !== null) refuseUnlessFile(st, path);
  return abs;
}

async function readLocked(
  deps: VaultServiceDeps,
  slug: string,
  path: VaultPath,
): Promise<Uint8Array> {
  const g = guardContext(deps, slug);
  await atStep(g, "write.read", [safeJoin(g.base, path)]);
  return (await guardedRead(g, path)).bytes;
}

export async function writeFile(
  deps: VaultServiceDeps,
  slug: string,
  raw: string,
  body: WriteBody,
): Promise<WriteFileResult> {
  const path = vaultPath(raw);
  const v = resolveVault(deps, slug);
  const abs = await refuseEntry(deps, slug, v.root, path);
  const isMd = isMarkdownPath(path);
  if (body.kind === "markdown" && !isMd) {
    throw new UnsupportedMediaTypeError(
      `markdown body not allowed for non-Markdown path "${path}"`,
      path,
    );
  }
  const bytes =
    body.kind === "markdown" ? markdownBytes(body.content, body.frontmatter) : body.bytes;
  return withPathLock(pathLockKey(v.root, path), async () => {
    const { stat, existed } = await publishLocked(deps, slug, abs, path, bytes);
    const indexed = await tryReindex(deps, slug, path);
    return {
      path,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: sha256(bytes),
      contentType: detectContentType(path),
      created: !existed,
      indexed,
    };
  });
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let from = 0;
  for (let i = haystack.indexOf(needle, from); i >= 0; i = haystack.indexOf(needle, from)) {
    count++;
    from = i + needle.length;
  }
  return count;
}

function applyEdits(buffer: string, edits: readonly PatchEditInput[]): string {
  let buf = buffer;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i] as PatchEditInput;
    if (edit.old === edit.new) {
      throw new InvalidBodyError(`patch edit ${i} is a no-op (old === new)`, { editIndex: i });
    }
    const occurrences = countOccurrences(buf, edit.old);
    if (occurrences === 0) throw new PatchNoMatchError(i);
    if (edit.replaceAll === true) {
      buf = buf.replaceAll(edit.old, () => edit.new);
    } else {
      if (occurrences > 1) throw new PatchAmbiguousError(i, occurrences);
      buf = buf.replace(edit.old, () => edit.new);
    }
  }
  return buf;
}

export async function patchFile(
  deps: VaultServiceDeps,
  slug: string,
  raw: string,
  body: PatchFileBody,
): Promise<PatchFileResult> {
  const path = vaultPath(raw);
  const v = resolveVault(deps, slug);
  const abs = await refuseEntry(deps, slug, v.root, path);
  if (!isTextPath(path)) {
    throw new UnsupportedMediaTypeError(`patch not supported on non-text path "${path}"`, path);
  }
  return withPathLock(pathLockKey(v.root, path), async () => {
    const raw = await readLocked(deps, slug, path);
    if (raw.byteLength === 0) {
      throw new DocNotFoundError(path);
    }
    const original = decodeUtf8(raw);
    if (original === null) {
      throw new UnsupportedMediaTypeError(`patch not supported on "${path}": not UTF-8 text`, path);
    }
    const next = applyEdits(original, body.edits);
    const bytes = new TextEncoder().encode(next);
    const { stat } = await publishLocked(deps, slug, abs, path, bytes);
    const indexed = await tryReindex(deps, slug, path);
    return {
      path,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: sha256(bytes),
      contentType: detectContentType(path),
      created: false,
      indexed,
      edits: body.edits.length,
    };
  });
}

export async function appendFile(
  deps: VaultServiceDeps,
  slug: string,
  raw: string,
  bytes: Uint8Array,
): Promise<AppendFileResult> {
  const path = vaultPath(raw);
  const v = resolveVault(deps, slug);
  const abs = await refuseEntry(deps, slug, v.root, path);
  if (!isTextPath(path)) {
    throw new UnsupportedMediaTypeError(`append not supported on non-text path "${path}"`, path);
  }
  return withPathLock(pathLockKey(v.root, path), async () => {
    const original = await readLocked(deps, slug, path);
    const combined = new Uint8Array(original.byteLength + bytes.byteLength);
    combined.set(original, 0);
    combined.set(bytes, original.byteLength);
    const { stat } = await publishLocked(deps, slug, abs, path, combined);
    const indexed = await tryReindex(deps, slug, path);
    return {
      path,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: sha256(combined),
      contentType: detectContentType(path),
      indexed,
    };
  });
}
