import { describe, expect, test } from "bun:test";
import { MAX_ALIAS_EXPANSION, parseNote, serializeNote } from "../src/frontmatter.ts";

interface Row {
  readonly name: string;
  readonly text: string;
  readonly frontmatter?: Record<string, unknown>;
  readonly content?: string;
}

function repeat(item: string, times: number, separator = ","): string {
  return Array.from({ length: times }, () => item).join(separator);
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

function nestedAliases(): string {
  const lines = [`a: &a [${repeat('"lol"', 9)}]`];
  let previous = "a";
  for (const name of "bcdefghi") {
    lines.push(`${name}: &${name} [${repeat(`*${previous}`, 9)}]`);
    previous = name;
  }
  return `---\n${lines.join("\n")}\n---\nbody\n`;
}

const longString = "y".repeat(100);
const dateKey = String(new Date(Date.UTC(2024, 0, 1)));

const rows: readonly Row[] = [
  {
    name: "YAML mapping",
    text: "---\ntitle: Hello\ndate: 2026-05-03\ntags: [a, b]\n---\n# Body\n",
    frontmatter: { title: "Hello", date: "2026-05-03T00:00:00.000Z", tags: ["a", "b"] },
    content: "# Body\n",
  },
  { name: "empty", text: "---\n---\nbody\n", frontmatter: {}, content: "body\n" },
  {
    name: "key with no value",
    text: "---\na:\n---\nbody\n",
    frontmatter: { a: null },
    content: "body\n",
  },
  {
    name: "comment only",
    text: "---\n# nothing here\n  \n---\nbody\n",
    frontmatter: {},
    content: "body\n",
  },
  { name: "unclosed", text: "---\nnot closed\n\nreal content\n" },
  { name: "scalar", text: "---\njust words\n---\nbody\n" },
  { name: "explicit null", text: "---\n~\n---\nbody\n" },
  { name: "list", text: "---\n- a\n- b\n---\nbody\n" },
  { name: "invalid YAML", text: "---\na: [1, 2\n---\nbody\n" },
  { name: "duplicate key", text: "---\na: 1\na: 2\n---\nbody\n" },
  { name: "---js", text: '---js\n(globalThis.__obFrontmatterProbe = "js", {})\n---\nbody\n' },
  {
    name: "---javascript",
    text: '---javascript\n(globalThis.__obFrontmatterProbe = "javascript", {})\n---\nbody\n',
  },
  { name: "---JS", text: '---JS\n(globalThis.__obFrontmatterProbe = "JS", {})\n---\nbody\n' },
  { name: "---json", text: '---json\n{"a": 1}\n---\nbody\n' },
  { name: "---toml", text: "---toml\na = 1\n---\nbody\n" },
  { name: "JavaScript type tag", text: '---\nf: !!js/function "function () {}"\n---\nbody\n' },
  { name: "timestamp root", text: "---\n2024-01-01\n---\nbody\n" },
  { name: "tagged timestamp root", text: "---\n!!timestamp 2024-01-01\n---\nbody\n" },
  { name: "binary root", text: "---\n!!binary aGk=\n---\nbody\n" },
  { name: "ordered map root", text: "---\n!!omap [a: 1, b: 2]\n---\nbody\n" },
  { name: "pairs root", text: "---\n!!pairs [a: 1, a: 2]\n---\nbody\n" },
  { name: "string root", text: "---\n!!str 2024-01-01\n---\nbody\n" },
  {
    name: "tagged map root",
    text: "---\n!!map\na: 1\n---\nbody\n",
    frontmatter: { a: 1 },
    content: "body\n",
  },
  {
    name: "set root, a mapping of keys to null",
    text: "---\n!!set\n? a\n? b\n---\nbody\n",
    frontmatter: { a: null, b: null },
    content: "body\n",
  },
  {
    name: "CRLF line ends",
    text: "---\r\na: 1\r\n---\r\nbody\r\n",
    frontmatter: { a: 1 },
    content: "body\r\n",
  },
  {
    name: "byte-order mark",
    text: "\uFEFF---\na: 1\n---\nbody\n",
    frontmatter: { a: 1 },
    content: "body\n",
  },
  {
    name: "trailing spaces on the fences",
    text: "---  \na: 1\n---   \nbody\n",
    frontmatter: { a: 1 },
    content: "body\n",
  },
  {
    name: "closing fence on the last line",
    text: "---\na: 1\n---",
    frontmatter: { a: 1 },
    content: "",
  },
  { name: "opening fence alone", text: "---" },
  { name: "--- later in the body", text: "# Title\n\n---\na: 1\n---\nmore\n" },
  { name: "nested aliases past the limit", text: nestedAliases() },
  {
    name: "long string anchored once, referenced 10,001 times",
    text: `---\ns: &s ${longString}\nl: [${repeat("*s", 10_001)}]\n---\nbody\n`,
  },
  {
    name: "merge of 101 empty mappings",
    text: `---\ne: &e {}\nm:\n  <<: [${repeat("*e", 101)}]\n---\nbody\n`,
  },
  {
    name: "list of 20,000 values, no alias",
    text: `---\nl: [${range(20_000).join(",")}]\n---\nbody\n`,
    frontmatter: { l: range(20_000) },
    content: "body\n",
  },
  {
    name: "3,000 mappings each keyed by an empty mapping",
    text: `---\nl:\n${repeat("  - ? {}\n    : 1", 3_000, "\n")}\n---\nbody\n`,
    frontmatter: { l: range(3_000).map(() => ({ "[object Object]": 1 })) },
    content: "body\n",
  },
  {
    name: "1,000 mappings each keyed by a date",
    text: `---\nl:\n${range(1_000)
      .map((i) => `  - 2024-01-01: ${i}`)
      .join("\n")}\n---\nbody\n`,
    frontmatter: { l: range(1_000).map((i) => ({ [dateKey]: i })) },
    content: "body\n",
  },
  {
    name: "list key holding an alias to a long string, used 10,001 times",
    text: `---\ns: &s ${longString}\n${range(10_001)
      .map((i) => `? [*s, ${i}]\n: 1`)
      .join("\n")}\n---\nbody\n`,
  },
  {
    name: "mapping key built from a very long array",
    text: `---\n? [${range(200_000).join(",")}]\n: v\n---\nbody\n`,
    frontmatter: { [`${range(20).join(",")}...`]: "v" },
    content: "body\n",
  },
  {
    name: "empty block followed by a second YAML block",
    text: "---\n---\n---\na: 1\n---\nbody\n",
    frontmatter: {},
    content: "---\na: 1\n---\nbody\n",
  },
];

describe("parseNote", () => {
  for (const row of rows) {
    test(`${row.name}, read twice`, () => {
      for (const read of [parseNote(row.text), parseNote(row.text)]) {
        if (row.frontmatter === undefined) {
          expect(read.frontmatter).toEqual({});
          expect(read.content).toBe(row.text);
        } else {
          expect(read.frontmatter).toEqual(row.frontmatter);
          expect(read.content).toBe(row.content ?? "");
          expect(row.text.endsWith(read.content)).toBe(true);
        }
      }
      expect(Object.hasOwn(globalThis, "__obFrontmatterProbe")).toBe(false);
    });
  }

  test("aliases standing for exactly the limit are read, one more value is not", () => {
    const value = "x".repeat(MAX_ALIAS_EXPANSION / 2 - 1);
    const within = `---\ns: &s ${value}\nl: [*s, *s]\n---\n`;
    const past = `---\ns: &s ${value}\nl: [*s, *s, *s]\n---\n`;
    expect(parseNote(within).frontmatter).toEqual({ s: value, l: [value, value] });
    expect(parseNote(past)).toEqual({ content: past, frontmatter: {} });
  });

  test("an alias counts the keys and values of the mapping it names", () => {
    const key = "k".repeat(MAX_ALIAS_EXPANSION / 4);
    const text = `---\nm: &m {${key}: v}\nl: [*m, *m, *m, *m]\n---\n`;
    expect(parseNote(text)).toEqual({ content: text, frontmatter: {} });
  });

  test("only alias nodes count: a star in a string, a date key and a mapping key are free", () => {
    const stars = `'${"*a ".repeat(MAX_ALIAS_EXPANSION)}'`;
    const text = `---\na: &a x\ns: ${stars}\n2024-01-01: d\n? {k: v}\n: m\n---\n`;
    expect(parseNote(text).frontmatter).toEqual({
      a: "x",
      s: "*a ".repeat(MAX_ALIAS_EXPANSION),
      [dateKey]: "d",
      "[object Object]": "m",
    });
  });

  test("an alias used as a key or after a comment is read", () => {
    const text = "---\na: &k key\n*k : 1\nb: # note\n  *k\n---\nbody";
    expect(parseNote(text)).toEqual({
      content: "body",
      frontmatter: { a: "key", key: 1, b: "key" },
    });
  });

  test("a recursive alias is not frontmatter", () => {
    for (const text of ["---\na: &a [*a]\n---\n", "---\na: &a {b: *a}\n---\n"]) {
      expect(parseNote(text)).toEqual({ content: text, frontmatter: {} });
    }
  });

  test("a __proto__ key stays an own key and touches no prototype", () => {
    const read = parseNote("---\n__proto__: {polluted: true}\n---\n");
    expect(Object.keys(read.frontmatter)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(read.frontmatter)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("values are plain data with dates as ISO 8601 strings", () => {
    const read = parseNote("---\nm:\n  d: [2026-01-01, 2026-02-02]\nb: !!binary aGk=\n---\n");
    expect(read.frontmatter).toEqual({
      m: { d: ["2026-01-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z"] },
      b: { 0: 104, 1: 105 },
    });
  });
});

describe("serializeNote", () => {
  const cases: readonly { name: string; frontmatter: Record<string, unknown>; content: string }[] =
    [
      {
        name: "keys needing quotes",
        frontmatter: JSON.parse(
          '{"see: also":"x","see":"also","yes":"yes","null":null,"1":2,"-2.5":"n","2024-01-01":"d","a\\nb":"x","":"empty","<<":1,"__proto__":3}',
        ) as Record<string, unknown>,
        content: "body\n",
      },
      {
        name: "nested values",
        frontmatter: {
          tags: ["a", "b: c"],
          meta: { when: "2026-05-03", count: 3, ok: true, none: null, deep: [{ x: [1, "2"] }] },
          text: "line one\nline two\n",
        },
        content: "# Title\n\ntext\n",
      },
      {
        name: "empty frontmatter, content beginning with a YAML block",
        frontmatter: {},
        content: "---\na: 1\n---\nbody\n",
      },
      {
        name: "empty frontmatter, content beginning with an empty block",
        frontmatter: {},
        content: "---\n---\nbody\n",
      },
    ];

  for (const c of cases) {
    test(`${c.name} reads back equal, and three cycles keep the bytes`, () => {
      const first = serializeNote(c.content, c.frontmatter);
      const read = parseNote(first);
      expect(read.content).toBe(c.content);
      expect(read.frontmatter).toEqual(c.frontmatter);
      expect(Object.keys(read.frontmatter)).toEqual(Object.keys(c.frontmatter));
      const second = serializeNote(read.content, read.frontmatter);
      const again = parseNote(second);
      const third = serializeNote(again.content, again.frontmatter);
      expect(third).toBe(first);
    });
  }

  test("content is written as it is without frontmatter", () => {
    expect(serializeNote("---\nnot closed\n\nreal content\n")).toBe(
      "---\nnot closed\n\nreal content\n",
    );
    expect(serializeNote("---\n- a\n---\nbody", {})).toBe("---\n- a\n---\nbody");
  });

  test("frontmatter goes in front of the content with no blank line", () => {
    expect(serializeNote("body", { see: "also" })).toBe("---\nsee: also\n---\nbody");
  });

  test("a Date is written as its ISO 8601 string", () => {
    const written = serializeNote("", { when: new Date("2026-05-03T00:00:00.000Z") });
    expect(parseNote(written).frontmatter).toEqual({ when: "2026-05-03T00:00:00.000Z" });
  });
});

describe("memory", () => {
  test("parsing many versions of a note keeps no reference to them", async () => {
    const refs: WeakRef<object>[] = [];
    const parseVersions = (): void => {
      for (let i = 0; i < 200; i += 1) {
        refs.push(new WeakRef(parseNote(`---\nversion: ${i}\n---\nbody ${i}\n`).frontmatter));
      }
    };
    parseVersions();
    await new Promise((resolve) => setTimeout(resolve, 0));
    Bun.gc(true);
    const alive = refs.filter((ref) => ref.deref() !== undefined).length;
    expect(alive).toBeLessThan(20);
  });
});
