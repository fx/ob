import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import {
  DocNotFoundError,
  InvalidBodyError,
  InvalidInputError,
  PatchAmbiguousError,
  PatchNoMatchError,
  UnsupportedMediaTypeError,
  VaultNotFoundError,
} from "../errors.ts";
import { serializeNote } from "../frontmatter.ts";
import type { Indexer } from "../indexer/index.ts";
import type { Logger } from "../log.ts";
import { detectContentType, isMarkdownPath, isTextPath } from "./contentType.ts";
import type { GuardSite } from "./guarded.ts";
import { pathLockKey, withPathLock } from "./lock.ts";
import { assertNotSymlinkEscape, safeJoin } from "./path.ts";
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
}

export interface LinkScope {
  readonly root: string;
  readonly prefix: string;
}

export interface PathOpHooks {
  readonly beforeReadDir?: (path: string) => Promise<void>;
  readonly beforeListRead?: (path: string) => Promise<void>;
  readonly beforeRemove?: (path: string) => Promise<void>;
  readonly afterRemove?: (path: string) => Promise<void>;
  readonly beforeStep?: (site: GuardSite, paths: readonly string[]) => Promise<void>;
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
  readonly replaceAll?: boolean;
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
  path: string,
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

async function tryReindex(deps: VaultServiceDeps, slug: string, path: string): Promise<boolean> {
  return (await tryReindexResult(deps, slug, path)).indexed;
}

export async function readFile(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
): Promise<ReadFileResult> {
  const v = resolveVault(deps, slug);
  const abs = safeJoin(v.root, path);
  await assertNotSymlinkEscape(abs, v.root);
  let stat: import("node:fs").Stats;
  let bytes: Buffer;
  try {
    stat = await fs.stat(abs);
    bytes = await fs.readFile(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new DocNotFoundError(path);
    throw e;
  }
  const view = new Uint8Array(bytes.byteLength);
  view.set(bytes);
  return {
    path,
    contentType: detectContentType(path),
    bytes: view,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    sha256: sha256(view),
  };
}

function serializeMarkdown(content: string, frontmatter?: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(serializeNote(content, frontmatter));
}

async function atomicWrite(
  abs: string,
  bytes: Uint8Array,
  randomUUID: () => string,
): Promise<void> {
  await fs.mkdir(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp.${randomUUID()}`;
  await fs.writeFile(tmp, bytes);
  await fs.rename(tmp, abs);
}

async function existed(abs: string): Promise<boolean> {
  try {
    await fs.stat(abs);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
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

export async function writeFile(
  deps: VaultServiceDeps,
  slug: string,
  path: string,
  body: WriteBody,
): Promise<WriteFileResult> {
  const v = resolveVault(deps, slug);
  const abs = safeJoin(v.root, path);
  await assertNotSymlinkEscape(abs, v.root);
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
    const wasExisting = await existed(abs);
    const randomUUID = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
    await atomicWrite(abs, bytes, randomUUID);
    const indexed = await tryReindex(deps, slug, path);
    const stat = await fs.stat(abs);
    return {
      path,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256: sha256(bytes),
      contentType: detectContentType(path),
      created: !wasExisting,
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
  path: string,
  body: PatchFileBody,
): Promise<PatchFileResult> {
  const v = resolveVault(deps, slug);
  const abs = safeJoin(v.root, path);
  await assertNotSymlinkEscape(abs, v.root);
  if (!isTextPath(path)) {
    throw new UnsupportedMediaTypeError(`patch not supported on non-text path "${path}"`, path);
  }
  return withPathLock(pathLockKey(v.root, path), async () => {
    let raw: Buffer;
    try {
      raw = await fs.readFile(abs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new DocNotFoundError(path);
      throw e;
    }
    if (raw.byteLength === 0) {
      throw new DocNotFoundError(path);
    }
    const original = decodeUtf8(new Uint8Array(raw));
    if (original === null) {
      throw new UnsupportedMediaTypeError(`patch not supported on "${path}": not UTF-8 text`, path);
    }
    const next = applyEdits(original, body.edits);
    const bytes = new TextEncoder().encode(next);
    const randomUUID = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
    await atomicWrite(abs, bytes, randomUUID);
    const indexed = await tryReindex(deps, slug, path);
    const stat = await fs.stat(abs);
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
  path: string,
  bytes: Uint8Array,
): Promise<AppendFileResult> {
  const v = resolveVault(deps, slug);
  const abs = safeJoin(v.root, path);
  await assertNotSymlinkEscape(abs, v.root);
  if (!isTextPath(path)) {
    throw new UnsupportedMediaTypeError(`append not supported on non-text path "${path}"`, path);
  }
  return withPathLock(pathLockKey(v.root, path), async () => {
    let original: Buffer;
    try {
      original = await fs.readFile(abs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new DocNotFoundError(path);
      throw e;
    }
    const combined = new Uint8Array(original.byteLength + bytes.byteLength);
    const origView = new Uint8Array(original.byteLength);
    origView.set(original);
    combined.set(origView, 0);
    combined.set(bytes, original.byteLength);
    const randomUUID = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
    await atomicWrite(abs, combined, randomUUID);
    const indexed = await tryReindex(deps, slug, path);
    const stat = await fs.stat(abs);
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
