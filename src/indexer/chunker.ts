import matter from "gray-matter";
import { remark } from "remark";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";

export const MAX_CHUNK_CHARS = 1500;

export const FLAT_LIST_THRESHOLD = 0.7;

export interface Chunk {
  readonly index: number;
  readonly headingPath: readonly string[];
  readonly text: string;
  readonly embedText: string;
  readonly frontmatter: Record<string, unknown>;
  readonly links: readonly string[];
  readonly tags: readonly string[];
}

export function composeEmbedText(
  path: string,
  headingPath: readonly string[],
  body: string,
): string {
  const headingLine = headingPath.length === 0 ? "" : headingPath.join(" > ");
  if (headingLine === "") return `${path}\n\n${body}`;
  return `${path}\n${headingLine}\n\n${body}`;
}

function normalizeFrontmatterValue(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(normalizeFrontmatterValue);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = normalizeFrontmatterValue(val);
    }
    return out;
  }
  return v;
}

function normalizeFrontmatter(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    out[k] = normalizeFrontmatterValue(v);
  }
  return out;
}

function normalizeWikilink(raw: string): string | undefined {
  let s = raw;
  const pipe = s.indexOf("|");
  if (pipe !== -1) s = s.slice(0, pipe);
  const hash = s.indexOf("#");
  if (hash !== -1) s = s.slice(0, hash);
  const trimmed = s.trim();
  return trimmed === "" ? undefined : trimmed;
}

const WIKILINK_RE = /\[\[([^\]]+)\]\]/g;

const TAG_RE = /(?:^|\s)#([A-Za-z0-9][A-Za-z0-9_/-]*)/g;

function extractWikilinks(text: string, into: Set<string>): void {
  for (const m of text.matchAll(WIKILINK_RE)) {
    const target = normalizeWikilink(m[1] ?? "");
    if (target !== undefined) into.add(target);
  }
}

function extractTags(text: string, into: Set<string>): void {
  for (const m of text.matchAll(TAG_RE)) {
    const tag = m[1];
    if (tag !== undefined) into.add(tag);
  }
}

function withoutCode(node: { type: string; value?: string; children?: unknown[] }): string {
  if (node.type === "code" || node.type === "inlineCode") return "";
  if (typeof node.value === "string") return node.value;
  if (Array.isArray(node.children)) {
    const parts = (node.children as { type: string; value?: string; children?: unknown[] }[]).map(
      withoutCode,
    );
    const isBlockContainer =
      node.type === "root" ||
      node.type === "blockquote" ||
      node.type === "list" ||
      node.type === "listItem";
    return parts.join(isBlockContainer ? "\n\n" : "");
  }
  return "";
}

type MarkdownRoot = Parameters<ReturnType<typeof remark>["stringify"]>[0];

function stringifyChildren(processor: ReturnType<typeof remark>, children: unknown[]): string {
  const root = { type: "root" as const, children };
  const out = processor.stringify(root as MarkdownRoot);
  return out.toString().trimEnd();
}

interface NodePosition {
  readonly start: { readonly offset?: number };
  readonly end: { readonly offset?: number };
}

function nodeOffsets(node: unknown): { start: number; end: number } | undefined {
  const pos = (node as { position?: NodePosition }).position;
  if (pos === undefined) return undefined;
  const { start, end } = pos;
  if (typeof start.offset !== "number" || typeof end.offset !== "number") return undefined;
  return { start: start.offset, end: end.offset };
}

function collectSections(
  source: string,
  ast: { type: string; children?: unknown[] },
  processor: ReturnType<typeof remark>,
): Section[] {
  const sections: Section[] = [];
  const headingStack: string[] = [];
  let bufChildren: unknown[] = [];
  let bufStart: number | undefined;
  let bufEnd: number | undefined;

  const flush = (): void => {
    if (bufChildren.length === 0 && headingStack.length === 0) return;
    const raw =
      bufStart !== undefined && bufEnd !== undefined
        ? source.slice(bufStart, bufEnd).replace(/^\n+/, "").replace(/\n+$/, "")
        : stringifyChildren(processor, bufChildren);
    if (raw === "" && headingStack.length === 0) return;
    sections.push({
      headingPath: headingStack.slice(),
      text: raw,
      raw,
      children: bufChildren.slice(),
    });
    bufChildren = [];
    bufStart = undefined;
    bufEnd = undefined;
  };

  const children = ast.children ?? [];
  for (const raw of children) {
    const node = raw as { type: string; depth?: number; children?: unknown[] };
    if (node.type === "heading") {
      flush();
      const depth = typeof node.depth === "number" ? node.depth : 1;
      const title = stringifyChildren(processor, node.children ?? []).trim();
      while (headingStack.length >= depth) headingStack.pop();
      headingStack.push(title);
      continue;
    }
    bufChildren.push(node);
    const off = nodeOffsets(node);
    if (off !== undefined) {
      if (bufStart === undefined) bufStart = off.start;
      bufEnd = off.end;
    }
  }
  flush();
  return sections;
}

