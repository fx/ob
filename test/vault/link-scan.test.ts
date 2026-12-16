import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import {
  buildFileIndex,
  findLinks,
  linkCandidates,
  planRewrite,
  type ScanMeter,
} from "../../src/vault/links.ts";
import { movePath } from "../../src/vault/paths.ts";
import { makeVaultFixture } from "./helpers.ts";
import { previousFindLinks, previousPlanRewrite } from "./links-previous.ts";

function put(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

describe("move link scan: parse count", () => {
  test("a vault of 500 notes with 3 that link to the moved file parses 3 plus the moved note", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/target.md", "# Target\n\nsee [[n-1]] and [up](../top.md)");
    put(fx.root, "top.md", "top");
    for (let i = 0; i < 496; i++) {
      const folder = `f${i % 7}`;
      put(
        fx.root,
        `${folder}/n-${i}.md`,
        `# Note ${i}\n\n[[n-${i + 1}]] [next](n-${i + 1}.md) ![[pic.png]] \`[[target]]\`\n\n\`\`\`\n[[target]]\n\`\`\`\n`,
      );
    }
    put(fx.root, "a/one.md", "see [[notes/target]]");
    put(fx.root, "b/two.md", "[t](../notes/target.md)");
    put(fx.root, "c/three.md", "![[notes/target#h|x]]");
    const parsed: string[] = [];
    const deps = { ...fx.deps, hooks: { onLinkParse: (p: string) => void parsed.push(p) } };
    const res = await movePath(deps, fx.slug, "notes/target.md", {
      destination: "archive/target.md",
    });
    expect(parsed.sort()).toEqual(["a/one.md", "archive/target.md", "b/two.md", "c/three.md"]);
    expect(res.links).toEqual({
      updated: [
        { path: "a/one.md", links: 1, indexed: true },
        { path: "b/two.md", links: 1, indexed: true },
        { path: "c/three.md", links: 1, indexed: true },
      ],
      failed: [],
    });
    expect(readFileSync(join(fx.root, "a/one.md"), "utf8")).toBe("see [[archive/target]]");
    expect(readFileSync(join(fx.root, "b/two.md"), "utf8")).toBe("[t](../archive/target.md)");
    expect(readFileSync(join(fx.root, "c/three.md"), "utf8")).toBe("![[archive/target#h|x]]");
    expect(readFileSync(join(fx.root, "archive/target.md"), "utf8")).toBe(
      "# Target\n\nsee [[n-1]] and [up](../top.md)",
    );
  });

  test("a mention inside code still reaches the parser; a note without one does not", () => {
    const files = ["old.md", "n.md"];
    let parses = 0;
    const plan = planRewrite("`[[old]]` and [[n]]", "n.md", "n.md", {
      moves: new Map([["old.md", "new.md"]]),
      before: buildFileIndex(files),
      after: buildFileIndex(["new.md", "n.md"]),
      onParse: () => void parses++,
    });
    expect(plan).toBeNull();
    expect(parses).toBe(1);
    const unrelated = planRewrite("[[n]] [x](n.md)", "n.md", "n.md", {
      moves: new Map([["old.md", "new.md"]]),
      before: buildFileIndex(files),
      after: buildFileIndex(["new.md", "n.md"]),
      onParse: () => void parses++,
    });
    expect(unrelated).toBeNull();
    expect(parses).toBe(1);
  });
});

const FOLDERS = ["", "a/", "b/", "a/c/", "B/"];
const NAMES = ["x", "y", "X", "x y", "x#1"];
const EXTS = [".md", ".png", ".markdown", ""];

const filePath = fc
  .tuple(fc.constantFrom(...FOLDERS), fc.constantFrom(...NAMES), fc.constantFrom(...EXTS))
  .map(([folder, name, ext]) => `${folder}${name}${ext}`);

const TARGETS = [
  "x",
  "y",
  "X",
  "x y",
  "x.md",
  "x y.md",
  "a/x",
  "a/c/x",
  "b/y.md",
  "B/X",
  "./x",
  "../x",
  "../y.md",
  "./c/x.md",
  "/a/x.md",
  "/x",
  "x.png",
  "x#1",
  "x.markdown",
];

