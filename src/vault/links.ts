import { basename } from "node:path";
import { remark } from "remark";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";
import { isClientError, OBError, reportFailure } from "../errors.ts";
import { atStep, guardedRead } from "./guarded.ts";
import type { GuardContext } from "./hooks.ts";
import { pathLockKey, withPathLock } from "./lock.ts";
import { comparePaths } from "./order.ts";
import { safeJoin, type VaultPath, vaultPath } from "./path.ts";
import { publishFile, warnTempLeft } from "./publish.ts";
import { type LinkScope, tryReindexResult, type VaultServiceDeps } from "./service.ts";
import { decodeUtf8 } from "./utf8.ts";

export interface FoundLink {
  readonly kind: "wiki" | "md";
  readonly linkpath: string;
  readonly start: number;
  readonly end: number;
  readonly angle: boolean;
  readonly constructStart: number;
  readonly constructEnd: number;
}

const parser = remark().use(remarkFrontmatter, ["yaml"]).use(remarkGfm);

function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  visit(parser.parse(text), (node) => {
    if (node.type !== "code" && node.type !== "inlineCode") return;
    const pos = node.position as NonNullable<typeof node.position>;
    ranges.push([pos.start.offset as number, pos.end.offset as number]);
  });
  return ranges.sort((a, b) => a[0] - b[0]);
}

export interface ScanMeter {
  steps: number;
}

class RangeCursor {
  private next = 0;
  private readonly ranges: readonly (readonly [number, number])[];
  private readonly meter: ScanMeter;
  constructor(ranges: readonly (readonly [number, number])[], meter: ScanMeter) {
    this.ranges = ranges;
    this.meter = meter;
  }

  has(i: number): boolean {
    this.meter.steps++;
    while (this.next < this.ranges.length && (this.ranges[this.next] as [number, number])[1] <= i) {
      this.meter.steps++;
      this.next++;
    }
    const range = this.ranges[this.next];
    return range !== undefined && i >= range[0];
  }
}

interface WikiMatch {
  readonly at: number;
  readonly innerStart: number;
  readonly inner: string;
  readonly end: number;
}

function wikilinkMatches(text: string, meter: ScanMeter): WikiMatch[] {
  const matches: WikiMatch[] = [];
  let floor = 0;
  let from = 0;
  for (let p = text.indexOf("[["); p >= 0; p = text.indexOf("[[", from)) {
    meter.steps += p + 2 - from;
    let q = p + 2;
    for (; q < text.length; q++) {
      meter.steps++;
      const c = text[q];
      if (c === "[" || c === "]" || c === "\n") break;
    }
    if (text[q] === "]" && text[q + 1] === "]") {
      const at = p - 1 >= floor && text[p - 1] === "!" ? p - 1 : p;
      matches.push({ at, innerStart: p + 2, inner: text.slice(p + 2, q), end: q + 2 });
      floor = q + 2;
      from = q + 2;
    } else {
      from = p + 1;
    }
  }
  return matches;
}

