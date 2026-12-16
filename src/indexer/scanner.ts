import { createHash } from "node:crypto";
import { type Dirent, readdirSync } from "node:fs";
import { constants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { assertSafeRelativePath } from "../errors.ts";
import { isCanonicalPath } from "../vault/path.ts";

const MARKDOWN_RE = /\.(?:md|markdown)$/i;

export function shouldIgnorePath(relPath: string): boolean {
  const parts = relPath.split(sep);
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p.startsWith(".")) return true;
    if (p === "node_modules") return true;
  }
  return false;
}

export function isMarkdownFile(relPath: string): boolean {
  return MARKDOWN_RE.test(relPath);
}

export async function isIndexablePath(root: string, rel: string): Promise<boolean> {
  try {
    assertSafeRelativePath(rel);
  } catch {
    return false;
  }
  if (!isCanonicalPath(rel) || shouldIgnorePath(rel) || !isMarkdownFile(rel)) return false;
  const segments = rel.split("/");
  let current = root;
  try {
    for (let i = 0; i < segments.length; i++) {
      current = join(current, segments[i] as string);
      const st = await lstat(current);
      const isLeaf = i === segments.length - 1;
      if (isLeaf ? !st.isFile() : !st.isDirectory()) return false;
    }
  } catch {
    return false;
  }
  return true;
}

export class NotIndexableReadError extends Error {
  constructor(path: string) {
    super(path);
  }
}

export function isNotIndexableRead(e: unknown): boolean {
  if (e instanceof NotIndexableReadError) return true;
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

const NO_FOLLOW_READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface NoteRead {
  readonly content: string;
  readonly mtimeMs: number;
}

export async function readRegularNote(absPath: string): Promise<NoteRead> {
  const handle = await open(absPath, NO_FOLLOW_READ);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new NotIndexableReadError(absPath);
    return { mtimeMs: opened.mtimeMs, content: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
}

export async function readRegularNoFollow(absPath: string): Promise<string> {
  return (await readRegularNote(absPath)).content;
}

export interface ReadIndexableHooks {
  readonly afterOpen?: () => Promise<void>;
}

export async function readIndexable(
  root: string,
  rel: string,
  hooks: ReadIndexableHooks = {},
): Promise<string | null> {
  return (await readIndexableNote(root, rel, hooks))?.content ?? null;
}

export async function readIndexableNote(
  root: string,
  rel: string,
  hooks: ReadIndexableHooks = {},
): Promise<NoteRead | null> {
  try {
    if (!(await isIndexablePath(root, rel))) return null;
    const abs = join(root, rel);
    const handle = await open(abs, NO_FOLLOW_READ);
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return null;
      await hooks.afterOpen?.();
      if (!(await isIndexablePath(root, rel))) return null;
      const now = await lstat(abs);
      if (now.dev !== opened.dev || now.ino !== opened.ino) return null;
      return { mtimeMs: opened.mtimeMs, content: await handle.readFile("utf8") };
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (isNotIndexableRead(e)) return null;
    throw e;
  }
}

export interface ScannerFile {
  readonly absPath: string;
  readonly relPath: string;
}

export function* walkVault(root: string): Generator<ScannerFile> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs);
      if (shouldIgnorePath(rel)) continue;
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isMarkdownFile(rel)) continue;
      yield { absPath: abs, relPath: rel.split(sep).join("/") };
    }
  }
}

export type ScanProcessor = (file: ScannerFile, content: string, sha256: string) => Promise<void>;

export interface ScanFingerprint {
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface ScanOptions {
  readonly concurrency?: number;
  readonly acquire?: () => Promise<() => void>;
  readonly lookupFingerprint?: (relPath: string) => Promise<ScanFingerprint | undefined>;
  readonly statMtimeMs?: (absPath: string) => Promise<number>;
  readonly readFile?: (absPath: string) => Promise<string | null>;
  readonly sha256?: (content: string) => string;
  readonly onReadError?: (file: ScannerFile, error: unknown) => Promise<void>;
}

const DEFAULT_CONCURRENCY = 4;

export function wholeMs(mtimeMs: number): number {
  return Math.floor(mtimeMs);
}

function defaultSha(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function defaultStatMtime(absPath: string): Promise<number> {
  const st = await stat(absPath);
  return st.mtimeMs;
}

export interface ScanSummary {
  readonly scanned: number;
  readonly skipped: number;
  readonly errors: number;
}

export async function scanVault(
  root: string,
  processFile: ScanProcessor,
  opts: ScanOptions = {},
): Promise<ScanSummary> {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const lookup = opts.lookupFingerprint ?? (async () => undefined);
  const statMtime = opts.statMtimeMs ?? defaultStatMtime;
  const read =
    opts.readFile ?? ((abs) => readIndexable(root, relative(root, abs).split(sep).join("/")));
  const shaFn = opts.sha256 ?? defaultSha;
  const acquire = opts.acquire ?? (async () => () => undefined);

  const iterator = walkVault(root)[Symbol.iterator]();
  let scanned = 0;
  let skipped = 0;
  let errors = 0;
  let storeFault: { readonly error: unknown } | undefined;

  async function lookupOrFault(relPath: string): Promise<ScanFingerprint | undefined> {
    try {
      return await lookup(relPath);
    } catch (e) {
      storeFault ??= { error: e };
      throw e;
    }
  }

  async function scanOne(file: ScannerFile): Promise<void> {
    if (!(await isIndexablePath(root, file.relPath))) return;
    const prev = await lookupOrFault(file.relPath);
    if (prev !== undefined) {
      let onDiskMtime: number | undefined;
      try {
        onDiskMtime = await statMtime(file.absPath);
      } catch {}
      if (onDiskMtime !== undefined && wholeMs(onDiskMtime) === wholeMs(prev.mtimeMs)) {
        skipped++;
        return;
      }
    }
    let content: string | null;
    try {
      content = await read(file.absPath);
    } catch (e) {
      await opts.onReadError?.(file, e);
      throw e;
    }
    if (content === null) return;
    const sha = shaFn(content);
    if (prev !== undefined && prev.sha256 === sha) {
      skipped++;
      return;
    }
    await processFile(file, content, sha);
    scanned++;
  }

  async function worker(): Promise<void> {
    while (storeFault === undefined) {
      const next = iterator.next();
      if (next.done === true) return;
      let release: () => void;
      try {
        release = await acquire();
      } catch (e) {
        storeFault ??= { error: e };
        return;
      }
      try {
        await scanOne(next.value);
      } catch {
        errors++;
      } finally {
        release();
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < concurrency; i++) workers.push(worker());
  await Promise.all(workers);
  if (storeFault !== undefined) throw storeFault.error;
  return { scanned, skipped, errors };
}