const encode = (t: string): string => t.replace(/ /g, () => "%20").replace(/#/g, () => "%23");

const linkFragment = fc
  .tuple(fc.integer({ min: 0, max: 12 }), fc.constantFrom(...TARGETS))
  .map(([form, t]) => {
    switch (form) {
      case 0:
        return `[[${t}]]`;
      case 1:
        return `![[${t}]]`;
      case 2:
        return `[[${t}|al]]`;
      case 3:
        return `[[${t}#h]]`;
      case 4:
        return `[[ ${t} ]]`;
      case 5:
        return `[t](${encode(t)})`;
      case 6:
        return `![i](${encode(t)})`;
      case 7:
        return `[t](<${t.replace(/#/g, () => "%23")}>)`;
      case 8:
        return `[t](${encode(t)}#f)`;
      case 9:
        return `[t](${encode(t)} "ti")`;
      case 10:
        return `[a [b] c](${encode(t)})`;
      case 11:
        return `[[${t}](${encode(t)})]]`;
      default:
        return `[t](${encode(t).replace(/_/g, () => "\\_")}.md)`;
    }
  });

const glue = fc.constantFrom(
  " ",
  "\n",
  "\n\n",
  "`",
  "``",
  "```\n",
  "\n```\n",
  "~~~\n",
  "\n    ",
  "\t",
  "\\",
  "[",
  "]",
  "](",
  "---\n",
  "> ",
  "- ",
  "| a | b |\n|---|---|\n| ",
  "text",
);

const noteText = fc
  .array(fc.oneof(linkFragment, linkFragment, glue), { maxLength: 14 })
  .map((parts) => parts.join(""));

interface Case {
  readonly files: readonly string[];
  readonly texts: readonly string[];
  readonly move: { readonly folder: boolean; readonly pick: number; readonly to: string };
}

const caseArb: fc.Arbitrary<Case> = fc.record({
  files: fc.uniqueArray(filePath, { minLength: 2, maxLength: 10 }),
  texts: fc.array(noteText, { minLength: 10, maxLength: 10 }),
  move: fc.record({
    folder: fc.boolean(),
    pick: fc.nat(),
    to: fc.oneof(filePath, fc.constantFrom("d", "a/d", "b/a", "B", "a", "z/z")),
  }),
});

function movesOf(c: Case): Map<string, string> | null {
  if (c.move.folder) {
    const from = ["a", "b", "a/c", "B"][c.move.pick % 4] as string;
    const to = c.move.to.replace(/\.[^./]*$/, "");
    if (to === "" || to === from || `${to}/`.startsWith(`${from}/`)) return null;
    const inside = c.files.filter((f) => f.startsWith(`${from}/`));
    if (inside.length === 0) return null;
    return new Map(inside.map((f) => [f, `${to}/${f.slice(from.length + 1)}`]));
  }
  const from = c.files[c.move.pick % c.files.length] as string;
  return from === c.move.to ? null : new Map([[from, c.move.to]]);
}

const MARKDOWN = /\.(?:md|markdown)$/i;

describe("move link scan: same results as the previous algorithm", () => {
  test("random vaults and moves rewrite exactly the same notes and bytes", () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const moves = movesOf(c);
        if (moves === null) return;
        const before = [...c.files];
        const after = before.map((f) => moves.get(f) ?? f).filter((f, i, a) => a.indexOf(f) === i);
        const inverse = new Map([...moves].map(([from, to]) => [to, from]));
        const text = new Map(before.map((f, i) => [f, c.texts[i] as string]));
        const input = {
          moves,
          before: buildFileIndex(before),
          after: buildFileIndex(after),
        };
        for (const s1 of after) {
          if (!MARKDOWN.test(s1)) continue;
          const s0 = inverse.get(s1) ?? s1;
          const note = text.get(s0) as string;
          expect([s0, note, planRewrite(note, s0, s1, input)]).toEqual([
            s0,
            note,
            previousPlanRewrite(note, s0, s1, input),
          ]);
        }
      }),
      { numRuns: 400 },
    );
  });

  test("hand-picked notes the first pass must not miss", () => {
    const cases: [string, string, string, Record<string, string>, string[]][] = [
      ["[`[[`x]](x.md) [[x]](x.md)", "n.md", "n.md", { "x.md": "d/x.md" }, ["x.md", "n.md"]],
      ["[[old]]\n\n```\n[[old]]\n```", "n.md", "n.md", { "old.md": "a/b.md" }, ["old.md", "n.md"]],
      ["[a](x%20y.md) [b](<x y.md>)", "n.md", "n.md", { "x y.md": "z.md" }, ["x y.md", "n.md"]],
      ["![i](img/p.png)", "a/n.md", "b/n.md", { "a/n.md": "b/n.md" }, ["a/n.md", "a/img/p.png"]],
      ["`[` [t](old.md)", "n.md", "n.md", { "old.md": "new.md" }, ["old.md", "n.md"]],
      ["[`x`](old.md)", "n.md", "n.md", { "old.md": "new.md" }, ["old.md", "n.md"]],
      ["```\n[\n```\n[x](old.md)", "n.md", "n.md", { "old.md": "new.md" }, ["old.md", "n.md"]],
      ["    [\n\n[x](old.md)", "n.md", "n.md", { "old.md": "new.md" }, ["old.md", "n.md"]],
      ["```\n]\n```\n[x](old.md)", "n.md", "n.md", { "old.md": "new.md" }, ["old.md", "n.md"]],
      [
        "```\n[x\n```\n](old.md) [y](old.md)",
        "n.md",
        "n.md",
        { "old.md": "new.md" },
        ["old.md", "n.md"],
      ],
    ];
    for (const [note, s0, s1, moveObj, files] of cases) {
      const moves = new Map(Object.entries(moveObj));
      const after = files.map((f) => moves.get(f) ?? f);
      const input = { moves, before: buildFileIndex(files), after: buildFileIndex(after) };
      expect([note, planRewrite(note, s0, s1, input)]).toEqual([
        note,
        previousPlanRewrite(note, s0, s1, input),
      ]);
    }
  });
});

