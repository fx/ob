import type { Stats } from "node:fs";
import { DocNotFoundError, InvalidPathError } from "../errors.ts";
import { isTextPath } from "./contentType.ts";
import { type GuardContext, OversizeReadError, guardedRead } from "./guarded.ts";
import type { VaultPath } from "./path.ts";
import { type WalkHooks, isUnreadable, walkVaultEntries } from "./paths.ts";

export const MAX_LINE_CHARS = 1000;

export type ScanReason = "limit" | "bytes" | null;

export interface ScanParams {
  readonly boundary: GuardContext;
  readonly prefix: string;
  readonly source: string;
  readonly flags: string;
  readonly limit: number;
  readonly context: number;
  readonly byteBudget: number;
  readonly maxFileBytes: number;
}

export interface GrepMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
  readonly textStart: number;
  readonly before?: string[];
  readonly after?: string[];
}

export interface Checkpoint {
  readonly type: "checkpoint";
  readonly matches: GrepMatch[];
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly unreadable?: string[];
  readonly done?: { readonly reason: ScanReason };
}

export interface ScanFailure {
  readonly type: "error";
  readonly message: string;
}

export type WorkerMessage = Checkpoint | ScanFailure;

export interface ScanHooks {
  readonly beforeReadDir?: (path: string) => Promise<void>;
  readonly beforeRead?: (path: string) => Promise<void>;
  readonly afterStat?: (path: string) => Promise<void>;
  readonly afterChunk?: (path: string) => Promise<void>;
  readonly onRead?: (path: string, bytesRead: number) => void;
  readonly beforeMatch?: (path: string, line: number) => Promise<void>;
}

export interface WorkerScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: WorkerMessage): void;
}

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

export function clipLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const cps = Array.from(line);
  return cps.length <= MAX_LINE_CHARS ? line : cps.slice(0, MAX_LINE_CHARS).join("");
}

export function windowLine(line: string, at: number): { text: string; textStart: number } {
  if (line.length <= MAX_LINE_CHARS) return { text: line, textStart: 1 };
  const cps = Array.from(line);
  if (cps.length <= MAX_LINE_CHARS) return { text: line, textStart: 1 };
  const start = Math.max(0, Math.min(at - MAX_LINE_CHARS / 2, cps.length - MAX_LINE_CHARS));
  return { text: cps.slice(start, start + MAX_LINE_CHARS).join(""), textStart: start + 1 };
}

interface ScanState {
  scanned: number;
  skipped: number;
  bytes: number;
  found: number;
  pending: GrepMatch[];
  unreadable: string[];
}

interface OpenMatch {
  readonly match: GrepMatch;
  readonly after: string[];
}

export async function scan(
  p: ScanParams,
  post: (message: WorkerMessage) => void,
  hooks: ScanHooks = {},
): Promise<void> {
  const re = new RegExp(p.source, p.flags);
  const st: ScanState = {
    scanned: 0,
    skipped: 0,
    bytes: 0,
    found: 0,
    pending: [],
    unreadable: [],
  };
  const checkpoint = (reason?: ScanReason): void => {
    const matches = st.pending;
    const unreadable = st.unreadable;
    st.pending = [];
    st.unreadable = [];
    post({
      type: "checkpoint",
      matches,
      filesScanned: st.scanned,
      filesSkipped: st.skipped,
      ...(unreadable.length > 0 && { unreadable }),
      ...(reason !== undefined && { done: { reason } }),
    });
  };
  const onReadError = (rel: string, error: unknown): void => {
    if (error instanceof InvalidPathError) return;
    if (!isUnreadable(error)) throw error;
    st.unreadable.push(rel);
    checkpoint();
  };
  const descend = (dir: string): boolean => {
    const d = `${dir}/`;
    return p.prefix.startsWith(d) || d.startsWith(p.prefix);
  };

  const walkHooks: WalkHooks = {
    onReadError,
    ...(hooks.beforeReadDir !== undefined && { beforeReadDir: hooks.beforeReadDir }),
  };
  for await (const ent of walkVaultEntries(p.boundary, "", descend, walkHooks)) {
    if (ent.type !== "file" || !ent.rel.startsWith(p.prefix) || !isTextPath(ent.rel)) continue;
    const bytes = await readForScan(p, st, ent.rel, hooks);
    if (bytes === null) continue;
    if (bytes === "bytes") return checkpoint("bytes");
    if (bytes === "skip" || bytes.includes(0)) {
      st.skipped++;
      checkpoint();
      continue;
    }
    const lines = splitLines(new TextDecoder().decode(bytes));
    const limited = await searchLines(p, re, ent.rel, lines, st, checkpoint, hooks);
    st.scanned++;
    if (limited) return checkpoint("limit");
    checkpoint();
  }
  checkpoint(null);
}

