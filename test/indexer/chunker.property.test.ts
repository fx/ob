import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { MAX_CHUNK_CHARS, chunkMarkdown } from "../../src/indexer/chunker.ts";

type Block =
  | { readonly kind: "heading"; readonly level: number }
  | { readonly kind: "paragraph"; readonly lines: readonly (readonly number[])[] }
  | { readonly kind: "list"; readonly items: readonly ListItem[] };

interface ListItem {
  readonly words: readonly number[];
  readonly children: readonly (readonly number[])[];
}

interface NoteShape {
  readonly blocks: readonly Block[];
  readonly eols: readonly string[];
  readonly blank: string;
}

interface Note {
  readonly source: string;
  readonly words: ReadonlyMap<string, readonly string[]>;
  readonly headingPaths: readonly (readonly string[])[];
  readonly paragraphs: readonly string[];
}

const wordLengths = fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 1, maxLength: 12 });

const listItem: fc.Arbitrary<ListItem> = fc.record({
  words: wordLengths,
  children: fc.array(wordLengths, { maxLength: 3 }),
});

const block: fc.Arbitrary<Block> = fc.oneof(
  fc.record({ kind: fc.constant("heading" as const), level: fc.integer({ min: 1, max: 6 }) }),
  fc.record({
    kind: fc.constant("paragraph" as const),
    lines: fc.array(wordLengths, { minLength: 1, maxLength: 4 }),
  }),
  fc.record({
    kind: fc.constant("paragraph" as const),
    lines: fc.array(fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 150, maxLength: 400 }), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  fc.record({
    kind: fc.constant("list" as const),
    items: fc.array(listItem, { minLength: 1, maxLength: 8 }),
  }),
);

const noteShape: fc.Arbitrary<NoteShape> = fc.record({
  blocks: fc.array(block, { minLength: 1, maxLength: 25 }),
  eols: fc.array(fc.constantFrom("\n", "\r\n", "\r"), { minLength: 1, maxLength: 6 }),
  blank: fc.constantFrom("", " ", "\t"),
});

function buildNote(shape: NoteShape): Note {
  let next = 0;
  let ends = 0;
  const eol = (): string => shape.eols[ends++ % shape.eols.length] ?? "\n";
  const words = new Map<string, readonly string[]>();
  const headingPaths: (readonly string[])[] = [];
  const paragraphs: string[] = [];
  const stack: { level: number; title: string }[] = [];
  const word = (extra: number): string => {
    const w = `w${next++}${"q".repeat(extra)}`;
    words.set(
      w,
      stack.map((h) => h.title),
    );
    return w;
  };
  const line = (lengths: readonly number[]): string => lengths.map(word).join(" ");
  const parts: string[] = [];
  for (const b of shape.blocks) {
    if (b.kind === "heading") {
      const title = `h${next++}`;
      while ((stack[stack.length - 1]?.level ?? 0) >= b.level) stack.pop();
      stack.push({ level: b.level, title });
      headingPaths.push(stack.map((h) => h.title));
      parts.push(`${"#".repeat(b.level)} ${title}`);
    } else if (b.kind === "paragraph") {
      const paragraph = b.lines.map(line).reduce((text, l) => `${text}${eol()}${l}`);
      paragraphs.push(paragraph);
      parts.push(paragraph);
    } else {
      const lines: string[] = [];
      for (const item of b.items) {
        lines.push(`- ${line(item.words)}`);
        for (const child of item.children) lines.push(`  - ${line(child)}`);
      }
      parts.push(lines.reduce((text, l) => `${text}${eol()}${l}`));
    }
  }
  return {
    source: parts.reduce((text, part) => {
      const end = eol();
      return `${text}${end}${shape.blank}${end}${part}`;
    }),
    words,
    headingPaths,
    paragraphs,
  };
}

const WORD_RE = /w\d+q*/g;

const astral = fc.constantFrom("a", "é", "中", "😀", "𝄞", "👍🏽");

describe("chunker properties", () => {
  test("every word of a random note is in the text of some chunk", () => {
    fc.assert(
      fc.property(noteShape, (shape) => {
        const note = buildNote(shape);
        const found = new Set<string>();
        for (const c of chunkMarkdown(note.source, "p.md")) {
          expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
          for (const m of c.text.matchAll(WORD_RE)) found.add(m[0]);
        }
        for (const w of note.words.keys()) expect(found.has(w)).toBe(true);
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  test("a chunk's heading path equals the headings that enclose its text", () => {
    fc.assert(
      fc.property(noteShape, (shape) => {
        const note = buildNote(shape);
        const chunks = chunkMarkdown(note.source, "p.md");
        for (const c of chunks) {
          for (const m of c.text.matchAll(WORD_RE)) {
            expect(c.headingPath).toEqual(note.words.get(m[0]) ?? ["unknown word"]);
          }
        }
        const paths = new Set(chunks.map((c) => JSON.stringify(c.headingPath)));
        for (const p of note.headingPaths) expect(paths.has(JSON.stringify(p))).toBe(true);
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  test("a paragraph within the limit is whole in some chunk, whatever its line ends", () => {
    fc.assert(
      fc.property(noteShape, (shape) => {
        const note = buildNote(shape);
        const texts = chunkMarkdown(note.source, "p.md").map((c) => c.text);
        for (const p of note.paragraphs) {
          if (p.length > MAX_CHUNK_CHARS) continue;
          expect(texts.some((t) => t.includes(p))).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  test("a note splits the same with CR line ends as with LF", () => {
    fc.assert(
      fc.property(noteShape, (shape) => {
        const lf = buildNote({ ...shape, eols: ["\n"] }).source;
        const cr = buildNote({ ...shape, eols: ["\r"] }).source;
        const view = (md: string) =>
          chunkMarkdown(md, "p.md").map((c) => [c.headingPath, c.text.replace(/\r/g, "\n")]);
        expect(view(cr)).toEqual(view(lf));
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  test("no chunk contains half a character", () => {
    fc.assert(
      fc.property(
        fc.array(astral, { minLength: 1000, maxLength: 4000, size: "max" }),
        fc.boolean(),
        (chars, spaced) => {
          const body = chars.join(spaced ? " " : "");
          for (const c of chunkMarkdown(`# H\n\n${body}`, "p.md")) {
            expect(c.text.isWellFormed()).toBe(true);
            expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
          }
        },
      ),
      { numRuns: 100 },
    );
  }, 30_000);
});