describe("move link scan: code never hides a link from the first pass", () => {
  const noise = fc
    .array(
      fc.constantFrom(
        "[",
        "]",
        "](",
        "[[",
        "]]",
        "`",
        "<",
        ">",
        "\\",
        "(",
        ")",
        '"',
        "'",
        "!",
        "#",
        "|",
        " ",
        "x",
        "old",
        ".md",
        "<!--",
        "-->",
      ),
      { maxLength: 8 },
    )
    .map((parts) => parts.join(""));

  const code = fc.oneof(
    noise.map((n) => `\n\`\`\`\n${n}\n\`\`\`\n`),
    noise.map((n) => `\n~~~\n${n}\n~~~\n`),
    noise.map((n) => `\`${n.replace(/`/g, () => "")}\``),
    noise.map((n) => `\`\`${n}\`\``),
    noise.map((n) => `\n\n    ${n}\n\n`),
    noise.map((n) => `\n- item\n\n      ${n}\n`),
  );

  const link = fc.constantFrom(
    "[x](old.md)",
    "[[old]]",
    "![[old|al]]",
    "![i](<old.md>)",
    '[t](old.md "ti")',
    "[a [b] c](old.md)",
    "[t](./old.md#h)",
  );

  const labelled = fc
    .tuple(
      code,
      fc.constantFrom("[t", "[", "![a ", "[[x]] ["),
      fc.constantFrom("](old.md)", "](<old.md>)"),
    )
    .map(([c, open, close]) => `${open}${c}${close}`);

  const note = fc
    .array(fc.oneof(link, labelled, code, noise, fc.constantFrom(" ", "\n", "\n\n")), {
      maxLength: 12,
    })
    .map((parts) => parts.join(""));

  const key = (l: { kind: string; start: number; end: number; linkpath: string }): string =>
    `${l.kind}:${l.start}:${l.end}:${l.linkpath}`;

  test("every link the full scan reports is a first-pass candidate, and its note is parsed and rewritten", () => {
    const files = ["old.md", "n.md"];
    const moves = new Map([["old.md", "archive/new.md"]]);
    fc.assert(
      fc.property(note, (text) => {
        const candidates = linkCandidates(text).map(key);
        for (const l of findLinks(text))
          expect([text, candidates.includes(key(l))]).toEqual([text, true]);
        let parsed = 0;
        const input = {
          moves,
          before: buildFileIndex(files),
          after: buildFileIndex(["archive/new.md", "n.md"]),
          onParse: () => void parsed++,
        };
        const plan = planRewrite(text, "n.md", "n.md", input);
        const previous = previousPlanRewrite(text, "n.md", "n.md", input);
        expect([text, plan]).toEqual([text, previous]);
        if (previous !== null) expect([text, parsed]).toEqual([text, 1]);
      }),
      { numRuns: 3000 },
    );
  }, 30_000);
});