class ByteBudgetExceeded extends Error {
  constructor() {
    super("byte budget exceeded");
  }
}

async function readForScan(
  p: ScanParams,
  st: ScanState,
  rel: VaultPath,
  hooks: ScanHooks,
): Promise<Uint8Array | "skip" | "bytes" | null> {
  const { afterStat, afterChunk, onRead } = hooks;
  let limit = 0;
  try {
    await hooks.beforeRead?.(rel);
    const read = await guardedRead(p.boundary, rel, {
      maxBytes: p.maxFileBytes,
      readLimit: (stat) => {
        const remaining = p.byteBudget - st.bytes;
        if (Math.min(stat.size, p.maxFileBytes + 1) > remaining) throw new ByteBudgetExceeded();
        limit = Math.min(p.maxFileBytes + 1, remaining);
        return limit;
      },
      onRead: (n: number) => {
        st.bytes += n;
        onRead?.(rel, n);
      },
      ...(afterStat !== undefined && { afterStat: () => afterStat(rel) }),
      ...(afterChunk !== undefined && { afterChunk: () => afterChunk(rel) }),
    });
    const endSize = (read.endStat as Stats).size;
    if (read.bytes.byteLength === limit && endSize > limit) return "bytes";
    return read.bytes;
  } catch (e) {
    if (e instanceof ByteBudgetExceeded) return "bytes";
    if (e instanceof DocNotFoundError) return null;
    if (e instanceof InvalidPathError || e instanceof OversizeReadError) return "skip";
    if (!isUnreadable(e)) throw e;
    st.unreadable.push(rel);
    return "skip";
  }
}

async function searchLines(
  p: ScanParams,
  re: RegExp,
  path: string,
  lines: readonly string[],
  st: ScanState,
  checkpoint: () => void,
  hooks: ScanHooks,
): Promise<boolean> {
  const open: OpenMatch[] = [];
  const reach = (j: number): void => {
    for (const o of open) o.after.push(clipLine(lines[j] as string));
    while (open.length > 0 && (open[0] as OpenMatch).after.length >= p.context) {
      st.pending.push((open.shift() as OpenMatch).match);
    }
  };
  for (let j = 0; j < lines.length; j++) {
    reach(j);
    if (st.pending.length > 0) checkpoint();
    await hooks.beforeMatch?.(path, j + 1);
    const line = lines[j] as string;
    const m = re.exec(line);
    if (m === null) continue;
    if (st.found === p.limit) {
      for (let k = j + 1; k < lines.length && open.length > 0; k++) reach(k);
      for (const o of open) st.pending.push(o.match);
      return true;
    }
    st.found++;
    const at = Array.from(line.slice(0, m.index)).length;
    const { text, textStart } = windowLine(line, at);
    const base = { path, line: j + 1, column: at + 1, text, textStart };
    if (p.context === 0) {
      st.pending.push(base);
      continue;
    }
    const before = lines.slice(Math.max(0, j - p.context), j).map(clipLine);
    const after: string[] = [];
    open.push({ match: { ...base, before, after }, after });
  }
  for (const o of open) st.pending.push(o.match);
  return false;
}

export function attach(scope: WorkerScope, hooks: ScanHooks = {}): void {
  scope.onmessage = (event: MessageEvent): void => {
    scan(event.data as ScanParams, (m) => scope.postMessage(m), hooks).catch((e: unknown) => {
      scope.postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) });
    });
  };
}

if (!Bun.isMainThread) attach(globalThis as unknown as WorkerScope);