function splitLongSection(text: string): string[] {
  if (text.length <= MAX_CHUNK_CHARS) return [text];
  const paragraphs = text.split(/\n{2,}/);
  const out: string[] = [];
  let buf = "";
  const push = (s: string): void => {
    if (s.length === 0) return;
    out.push(s);
  };
  for (const p of paragraphs) {
    if (p.length > MAX_CHUNK_CHARS) {
      push(buf);
      buf = "";
      for (let i = 0; i < p.length; i += MAX_CHUNK_CHARS) {
        push(p.slice(i, i + MAX_CHUNK_CHARS));
      }
      continue;
    }
    const candidate = buf === "" ? p : `${buf}\n\n${p}`;
    if (candidate.length > MAX_CHUNK_CHARS) {
      push(buf);
      buf = p;
    } else {
      buf = candidate;
    }
  }
  push(buf);
  return out;
}

interface Section {
  readonly headingPath: readonly string[];
  readonly text: string;
  readonly raw: string;
  readonly children: readonly unknown[];
}

function detectFlatList(
  children: readonly unknown[],
): { type: string; children?: unknown[] } | null {
  let listNode: { type: string; children?: unknown[] } | null = null;
  let listItems = 0;
  let nonBlank = 0;
  for (const raw of children) {
    const node = raw as { type: string; children?: unknown[]; value?: string };
    nonBlank++;
    if (node.type === "list") {
      if (listNode === null) {
        listNode = node;
        listItems = Array.isArray(node.children) ? node.children.length : 0;
      } else {
        return null;
      }
    }
  }
  if (listNode === null || listItems === 0) return null;
  const ratio = listItems / (listItems + nonBlank - 1);
  return ratio >= FLAT_LIST_THRESHOLD ? listNode : null;
}

export function chunkMarkdown(source: string, path = ""): Chunk[] {
  const parsed = matter(source);
  const frontmatter = normalizeFrontmatter(parsed.data);

  const processor = remark().use(remarkGfm).use(remarkFrontmatter, ["yaml"]);
  const ast = processor.parse(parsed.content) as { type: string; children?: unknown[] };

  const sections = collectSections(parsed.content, ast, processor);

  const chunks: Chunk[] = [];
  let idx = 0;
  for (const section of sections) {
    const linksSet = new Set<string>();
    const tagsSet = new Set<string>();
    extractWikilinks(section.raw, linksSet);
    const sectionAst = processor.parse(section.raw) as {
      type: string;
      children?: unknown[];
    };
    const codeStripped = withoutCode(sectionAst);
    extractTags(codeStripped, tagsSet);
    const links = Array.from(linksSet);
    const tags = Array.from(tagsSet);

    const flatList = detectFlatList(section.children);
    const pieces: string[] =
      flatList === null ? splitLongSection(section.text) : flatListPieces(flatList, processor);
    for (const piece of pieces) {
      const headingPath = section.headingPath.slice();
      chunks.push({
        index: idx,
        headingPath,
        text: piece,
        embedText: composeEmbedText(path, headingPath, piece),
        frontmatter,
        links,
        tags,
      });
      idx++;
    }
  }
  return chunks;
}

function flatListPieces(
  list: { type: string; children?: unknown[] },
  processor: ReturnType<typeof remark>,
): string[] {
  const items = Array.isArray(list.children) ? list.children : [];
  const out: string[] = [];
  for (const item of items) {
    const itemRoot = { type: "root" as const, children: [item] };
    const text = processor
      .stringify(itemRoot as MarkdownRoot)
      .toString()
      .trimEnd();
    if (text.length > MAX_CHUNK_CHARS) {
      for (const piece of splitLongSection(text)) out.push(piece);
    } else {
      out.push(text);
    }
  }
  return out;
}

export { visit };
