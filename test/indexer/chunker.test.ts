import { describe, expect, test } from "bun:test";
import {
  FLAT_LIST_THRESHOLD,
  MAX_CHUNK_CHARS,
  chunkMarkdown,
  composeEmbedText,
  visit,
} from "../../src/indexer/chunker.ts";

describe("chunkMarkdown", () => {
  test("splits at heading boundaries", () => {
    const md = "# H1\n\nbody1\n\n## H2\n\nbody2\n\n## H2b\n\nbody3";
    const chunks = chunkMarkdown(md);
    expect(chunks.length).toBe(3);
    expect(chunks[0]?.headingPath).toEqual(["H1"]);
    expect(chunks[1]?.headingPath).toEqual(["H1", "H2"]);
    expect(chunks[2]?.headingPath).toEqual(["H1", "H2b"]);
    expect(chunks[0]?.index).toBe(0);
    expect(chunks[2]?.index).toBe(2);
  });

  test("long section splits at paragraph boundaries — ≥ 3 chunks, all under limit, identical headingPath", () => {
    const para = `${"x".repeat(1300)}.`;
    const md = `# H1\n\n${para}\n\n${para}\n\n${para}`;
    const chunks = chunkMarkdown(md);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(c.headingPath).toEqual(["H1"]);
    }
  });

  test("paragraph longer than the limit is hard-sliced", () => {
    const para = "y".repeat(4000);
    const chunks = chunkMarkdown(`# H1\n\n${para}`);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
  });

  test("frontmatter is parsed and attached to every chunk; YAML date → ISO string", () => {
    const md = ["---", "title: Hello", "date: 2026-05-03", "---", "", "# H1", "", "body"].join(
      "\n",
    );
    const chunks = chunkMarkdown(md);
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.frontmatter).toEqual({
      title: "Hello",
      date: "2026-05-03T00:00:00.000Z",
    });
  });

  test("frontmatter with nested objects is normalised recursively", () => {
    const md = ["---", "meta:", "  created: 2026-05-03", "---", "", "# H", "", "x"].join("\n");
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.frontmatter).toEqual({
      meta: { created: "2026-05-03T00:00:00.000Z" },
    });
  });

  test("frontmatter with arrays of dates", () => {
    const md = [
      "---",
      "dates:",
      "  - 2026-01-01",
      "  - 2026-02-02",
      "---",
      "",
      "# H",
      "",
      "x",
    ].join("\n");
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.frontmatter).toEqual({
      dates: ["2026-01-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z"],
    });
  });

  test("frontmatter that is not a YAML object stays empty", () => {
    const md = "---\n---\n\n# H\n\nx";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.frontmatter).toEqual({});
  });

  test("wikilink + tag extraction", () => {
    const md = "# H1\n\nSee [[Foo|the foo]] about #brewing/pour-over.";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.links).toEqual(["Foo"]);
    expect(chunks[0]?.tags).toEqual(["brewing/pour-over"]);
  });

  test("wikilink with section anchor strips the anchor", () => {
    const md = "# H1\n\n[[Note#Section]]";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.links).toEqual(["Note"]);
  });

  test("empty wikilink is ignored", () => {
    const md = "# H1\n\n[[ ]] real text";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.links).toEqual([]);
  });

  test("tags inside fenced code block are not extracted", () => {
    const md = "# H1\n\n```\n# not a tag\n#also-not\n```\n\nsome trailing text";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toEqual([]);
  });

  test("tag at the start of a later paragraph is still extracted (LDnu)", () => {
    const md = "# H1\n\nfirst paragraph\n\n#brewing rest of second paragraph";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toContain("brewing");
  });

  test("tag at the start of a list item is still extracted", () => {
    const md = "# H1\n\n- first item\n- #brewing second item";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toContain("brewing");
  });

  test("tag at the start of a blockquote is still extracted", () => {
    const md = "# H1\n\nintro\n\n> #brewing quoted";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toContain("brewing");
  });

  test("tag inside inline code is not extracted", () => {
    const md = "# H1\n\nUse `#brewing` is just code, not a tag.";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toEqual([]);
  });

  test("URL fragment-like # is not picked up when it has no leading whitespace context", () => {
    const md = "# H1\n\nVisit https://example.com/foo#bar for context.";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toEqual([]);
  });

  test("multiple chunks within the same section share links/tags", () => {
    const para = "[[Foo]] x".padEnd(1500 - 8, "x");
    const md = `# H1\n\n${para}\n\n${"y".repeat(1500)}`;
    const chunks = chunkMarkdown(md);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]?.links).toEqual(["Foo"]);
    expect(chunks[1]?.links).toEqual(["Foo"]);
  });

  test("setext heading is supported", () => {
    const md = "Title\n=====\n\nbody";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.headingPath).toEqual(["Title"]);
  });

  test("empty markdown returns no chunks", () => {
    expect(chunkMarkdown("")).toEqual([]);
  });

  test("markdown with only a heading still produces a chunk", () => {
    const chunks = chunkMarkdown("# Just A Heading");
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.headingPath).toEqual(["Just A Heading"]);
    expect(chunks[0]?.text).toBe("");
  });

  test("markdown with no headings produces a single chunk with empty headingPath", () => {
    const chunks = chunkMarkdown("just a paragraph\n\nand another");
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.headingPath).toEqual([]);
    expect(chunks[0]?.text).toContain("just a paragraph");
  });

  test("re-export of `visit` is stable", () => {
    expect(typeof visit).toBe("function");
  });

  test("nodes with no value and no children are tolerated (e.g. hard-break)", () => {
    const md = "# H\n\nleft  \nright #brewing";
    const chunks = chunkMarkdown(md);
    expect(chunks[0]?.tags).toEqual(["brewing"]);
  });

  test("thematic break (---) inside a section produces a chunk with no tags or links", () => {
    const md = "# H\n\nbody text\n\n---\n\nmore";
    const chunks = chunkMarkdown(md);
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.tags).toEqual([]);
  });
});

