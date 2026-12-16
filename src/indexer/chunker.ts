import { remark } from "remark";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";
import { parseNote } from "../frontmatter.ts";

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

function nodeSpan(node: unknown): { start: number; end: number } {
  const pos = (node as { position?: NodePosition }).position;
  return { start: pos?.start.offset ?? 0, end: pos?.end.offset ?? 0 };
}

function sourceOf(source: string, nodes: readonly unknown[]): string {
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (first === undefined || last === undefined) return "";
  return source.slice(nodeSpan(first).start, nodeSpan(last).end);
}

interface OpenHeading {
  readonly level: number;
  readonly title: string;
}

function collectSections(
  source: string,
  ast: { type: string; children?: unknown[] },
  processor: ReturnType<typeof remark>,
): Section[] {
  const sections: Section[] = [];
  const headingStack: OpenHeading[] = [];
  let bufChildren: unknown[] = [];

  const flush = (): void => {
    if (bufChildren.length === 0 && headingStack.length === 0) return;
    sections.push({
      headingPath: headingStack.map((h) => h.title),
      raw: sourceOf(source, bufChildren),
      children: bufChildren,
    });
    bufChildren = [];
  };

  for (const raw of ast.children ?? []) {
    const node = raw as { type: string; depth?: number; children?: unknown[] };
    if (node.type !== "heading") {
      bufChildren.push(node);
      continue;
    }
    flush();
    const level = typeof node.depth === "number" ? node.depth : 1;
    const title = stringifyChildren(processor, node.children ?? []).trim();
    while ((headingStack[headingStack.length - 1]?.level ?? 0) >= level) headingStack.pop();
    headingStack.push({ level, title });
  }
  flush();
  return sections;
}

const BLANK_LINE_RE = /(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n))+/;

const LAST_SPACE_RE = /\s\S*$/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function cutPoint(text: string): number {
  const space = text.slice(0, MAX_CHUNK_CHARS + 1).search(LAST_SPACE_RE);
  if (space > 0) return space;
  return isHighSurrogate(text.charCodeAt(MAX_CHUNK_CHARS - 1))
    ? MAX_CHUNK_CHARS - 1
    : MAX_CHUNK_CHARS;
}

function cutParagraph(paragraph: string): string[] {
  const out: string[] = [];
  let rest = paragraph;
  while (rest.length > MAX_CHUNK_CHARS) {
    const at = cutPoint(rest);
    const head = rest.slice(0, at).trimEnd();
    if (head !== "") out.push(head);
    rest = rest.slice(at).trimStart();
  }
  if (rest !== "") out.push(rest);
  return out;
}

function splitLongSection(text: string): string[] {
  if (text.length <= MAX_CHUNK_CHARS) return [text];
  const out: string[] = [];
  let buf = "";
  const push = (s: string): void => {
    if (s.length === 0) return;
    out.push(s);
  };
  for (const p of text.split(BLANK_LINE_RE)) {
    if (p.length > MAX_CHUNK_CHARS) {
      push(buf);
      buf = "";
      for (const piece of cutParagraph(p)) out.push(piece);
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
  const parsed = parseNote(source);
  const frontmatter = parsed.frontmatter;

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
      flatList === null
        ? splitLongSection(section.raw)
        : flatSectionPieces(parsed.content, section.children, flatList, processor);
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

function flatSectionPieces(
  source: string,
  children: readonly unknown[],
  list: { type: string; children?: unknown[] },
  processor: ReturnType<typeof remark>,
): string[] {
  const out: string[] = [];
  let run: unknown[] = [];
  const flushRun = (): void => {
    const text = sourceOf(source, run);
    if (text !== "") for (const piece of splitLongSection(text)) out.push(piece);
    run = [];
  };
  for (const child of children) {
    if (child !== list) {
      run.push(child);
      continue;
    }
    flushRun();
    for (const piece of flatListPieces(list, processor)) out.push(piece);
  }
  flushRun();
  return out;
}

export { visit };
