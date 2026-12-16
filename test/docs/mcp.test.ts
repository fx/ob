import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolDefinition } from "../../src/mcp/tool.ts";
import { type McpFixture, makeMcpFixture } from "../mcp/helpers.ts";
import {
  codeSpans,
  column,
  normalizeRoute,
  plant,
  readRepoFile,
  section,
  tableWithHeader,
} from "./helpers.ts";

interface Key {
  readonly name: string;
  readonly optional: boolean;
}

interface Shape {
  readonly keys: readonly Key[];
  readonly array: boolean;
}

interface Live {
  readonly tools: readonly ToolDefinition[];
  readonly results: ReadonlyMap<string, unknown>;
  readonly routes: readonly string[];
}

const VAULT = "v";

const SAMPLE_CALLS: readonly (readonly [string, Record<string, unknown>])[] = [
  [
    "write_file",
    {
      vault: VAULT,
      path: "notes/a.md",
      content: "# A\n\nhello #topic\n",
      frontmatter: { title: "A" },
    },
  ],
  ["read_file", { vault: VAULT, path: "notes/a.md" }],
  ["patch_file", { vault: VAULT, path: "notes/a.md", edits: [{ old: "hello", new: "hi" }] }],
  ["append_file", { vault: VAULT, path: "notes/a.md", content: "more\n" }],
  ["create_folder", { vault: VAULT, path: "empty" }],
  ["list", { vault: VAULT }],
  ["list_vaults", {}],
  ["vault_status", { vault: VAULT }],
  ["search", { vault: VAULT, query: "hi" }],
  ["list_tags", { vault: VAULT }],
  ["grep", { vault: VAULT, pattern: "hi" }],
  ["copy", { vault: VAULT, path: "notes/a.md", destination: "notes/b.md" }],
  ["move", { vault: VAULT, path: "notes/b.md", destination: "notes/c.md" }],
  ["delete", { vault: VAULT, path: "notes/c.md" }],
];

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const ch of body) {
    if ("{[(".includes(ch)) depth++;
    if ("}])".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      parts.push(part);
      part = "";
      continue;
    }
    part += ch;
  }
  parts.push(part);
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

