import { type State, safeDump, safeLoad } from "js-yaml";

export const MAX_ALIAS_EXPANSION = 10_000;

export interface ParsedNote {
  readonly content: string;
  readonly frontmatter: Record<string, unknown>;
}

interface Block {
  readonly yaml: string;
  readonly content: string;
}

interface Line {
  readonly text: string;
  readonly next: number;
}

class FrontmatterRejected extends Error {}

const FENCE = /^--- *$/;
const BLANK_OR_COMMENT = /^[ \t]*(#.*)?\r?$/;

function readLine(text: string, from: number): Line {
  const end = text.indexOf("\n", from);
  const stop = end === -1 ? text.length : end;
  const raw = text.slice(from, stop);
  return {
    text: raw.endsWith("\r") ? raw.slice(0, -1) : raw,
    next: end === -1 ? text.length : end + 1,
  };
}

function findBlock(text: string): Block | null {
  const start = text.startsWith("\uFEFF") ? 1 : 0;
  const opening = readLine(text, start);
  if (!FENCE.test(opening.text)) return null;
  let at = opening.next;
  while (at < text.length) {
    const line = readLine(text, at);
    if (FENCE.test(line.text)) {
      return { yaml: text.slice(opening.next, at), content: text.slice(line.next) };
    }
    at = line.next;
  }
  return null;
}

function sizeOf(value: unknown, budget: number): number {
  let total = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0 && total <= budget) {
    const item = pending.pop();
    total += 1;
    if (typeof item === "string") {
      total += item.length;
    } else if (Array.isArray(item)) {
      for (const entry of item) pending.push(entry);
    } else if (item !== null && typeof item === "object" && !(item instanceof Date)) {
      for (const [key, entry] of Object.entries(item)) {
        total += key.length;
        pending.push(entry);
      }
    }
  }
  return total;
}

function aliasCounter(): (event: string, state: State) => void {
  const separation = /(?:[ \t\r\n]|#[^\r\n]*)*/y;
  const starts: number[] = [];
  const sizes = new Map<unknown, number>();
  let total = 0;
  return (event, state) => {
    if (event === "open") {
      starts.push(state.position);
      return;
    }
    const start = starts.pop() ?? 0;
    if ((state.kind as string | null) !== null) return;
    separation.lastIndex = start;
    separation.exec(state.input);
    const star = separation.lastIndex;
    if (state.input.charAt(star) !== "*" || star >= state.position) return;
    const size = sizes.get(state.result) ?? sizeOf(state.result, MAX_ALIAS_EXPANSION - total);
    sizes.set(state.result, size);
    total += size;
    if (total > MAX_ALIAS_EXPANSION) throw new FrontmatterRejected("alias expansion limit");
  };
}

function normalize(value: unknown, path: Set<object>): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value === null || typeof value !== "object") return value;
  if (path.has(value)) throw new FrontmatterRejected("recursive alias");
  path.add(value);
  const out = Array.isArray(value)
    ? value.map((entry) => normalize(entry, path))
    : Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, normalize(entry, path)]),
      );
  path.delete(value);
  return out;
}

function loadMapping(yaml: string): Record<string, unknown> | null {
  if (yaml.split("\n").every((line) => BLANK_OR_COMMENT.test(line))) return {};
  try {
    const doc: unknown = safeLoad(yaml, { listener: aliasCounter() });
    if (
      doc === null ||
      typeof doc !== "object" ||
      Object.getPrototypeOf(doc) !== Object.prototype
    ) {
      return null;
    }
    return normalize(doc, new Set()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseNote(text: string): ParsedNote {
  const block = findBlock(text);
  const frontmatter = block === null ? null : loadMapping(block.yaml);
  if (block === null || frontmatter === null) return { content: text, frontmatter: {} };
  return { content: block.content, frontmatter };
}

export function serializeNote(content: string, frontmatter?: Record<string, unknown>): string {
  if (frontmatter === undefined || Object.keys(frontmatter).length === 0) {
    const block = findBlock(content);
    return block !== null && loadMapping(block.yaml) !== null ? `---\n---\n${content}` : content;
  }
  const yaml = safeDump(normalize(frontmatter, new Set()), { lineWidth: -1, noRefs: true });
  return `---\n${yaml}---\n${content}`;
}