describe("composeEmbedText", () => {
  test("path + heading path + body, two newlines before body", () => {
    const out = composeEmbedText("entities/Alice Example.md", ["Reviews", "2026"], "body text");
    expect(out).toBe("entities/Alice Example.md\nReviews > 2026\n\nbody text");
  });

  test("empty heading path omits the heading line", () => {
    const out = composeEmbedText("notes/x.md", [], "body");
    expect(out).toBe("notes/x.md\n\nbody");
  });
});

describe("flat-list classifier", () => {
  test("FLAT_LIST_THRESHOLD is the documented value", () => {
    expect(FLAT_LIST_THRESHOLD).toBeCloseTo(0.7, 5);
  });

  test("scenario: pure flat-list section emits one chunk per top-level bullet", () => {
    const bullets = Array.from({ length: 10 }, (_, i) => `- bullet ${i}`).join("\n");
    const md = `## Work\n\n${bullets}`;
    const chunks = chunkMarkdown(md, "self/tasks.md");
    expect(chunks.length).toBe(10);
    for (const c of chunks) {
      expect(c.headingPath).toEqual(["Work"]);
    }
    expect(chunks[0]?.text).toBe("* bullet 0");
    expect(chunks[9]?.text).toBe("* bullet 9");
    expect(chunks[0]?.embedText).toBe("self/tasks.md\nWork\n\n* bullet 0");
  });

  test("scenario: prose section unchanged (single chunk)", () => {
    const para1 = "x".repeat(200);
    const para2 = "y".repeat(200);
    const para3 = "z".repeat(200);
    const md = `# Doc\n\n## Background\n\n${para1}\n\n${para2}\n\n${para3}`;
    const chunks = chunkMarkdown(md, "x.md");
    const bg = chunks.find((c) => c.headingPath.includes("Background"));
    expect(bg).toBeDefined();
    expect(bg?.text.includes(para1)).toBe(true);
    expect(bg?.text.includes(para2)).toBe(true);
    expect(bg?.text.includes(para3)).toBe(true);
  });

  test("just-under-threshold mixed section stays prose (paragraph + 1 small list)", () => {
    const md = "# H\n\nintro paragraph\n\n- one\n- two";
    const chunks = chunkMarkdown(md, "x.md");
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.text).toContain("intro paragraph");
    expect(chunks[0]?.text).toContain("- one");
  });

  test("oversized bullet falls back to paragraph splitter for THAT item only", () => {
    const bigBody = "p".repeat(2200);
    const big = `- big item\n\n  ${"a".repeat(1300)}\n\n  ${"b".repeat(1300)}`;
    const md = `# H\n\n## Work\n\n${big}\n- small one\n- small two`;
    const chunks = chunkMarkdown(md, "x.md");
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(chunks[chunks.length - 1]?.text).toBe("* small two");
    expect(chunks[chunks.length - 2]?.text).toBe("* small one");
    void bigBody;
  });

  test("empty section (heading only) still produces a single empty chunk", () => {
    const chunks = chunkMarkdown("# H1", "p.md");
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.text).toBe("");
    expect(chunks[0]?.embedText).toBe("p.md\nH1\n\n");
  });

  test("heading inside a list-heavy section disqualifies flat-list (default)", () => {
    const md = "# H\n\n- a\n- b\n- c\n\n### Sub\n\n- d";
    const chunks = chunkMarkdown(md, "p.md");
    expect(chunks.length).toBe(4);
  });

  test("multiple top-level lists in one section disqualify flat-list", () => {
    const md = "# H\n\n- a\n- b\n\nintro\n\n- c\n- d";
    const chunks = chunkMarkdown(md, "p.md");
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.text).toContain("- a");
    expect(chunks[0]?.text).toContain("- d");
  });

  test("flat-list with nested children includes the nested children in the chunk", () => {
    const md = "# H\n\n- parent\n  - child1\n  - child2\n- sibling";
    const chunks = chunkMarkdown(md, "p.md");
    expect(chunks.length).toBe(2);
    expect(chunks[0]?.text).toContain("parent");
    expect(chunks[0]?.text).toContain("child1");
    expect(chunks[0]?.text).toContain("child2");
    expect(chunks[1]?.text).toContain("sibling");
  });
});