function leadingShape(cell: string): Shape | undefined {
  const text = cell.replace(/^`/, "");
  if (!text.startsWith("{")) return undefined;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") depth++;
    if (text[i] === "}") depth--;
    if (depth === 0) {
      const keys = splitTopLevel(text.slice(1, i)).map((part) => {
        const m = /^(\w+)(\?)?/.exec(part);
        return { name: m?.[1] ?? part, optional: m?.[2] === "?" };
      });
      return { keys, array: text.slice(i + 1).startsWith("[]") };
    }
  }
  return undefined;
}

function sameKeys(where: string, shape: Shape, value: unknown): string[] {
  const values = shape.array ? (Array.isArray(value) ? value : [undefined]) : [value];
  if (shape.array && values.length === 0) return [`${where}: the live result is an empty array`];
  return values.flatMap((v) => {
    if (typeof v !== "object" || v === null || Array.isArray(v))
      return [`${where}: the live result is not an object`];
    const live = Object.keys(v);
    return [
      ...shape.keys
        .filter((k) => !k.optional && !live.includes(k.name))
        .map((k) => `${where}: ${k.name} is documented but missing`),
      ...live
        .filter((k) => !shape.keys.some((d) => d.name === k))
        .map((k) => `${where}: ${k} is returned but not documented`),
    ];
  });
}

function inputProblems(name: string, cell: string, def: ToolDefinition): string[] {
  const shape = leadingShape(codeSpans(cell)[0] ?? "");
  if (shape === undefined) return [`${name}: the Input column holds no object`];
  const properties = Object.keys((def.inputSchema.properties ?? {}) as Record<string, unknown>);
  const required = (def.inputSchema.required ?? []) as string[];
  return [
    ...shape.keys
      .filter((k) => !properties.includes(k.name))
      .map((k) => `${name}: input ${k.name} is documented but not accepted`),
    ...properties
      .filter((p) => !shape.keys.some((k) => k.name === p))
      .map((p) => `${name}: input ${p} is accepted but not documented`),
    ...shape.keys
      .filter((k) => properties.includes(k.name) && k.optional === required.includes(k.name))
      .map(
        (k) =>
          `${name}: input ${k.name} is ${k.optional ? "documented optional but required" : "documented required but optional"}`,
      ),
  ];
}

function hintProblems(name: string, cell: string, def: ToolDefinition): string[] {
  const documented = codeSpans(cell).sort();
  const set = Object.entries(def.annotations ?? {})
    .filter(([, v]) => v === true)
    .map(([k]) => k)
    .sort();
  return Bun.deepEquals(documented, set)
    ? []
    : [
        `${name}: hints ${documented.join(",") || "none"} documented, ${set.join(",") || "none"} set`,
      ];
}

function toolProblems(doc: string, live: Live): string[] {
  const table = tableWithHeader(section(doc, "### Tool surface"), "Name");
  if (table === undefined) return ["MCP spec: no tool table"];
  const at = {
    input: column(table, "Input"),
    output: column(table, "Output"),
    mirrors: column(table, "Mirrors"),
    hints: column(table, "Hints"),
  };
  if (Object.values(at).some((i) => i < 0))
    return [`MCP spec: the tool table's columns are ${table.header.join(", ")}`];
  const problems: string[] = [];
  const documented = table.rows.map((r) => codeSpans(r[0] ?? "")[0] ?? "");
  for (const t of live.tools) {
    if (!documented.includes(t.name)) problems.push(`${t.name} is registered but not documented`);
  }
  for (const name of new Set(documented.filter((n, i) => documented.indexOf(n) !== i))) {
    problems.push(`${name} has more than one row`);
  }
  if (documented.length !== live.tools.length) {
    problems.push(
      `the table has ${documented.length} rows for ${live.tools.length} registered tools`,
    );
  }
  for (const [i, row] of table.rows.entries()) {
    const name = documented[i] ?? "";
    const def = live.tools.find((t) => t.name === name);
    if (def === undefined) {
      problems.push(`${name} is documented but not registered`);
      continue;
    }
    problems.push(...inputProblems(name, row[at.input] ?? "", def));
    problems.push(...hintProblems(name, row[at.hints] ?? "", def));
    const shape = leadingShape(row[at.output] ?? "");
    if (shape === undefined) problems.push(`${name}: the Output column holds no object`);
    else if (!live.results.has(name)) problems.push(`${name}: no live result to compare`);
    else problems.push(...sameKeys(`${name} output`, shape, live.results.get(name)));
    const mirror = codeSpans(row[at.mirrors] ?? "")[0] ?? "";
    if (!live.routes.includes(mirror))
      problems.push(`${name}: mirrors ${mirror}, which the server does not hold`);
  }
  return problems;
}

describe("the MCP tool table", () => {
  let fx: McpFixture;
  let live: Live;

  beforeAll(async () => {
    fx = await makeMcpFixture({ label: "docs-mcp" });
    const results = new Map<string, unknown>();
    for (const [name, args] of SAMPLE_CALLS) {
      const r = await fx.callTool(name, args);
      if (r.isError === true) throw new Error(`${name} failed: ${JSON.stringify(r.parsed)}`);
      results.set(name, r.parsed);
    }
    const routes = fx.app.routes
      .filter((r) => r.method !== "ALL")
      .map((r) => `${r.method} ${normalizeRoute(r.path)}`);
    live = { tools: fx.registry.list(), results, routes };
  });

  afterAll(async () => {
    await fx.stop();
  });

  test("names every tool with its inputs, hints, result keys and the route it mirrors", () => {
    expect(live.tools.length).toBeGreaterThan(0);
    expect(toolProblems(readRepoFile("docs/specs/mcp-server/index.md"), live)).toEqual([]);
  });

  test("a result key left out of the table fails", () => {
    const doc = plant(
      readRepoFile("docs/specs/mcp-server/index.md"),
      "| `{ path, mtimeMs, created }` |",
      "| `{ path, created }` |",
    );
    expect(toolProblems(doc, live)).toEqual([
      "create_folder output: mtimeMs is returned but not documented",
    ]);
  });

  test("a tool listed twice fails", () => {
    const doc = readRepoFile("docs/specs/mcp-server/index.md");
    const row = doc.split("\n").find((line) => line.startsWith("| `grep` |")) ?? "";
    expect(toolProblems(plant(doc, `${row}\n`, `${row}\n${row}\n`), live)).toEqual([
      "grep has more than one row",
      `the table has ${live.tools.length + 1} rows for ${live.tools.length} registered tools`,
    ]);
  });

  test("a hint dropped from the table fails", () => {
    const doc = plant(
      readRepoFile("docs/specs/mcp-server/index.md"),
      "| `POST /v1/vaults/:slug/grep` | `readOnlyHint` |",
      "| `POST /v1/vaults/:slug/grep` | — |",
    );
    expect(toolProblems(doc, live)).toEqual(["grep: hints none documented, readOnlyHint set"]);
  });

  test("an input documented as optional that the schema requires fails", () => {
    const doc = plant(
      readRepoFile("docs/specs/mcp-server/index.md"),
      "`{ vault, query, limit?",
      "`{ vault, query?, limit?",
    );
    expect(toolProblems(doc, live)).toEqual([
      "search: input query is documented optional but required",
    ]);
  });

  test("object literals are read key by key at the top level only", () => {
    expect(
      leadingShape("{ vault, path, edits: [{ old, new, replaceAll? }] } — text files only"),
    ).toEqual({
      keys: [
        { name: "vault", optional: false },
        { name: "path", optional: false },
        { name: "edits", optional: false },
      ],
      array: false,
    });
    expect(leadingShape("`{}`")).toEqual({ keys: [], array: false });
    expect(leadingShape("{ a?, b: false }[], one per vault")).toEqual({
      keys: [
        { name: "a", optional: true },
        { name: "b", optional: false },
      ],
      array: true,
    });
    expect(leadingShape("the REST body")).toBeUndefined();
  });
});