describe("move link scan: linear lookups", () => {
  const unit =
    'a [l](x.md) `c [d](e.md)` [[w]] [t](<y z.md> "ti") [[q](r.md)]] [o [n] p](s.md) \\[u](v.md) b ';

  const header = "---\ntitle: A long note\n---\n\n# One paragraph of links\n\n";

  const scans = [
    ["findLinks", findLinks],
    ["linkCandidates", linkCandidates],
  ] as const;

  const steps = (scan: (text: string, meter: ScanMeter) => unknown, text: string): number => {
    const meter: ScanMeter = { steps: 0 };
    scan(text, meter);
    return meter.steps;
  };

  const shapes: [string, (n: number) => string][] = [
    ["one paragraph of links", (n) => unit.repeat(n)],
    ["[x]( repeated", (n) => "[x](".repeat(n)],
    ["[x]( repeated in a fenced code block", (n) => `\`\`\`\n${"[x](".repeat(n)}\n\`\`\`\n`],
    ["]( repeated", (n) => "](".repeat(n)],
    ["unclosed < destinations", (n) => "[x](<a".repeat(n)],
    ["unclosed < destinations with escaped <", (n) => "[x](<a\\<".repeat(n)],
    ['unclosed " titles', (n) => '[x](a "t'.repeat(n)],
    ["unclosed ' titles", (n) => "[x](a 't".repeat(n)],
    [
      "( titles sharing one close before a long run of spaces",
      (n) => `${"[x](a (t".repeat(n)})${" ".repeat(n)}`,
    ],
    ["destinations opening a paren each", (n) => "[x](a(".repeat(n)],
    ["escaped parens", (n) => "[x](\\(".repeat(n)],
    [
      "destinations ending at one long run of spaces",
      (n) => `${"[x](a ".repeat(n)}${" ".repeat(n)}`,
    ],
    ["wikilinks with aliases and headings", (n) => "[[a|b#c]] [[d#e|f]] ".repeat(n)],
    ["unclosed wikilinks", (n) => "[[a|b#c".repeat(n)],
    ["nested external destinations", (n) => `${"[a](h:".repeat(n)}x${")".repeat(n)}`],
    ["nested destinations behind one fragment", (n) => `${"[a](x#".repeat(n)}y${")".repeat(n)}`],
    ["nested destinations behind //", (n) => `${"[a](//".repeat(n)}y${")".repeat(n)}`],
  ];

  for (const [name, scan] of scans) {
    for (const [shape, build] of shapes) {
      test(`${name}: doubling ${shape} at most doubles the steps`, () => {
        for (const n of [100, 400, 1600]) {
          const once = steps(scan, `${header}${build(n)}`);
          const twice = steps(scan, `${header}${build(2 * n)}`);
          expect(once).toBeGreaterThan(n);
          expect(twice).toBeLessThanOrEqual(2 * once);
        }
      });
    }
  }

  for (const [name, scan] of scans) {
    test(`${name}: nested destinations cost the note's length plus the links it reports`, () => {
      for (const n of [50, 100, 200, 400, 800]) {
        const text = `${header}${"[a](".repeat(n)}x${")".repeat(n)}`;
        const meter: ScanMeter = { steps: 0 };
        const links = scan(text, meter);
        const reported = links.reduce((sum, l) => sum + (l.end - l.start), 0);
        expect(links).toHaveLength(n);
        expect(reported).toBeGreaterThan(n * n);
        expect(meter.steps).toBeLessThanOrEqual(4 * (text.length + reported));
      }
    });
  }

  test("random text over the scanner's delimiters finds the same links as the previous scan", () => {
    const token = fc.constantFrom(
      "[",
      "]",
      "](",
      "[[",
      "]]",
      "!",
      "(",
      ")",
      "<",
      ">",
      '"',
      "'",
      "\\",
      " ",
      "\t",
      "\n",
      "\n\n",
      "`",
      ":",
      "/",
      "h:",
      "|",
      "#",
      "a",
      ".md",
      "%20",
      "\u0001",
    );
    fc.assert(
      fc.property(fc.array(token, { maxLength: 40 }), (parts) => {
        const text = parts.join("");
        const found = findLinks(text);
        expect([text, found]).toEqual([text, previousFindLinks(text)]);
        const candidates = linkCandidates(text).map((l) => `${l.kind}:${l.start}:${l.linkpath}`);
        for (const l of found) expect(candidates).toContain(`${l.kind}:${l.start}:${l.linkpath}`);
      }),
      { numRuns: 3000 },
    );
  });

  test("the adversarial shapes find the same links as the previous scan", () => {
    for (const [, build] of shapes) {
      const text = `${header}${build(60)}`;
      expect(findLinks(text)).toEqual(previousFindLinks(text));
    }
  });

  test("the linear lookups find the same links as the previous scan in one long paragraph", () => {
    const text = `${unit.repeat(40)}\n\n[x] ${unit.repeat(3)}\n\n]](a.md) [p\n\n](q.md)`;
    expect(findLinks(text)).toEqual(previousFindLinks(text));
    expect(findLinks(text).length).toBeGreaterThan(200);
  });
});