describe("chunker completeness", () => {
  const texts = (md: string): string[] => chunkMarkdown(md, "p.md").map((c) => c.text);

  test("scenario: a line before a flat list is its own chunk", () => {
    const md = "## Groceries\n\nIMPORTANT call first.\n\n- milk\n- eggs\n- bread";
    expect(texts(md)).toEqual(["IMPORTANT call first.", "* milk", "* eggs", "* bread"]);
  });

  test("text before and after a flat list keeps document order", () => {
    const items = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const list = items.map((i) => `- ${i}`).join("\n");
    const md = `# H\n\nbefore\n\n${list}\n\nafter one\n\nafter two`;
    expect(texts(md)).toEqual(["before", ...items.map((i) => `* ${i}`), "after one\n\nafter two"]);
  });

  test("text before, between and after two lists is kept", () => {
    const md = "# H\n\nbefore\n\n- a\n- b\n\nbetween\n\n* c\n* d\n\nafter";
    const out = texts(md).join("\n");
    for (const word of ["before", "between", "after", "a", "b", "c", "d"]) {
      expect(out).toContain(word);
    }
  });

  test("nested lists stay with their bullet and text around them is kept", () => {
    const md =
      "# H\n\nintro\n\n- parent\n  - child\n    - grandchild\n- sibling\n- third\n- fourth";
    const out = texts(md);
    expect(out[0]).toBe("intro");
    expect(out[1]).toContain("grandchild");
    expect(out.slice(2)).toEqual(["* sibling", "* third", "* fourth"]);
  });

  test("a flat-list section with a long paragraph beside it splits that paragraph", () => {
    const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const md = `# H\n\n${long}\n\n- a\n- b\n- c\n- d\n- e\n- f\n- g\n- h\n- i\n- j`;
    const out = texts(md);
    expect(out.length).toBeGreaterThan(11);
    for (const t of out) expect(t.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(out.join(" ")).toContain("word399");
  });

  test("scenario: sibling headings without a title are not nested", () => {
    const paths = chunkMarkdown("## One\n\nx\n\n## Two\n\ny").map((c) => c.headingPath);
    expect(paths).toEqual([["One"], ["Two"]]);
  });

  test("skipped levels close every heading of the same or a deeper level", () => {
    const md = "# T\n\n### a\n\nx\n\n## b\n\ny\n\n#### c\n\nz\n\n## d\n\nw\n\n# U\n\nv";
    const paths = chunkMarkdown(md).map((c) => c.headingPath);
    expect(paths).toEqual([["T"], ["T", "a"], ["T", "b"], ["T", "b", "c"], ["T", "d"], ["U"]]);
  });

  test("a shallower heading after a deeper one starts a new branch", () => {
    const paths = chunkMarkdown("## A\n\nx\n\n# B\n\ny\n\n## C\n\nz").map((c) => c.headingPath);
    expect(paths).toEqual([["A"], ["B"], ["B", "C"]]);
  });

  test("CRLF paragraphs split at blank lines", () => {
    const para = Array.from({ length: 200 }, (_, i) => `p${i}`).join(" ");
    const md = `# H\r\n\r\n${para}\r\n\r\n${para}\r\n \r\n${para}`;
    const out = texts(md);
    expect(out.length).toBe(3);
    for (const t of out) expect(t).toBe(para);
  });

  test("a single CRLF inside a long paragraph is one line end, not a paragraph break", () => {
    const crlf = texts(`# H\r\n\r\n${"x".repeat(1600)}\r\ntail`);
    expect(crlf).toEqual(["x".repeat(1500), `${"x".repeat(100)}\r\ntail`]);
    const lf = texts(`# H\n\n${"x".repeat(1600)}\ntail`);
    expect(crlf.map((t) => t.replace(/\r\n/g, "\n"))).toEqual(lf);
  });

  test("CRLF and CR line ends inside long paragraphs are never paragraph breaks", () => {
    const lines = Array.from({ length: 60 }, (_, i) =>
      Array.from({ length: 8 }, (_, j) => `l${i}w${j}`).join(" "),
    );
    const words = lines.join(" ").split(" ");
    const lf = texts(`# H\n\n${lines.join("\n")}`);
    const cr = texts(`# H\r\r${lines.join("\r")}`);
    expect(cr.map((t) => t.replace(/\r/g, "\n"))).toEqual(lf);
    const crlf = texts(`# H\r\n\r\n${lines.join("\r\n")}`);
    expect(crlf.length).toBe(2);
    for (const t of crlf) {
      expect(t.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(t).toMatch(/^l\d+w\d+(?:(?: |\r\n)l\d+w\d+)*$/);
    }
    expect(crlf.join(" ").split(/ |\r\n/)).toEqual(words);
  });

  test("a long paragraph is cut at the last space before the limit", () => {
    const words = Array.from({ length: 600 }, (_, i) => `w${i}`);
    const out = texts(`# H\n\n${words.join(" ")}`);
    expect(out.length).toBeGreaterThan(1);
    for (const t of out) {
      expect(t.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(t).toMatch(/^w\d+( w\d+)*$/);
    }
    expect(out.join(" ")).toBe(words.join(" "));
  });

  test("a word ending exactly at the limit stays whole", () => {
    const first = "a".repeat(MAX_CHUNK_CHARS);
    const out = texts(`# H\n\n${first} tail`);
    expect(out).toEqual([first, "tail"]);
  });

  test("a paragraph of 5000 characters without a space is cut between characters", () => {
    const out = texts(`# H\n\n${"z".repeat(5000)}`);
    expect(out.map((t) => t.length)).toEqual([1500, 1500, 1500, 500]);
  });

  test("a cut between characters never splits a surrogate pair", () => {
    const body = `${"x".repeat(MAX_CHUNK_CHARS - 1)}😀${"y".repeat(100)}`;
    const out = texts(`# H\n\n${body}`);
    expect(out).toEqual(["x".repeat(MAX_CHUNK_CHARS - 1), `😀${"y".repeat(100)}`]);
    for (const t of out) expect(t.isWellFormed()).toBe(true);
  });
});