const ESCAPABLE = /[!-/:-@[-`{-~]/;

function unescapeMd(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    const next = s[i + 1];
    if (c === "\\" && next !== undefined && ESCAPABLE.test(next)) {
      out += next;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

function percentDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

class BracketCursor {
  private next = 0;
  private readonly open: number[] = [];
  private readonly text: string;
  private readonly code: RangeCursor;
  private readonly meter: ScanMeter;
  constructor(text: string, code: RangeCursor, meter: ScanMeter) {
    this.text = text;
    this.code = code;
    this.meter = meter;
  }

  before(close: number): number {
    const { text } = this;
    this.meter.steps++;
    for (; this.next < close; this.next++) {
      this.meter.steps++;
      const i = this.next;
      const c = text[i];
      if (c === "\n" && text[i - 1] === "\n") this.open.length = 0;
      else if (text[i - 1] === "\\") continue;
      else if (c === "[") this.open.push(this.code.has(i) ? -1 : i);
      else if (c === "]") this.open.pop();
    }
    return this.open.at(-1) ?? -1;
  }
}

interface Destination {
  readonly start: number;
  readonly end: number;
  readonly angle: boolean;
  readonly next: number;
}

interface PlainTables {
  readonly depth: Int32Array;
  readonly space: Int32Array;
  readonly drop: Int32Array;
}

class DestinationScanner {
  private live: Uint8Array | null = null;
  private plain: PlainTables | null = null;
  private readonly closers = new Map<string, Int32Array>();
  private readonly afterTitle = new Map<number, number>();
  private readonly text: string;
  private readonly meter: ScanMeter;
  constructor(text: string, meter: ScanMeter) {
    this.text = text;
    this.meter = meter;
  }

  skipSpace(i: number): number {
    const { text } = this;
    let j = i;
    let newlines = 0;
    while (j < text.length) {
      this.meter.steps++;
      const c = text[j];
      if (c === " " || c === "\t") j++;
      else if (c === "\n" && newlines === 0) {
        newlines++;
        j++;
      } else break;
    }
    return j;
  }

  destination(i: number): Destination | null {
    return this.text[i] === "<" ? this.angled(i) : this.unangled(i);
  }

  closingParen(i: number): number {
    const { text } = this;
    let j = this.skipSpace(i);
    const open = text[j];
    if (j > i && (open === '"' || open === "'" || open === "(")) {
      const end = this.nextLive(open === "(" ? ")" : open, j + 1);
      if (end >= text.length) return -1;
      j = this.spaceAfterTitle(end + 1);
    }
    return text[j] === ")" ? j : -1;
  }

  private angled(i: number): Destination | null {
    const { text } = this;
    for (let j = i + 1; j < text.length; j++) {
      this.meter.steps++;
      const c = text[j];
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "\n" || c === "<") return null;
      if (c === ">") return { start: i + 1, end: j, angle: true, next: j + 1 };
    }
    return null;
  }

  private unangled(i: number): Destination | null {
    const { depth, space, drop } = this.plainTables();
    const stop = space[i] as number;
    const close = (drop[i] as number) - 1;
    if (close < stop) return { start: i, end: close, angle: false, next: close };
    if (depth[stop] !== depth[i]) return null;
    return { start: i, end: stop, angle: false, next: stop };
  }

  private spaceAfterTitle(i: number): number {
    const known = this.afterTitle.get(i);
    if (known !== undefined) return known;
    const j = this.skipSpace(i);
    this.afterTitle.set(i, j);
    return j;
  }

  private liveMask(): Uint8Array {
    if (this.live !== null) return this.live;
    const { text } = this;
    const live = new Uint8Array(text.length);
    for (let k = 0; k < text.length; k++) {
      this.meter.steps++;
      if (text[k] === "\\") k++;
      else live[k] = 1;
    }
    this.live = live;
    return live;
  }

  private nextLive(c: string, from: number): number {
    let next = this.closers.get(c);
    if (next === undefined) {
      const { text } = this;
      const live = this.liveMask();
      next = new Int32Array(text.length + 1);
      next[text.length] = text.length;
      for (let k = text.length - 1; k >= 0; k--) {
        this.meter.steps++;
        next[k] = live[k] === 1 && text[k] === c ? k : (next[k + 1] as number);
      }
      this.closers.set(c, next);
    }
    return next[from] as number;
  }

  private plainTables(): PlainTables {
    if (this.plain !== null) return this.plain;
    const { text, meter } = this;
    const n = text.length;
    const live = this.liveMask();
    const depth = new Int32Array(n + 1);
    for (let k = 0; k < n; k++) {
      meter.steps++;
      const c = text[k];
      const step = live[k] !== 1 ? 0 : c === "(" ? 1 : c === ")" ? -1 : 0;
      depth[k + 1] = (depth[k] as number) + step;
    }
    const space = new Int32Array(n + 1);
    space[n] = n;
    for (let k = n - 1; k >= 0; k--) {
      meter.steps++;
      space[k] = live[k] === 1 && (text[k] as string) <= " " ? k : (space[k + 1] as number);
    }
    const drop = new Int32Array(n + 1);
    const lower: number[] = [];
    for (let k = n; k >= 0; k--) {
      meter.steps++;
      const here = depth[k] as number;
      while (lower.length > 0 && (depth[lower.at(-1) as number] as number) >= here) {
        meter.steps++;
        lower.pop();
      }
      drop[k] = lower.at(-1) ?? n + 1;
      lower.push(k);
    }
    this.plain = { depth, space, drop };
    return this.plain;
  }
}

const SCHEME_START = /[A-Za-z]/;

const SCHEME_REST = /[A-Za-z0-9+.-]/;

function isInternalDestination(text: string, dest: Destination, meter: ScanMeter): boolean {
  let first = "";
  for (let k = dest.start, index = 0; k < dest.end; index++) {
    meter.steps++;
    let c = text[k] as string;
    const next = text[k + 1];
    if (c === "\\" && k + 1 < dest.end && next !== undefined && ESCAPABLE.test(next)) {
      c = next;
      k += 2;
    } else {
      k++;
    }
    if (index === 0) {
      if (c === "#") return false;
      if (c !== "/" && !SCHEME_START.test(c)) return true;
      first = c;
    } else if (first === "/") {
      return c !== "/";
    } else if (c === ":") {
      return false;
    } else if (!SCHEME_REST.test(c)) {
      return true;
    }
  }
  return true;
}

function pathEnd(text: string, dest: Destination, meter: ScanMeter): number {
  let k = dest.start;
  for (; k < dest.end && text[k] !== "#"; k++) meter.steps++;
  return k;
}

function scanLinks(
  text: string,
  codeRanges: readonly (readonly [number, number])[],
  skipInsideWikilinks: boolean,
  meter: ScanMeter,
): FoundLink[] {
  const links: FoundLink[] = [];
  const wikiRanges: [number, number][] = [];
  const wikiCode = new RangeCursor(codeRanges, meter);
  for (const { at, innerStart, inner, end } of wikilinkMatches(text, meter)) {
    meter.steps += inner.length;
    if (wikiCode.has(at)) continue;
    wikiRanges.push([at, end]);
    let target = inner;
    const bar = inner.indexOf("|");
    if (bar >= 0) target = inner.slice(0, inner[bar - 1] === "\\" ? bar - 1 : bar);
    const hash = target.indexOf("#");
    const raw = hash >= 0 ? target.slice(0, hash) : target;
    const linkpath = raw.trim();
    if (linkpath === "") continue;
    const lead = raw.length - raw.trimStart().length;
    links.push({
      kind: "wiki",
      linkpath,
      start: innerStart + lead,
      end: innerStart + lead + linkpath.length,
      angle: false,
      constructStart: at,
      constructEnd: end,
    });
  }
  const code = new RangeCursor(codeRanges, meter);
  const wiki = new RangeCursor(skipInsideWikilinks ? wikiRanges : [], meter);
  const brackets = new BracketCursor(text, new RangeCursor(codeRanges, meter), meter);
  const destinations = new DestinationScanner(text, meter);
  let from = 0;
  for (let i = text.indexOf("]("); i >= 0; i = text.indexOf("](", i + 1)) {
    meter.steps += i + 1 - from;
    from = i + 1;
    if (code.has(i) || wiki.has(i) || text[i - 1] === "\\") continue;
    const open = brackets.before(i);
    if (open < 0) continue;
    const dest = destinations.destination(destinations.skipSpace(i + 2));
    const close = dest === null ? -1 : destinations.closingParen(dest.next);
    if (dest === null || close < 0) continue;
    if (!isInternalDestination(text, dest, meter)) continue;
    const rawPath = text.slice(dest.start, pathEnd(text, dest, meter));
    if (rawPath === "") continue;
    meter.steps += rawPath.length;
    links.push({
      kind: "md",
      linkpath: percentDecode(unescapeMd(rawPath)),
      start: dest.start,
      end: dest.start + rawPath.length,
      angle: dest.angle,
      constructStart: open,
      constructEnd: close + 1,
    });
  }
  return links.sort((a, b) => a.start - b.start);
}

export function findLinks(text: string, meter: ScanMeter = { steps: 0 }): FoundLink[] {
  return scanLinks(text, codeRanges(text), true, meter);
}

export function linkCandidates(text: string, meter: ScanMeter = { steps: 0 }): FoundLink[] {
  return scanLinks(text, [], false, meter);
}

export interface FileIndex {
  readonly byPath: ReadonlyMap<string, readonly string[]>;
  readonly bySuffix: ReadonlyMap<string, readonly string[]>;
}

const fold = (s: string): string => s.toLowerCase();

const folderOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

const segmentCount = (p: string): number => p.split("/").length;

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

export function buildFileIndex(files: readonly string[]): FileIndex {
  const byPath = new Map<string, string[]>();
  const bySuffix = new Map<string, string[]>();
  for (const f of [...files].sort(comparePaths)) {
    push(byPath, fold(f), f);
    const segs = f.split("/");
    for (let i = 1; i < segs.length; i++) push(bySuffix, fold(`/${segs.slice(i).join("/")}`), f);
  }
  return { byPath, bySuffix };
}

function caseTieBreak(candidates: readonly string[], form: string): string {
  return candidates.find((c) => c === form) ?? (candidates[0] as string);
}

function match(index: FileIndex, p: string): string | null {
  const exact = index.byPath.get(fold(p));
  if (exact !== undefined) return caseTieBreak(exact, p);
  const md = index.byPath.get(fold(`${p}.md`));
  return md === undefined ? null : caseTieBreak(md, `${p}.md`);
}

function joinNormalized(folder: string, rel: string): string | null {
  const out = folder === "" ? [] : folder.split("/");
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

export interface Resolution {
  readonly path: string;
  readonly step: 1 | 2 | 3;
}

type LinkShape = Pick<FoundLink, "kind" | "linkpath">;

const isRelativeSyntax = (lp: string): boolean => lp.startsWith("./") || lp.startsWith("../");

export function resolveLink(link: LinkShape, source: string, index: FileIndex): Resolution | null {
  const lp = link.linkpath;
  if (isRelativeSyntax(lp) || (link.kind === "md" && !lp.startsWith("/"))) {
    const r = joinNormalized(folderOf(source), lp);
    if (r === null) return null;
    const hit = match(index, r);
    if (hit !== null) return { path: hit, step: 1 };
  }
  const l = lp.startsWith("/") ? lp.slice(1) : lp;
  const abs = match(index, l);
  if (abs !== null) return { path: abs, step: 2 };
  let cands = [
    ...(index.bySuffix.get(fold(`/${l}`)) ?? []).map((p) => ({ p, form: l })),
    ...(index.bySuffix.get(fold(`/${l}.md`)) ?? []).map((p) => ({ p, form: `${l}.md` })),
  ];
  if (cands.length === 0) return null;
  const narrow = (keep: (c: (typeof cands)[number]) => boolean): void => {
    const kept = cands.filter(keep);
    if (kept.length > 0) cands = kept;
  };
  narrow((c) => c.p.endsWith(`/${c.form}`));
  narrow((c) => folderOf(c.p) === folderOf(source));
  const fewest = Math.min(...cands.map((c) => segmentCount(c.p)));
  narrow((c) => segmentCount(c.p) === fewest);
  cands.sort((a, b) => comparePaths(a.p, b.p));
  return { path: (cands[0] as (typeof cands)[number]).p, step: 3 };
}

function relativeForm(folder: string, target: string, dot: boolean): string {
  const from = folder === "" ? [] : folder.split("/");
  const to = target.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const rel = [...Array(from.length - common).fill(".."), ...to.slice(common)].join("/");
  return rel.startsWith("../") || !dot ? rel : `./${rel}`;
}

function encodeMd(p: string, angle: boolean): string {
  let out = p.replace(/[%#\\<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  if (!angle) out = out.replace(/[ ()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return out;
}

const hasExtension = (p: string): boolean => /\.[^./]+$/.test(p.slice(p.lastIndexOf("/") + 1));

function newLinkpath(
  link: FoundLink,
  text: string,
  step0: 1 | 2 | 3,
  target: string,
  s1: string,
  after: FileIndex,
): string | null {
  const omitMd = /\.md$/i.test(target) && !hasExtension(link.linkpath);
  const offset = link.start - link.constructStart;
  const emit = (p: string): string | null => {
    const bare = omitMd ? p.slice(0, -3) : p;
    const raw = link.kind === "md" ? encodeMd(bare, link.angle) : bare;
    const snippet =
      text.slice(link.constructStart, link.start) + raw + text.slice(link.end, link.constructEnd);
    const end = offset + raw.length;
    const parsed = findLinks(snippet);
    const spanning = parsed.filter(
      (l) => l.kind === link.kind && l.start === offset && l.end === end,
    );
    const only = spanning.length === 1 ? (spanning[0] as FoundLink) : null;
    const intact =
      only !== null && parsed.every((l) => l === only || l.end <= offset || l.start >= end);
    return intact && resolveLink(only, s1, after)?.path === target ? raw : null;
  };
  const relative = isRelativeSyntax(link.linkpath);
  const folder = folderOf(s1);
  let primary: string;
  if (
    (link.kind === "wiki" && !relative && !link.linkpath.includes("/")) ||
    (link.kind === "md" && step0 === 3)
  ) {
    const name = basename(target);
    primary = emit(name) !== null ? name : target;
  } else if (link.kind === "wiki" && !relative) {
    primary = target;
  } else if (relative || step0 === 1) {
    primary = relativeForm(folder, target, link.linkpath.startsWith("./"));
  } else {
    primary = link.linkpath.startsWith("/") ? `/${target}` : target;
  }
  const forms = [primary, relativeForm(folder, target, true)];
  forms.push(link.kind === "md" ? `/${target}` : target);
  for (const form of forms) {
    const raw = emit(form);
    if (raw !== null) return raw;
  }
  return null;
}

export interface RewriteInput {
  readonly moves: ReadonlyMap<string, string>;
  readonly before: FileIndex;
  readonly after: FileIndex;
  readonly onParse?: () => void;
}

interface StaleLink {
  readonly step: 1 | 2 | 3;
  readonly target: string;
}

function staleLink(link: LinkShape, s0: string, s1: string, input: RewriteInput): StaleLink | null {
  const r0 = resolveLink(link, s0, input.before);
  if (r0 === null) return null;
  const moved = input.moves.get(r0.path);
  if (moved === undefined && s0 === s1) return null;
  const expected = moved ?? r0.path;
  const r1 = resolveLink(link, s1, input.after);
  if (r1?.path === expected && !(r0.step === 1 && r1.step !== 1)) return null;
  return { step: r0.step, target: expected };
}

export function planRewrite(
  text: string,
  s0: string,
  s1: string,
  input: RewriteInput,
): { text: string; links: number } | null | "unresolvable" {
  if (s0 === s1 && !linkCandidates(text).some((l) => staleLink(l, s0, s1, input) !== null)) {
    return null;
  }
  input.onParse?.();
  const edits: { start: number; end: number; text: string }[] = [];
  for (const link of findLinks(text)) {
    const stale = staleLink(link, s0, s1, input);
    if (stale === null) continue;
    const replacement = newLinkpath(link, text, stale.step, stale.target, s1, input.after);
    if (replacement === null) return "unresolvable";
    edits.push({ start: link.start, end: link.end, text: replacement });
  }
  if (edits.length === 0) return null;
  let out = text;
  for (const e of edits.reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return { text: out, links: edits.length };
}

export interface LinksReport {
  readonly updated: { path: string; links: number; indexed: boolean }[];
  readonly failed: { path: string; code: string; message: string }[];
}

export interface ReindexOutcome {
  readonly ok: boolean;
  readonly indexed: boolean;
}

const MARKDOWN = /\.(?:md|markdown)$/i;

class UnresolvableLinkError extends OBError {
  override readonly code = "invalid_path" as const;
  constructor(message: string) {
    super(message);
  }
}

export interface RewriteLinksArgs extends RewriteInput {
  readonly deps: VaultServiceDeps;
  readonly slug: string;
  readonly g: GuardContext;
  readonly scope: LinkScope;
  readonly afterFiles: readonly string[];
}

export async function rewriteLinks(
  args: RewriteLinksArgs,
): Promise<{ report: LinksReport; reindexed: Map<string, ReindexOutcome> }> {
  const { scope } = args;
  const inverse = new Map<string, string>();
  for (const [from, to] of args.moves) inverse.set(to, from);
  const updated: LinksReport["updated"] = [];
  const failed: LinksReport["failed"] = [];
  const reindexed = new Map<string, ReindexOutcome>();
  const lead = scope.prefix === "" ? "" : `${scope.prefix}/`;
  for (const s1 of args.afterFiles) {
    if (!MARKDOWN.test(s1) || !s1.startsWith(lead)) continue;
    const local = vaultPath(s1.slice(lead.length));
    try {
      const out = await rewriteNote(args, inverse.get(s1) ?? s1, s1, local);
      if (out === null) continue;
      updated.push({ path: local, links: out.links, indexed: out.reindex.indexed });
      reindexed.set(local, out.reindex);
    } catch (e) {
      if (isClientError(e)) {
        failed.push({ path: local, code: e.code, message: e.message });
        continue;
      }
      reportFailure(e, args.deps.logger, { vault: args.slug, path: local, step: "rewrite" });
      failed.push({ path: local, code: "internal", message: "the note could not be rewritten" });
    }
  }
  const byPath = (a: { path: string }, b: { path: string }): number => comparePaths(a.path, b.path);
  return { report: { updated: updated.sort(byPath), failed: failed.sort(byPath) }, reindexed };
}

async function rewriteNote(
  args: RewriteLinksArgs,
  s0: string,
  s1: string,
  local: VaultPath,
): Promise<{ links: number; reindex: ReindexOutcome } | null> {
  const { g, deps, slug } = args;
  const abs = safeJoin(g.base, local);
  return withPathLock(pathLockKey(g.base, local), async () => {
    await atStep(g, "rewrite.read", [abs]);
    const { bytes } = await guardedRead(g, local);
    const text = decodeUtf8(bytes);
    if (text === null) return null;
    const plan = planRewrite(text, s0, s1, {
      ...args,
      onParse: () => deps.hooks?.onLinkParse?.(local),
    });
    if (plan === null) return null;
    if (plan === "unresolvable") {
      throw new UnresolvableLinkError(
        `a link in "${local}" has no form that resolves to its target`,
      );
    }
    await writeNote(g, abs, local, new TextEncoder().encode(plan.text), deps, slug);
    return { links: plan.links, reindex: await tryReindexResult(deps, slug, local) };
  });
}

async function writeNote(
  g: GuardContext,
  abs: string,
  local: VaultPath,
  bytes: Uint8Array,
  deps: VaultServiceDeps,
  slug: string,
): Promise<void> {
  const uuid = deps.randomUUID ?? crypto.randomUUID.bind(crypto);
  await publishFile({
    g,
    site: "rewrite",
    dstAbs: abs,
    dst: local,
    bytes,
    replace: true,
    uuid,
    onTempLeft: warnTempLeft(deps.logger, slug, local),
  });
}
