import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  column,
  duplicates,
  own,
  plant,
  ROOT,
  readRepoFile,
  section,
  type Table,
  tableWithHeader,
} from "./helpers.ts";

interface Sources {
  readonly indexYml: string;
  readonly indexMd: string;
  readonly changes: Readonly<Record<string, string>>;
  readonly specs: Readonly<Record<string, string>>;
}

interface SpecEntry {
  readonly name?: unknown;
  readonly path?: unknown;
  readonly status?: unknown;
}

interface ChangeEntry {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly path?: unknown;
  readonly spec?: unknown;
  readonly status?: unknown;
  readonly depends_on?: unknown;
}

interface Index {
  readonly specs?: readonly SpecEntry[];
  readonly changes?: readonly ChangeEntry[];
}

const DOCS = join(ROOT, "docs");

function sources(): Sources {
  const changes: Record<string, string> = {};
  for (const file of readdirSync(join(DOCS, "changes")).filter((f) => f.endsWith(".md"))) {
    changes[file] = readRepoFile(`docs/changes/${file}`);
  }
  const specs: Record<string, string> = {};
  for (const dir of readdirSync(join(DOCS, "specs"), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const index = join(DOCS, "specs", dir.name, "index.md");
    specs[dir.name] = existsSync(index) ? readRepoFile(`docs/specs/${dir.name}/index.md`) : "";
  }
  return {
    indexYml: readRepoFile("docs/index.yml"),
    indexMd: readRepoFile("docs/index.md"),
    changes,
    specs,
  };
}

function statusOf(doc: string): string | undefined {
  return /^\*\*Status:\*\* *(\S+)/m.exec(doc)?.[1];
}

function openTasks(doc: string): string[] {
  return section(doc, "## Tasks")
    .split("\n")
    .filter((line) => /^\s*- \[ \]/.test(line))
    .map((line) => line.trim().slice(0, 60));
}

function linkTarget(cell: string): string {
  return /\]\(([^)]+)\)/.exec(cell)?.[1] ?? "";
}

function rowsByFirstColumn(table: Table | undefined): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const row of table?.rows ?? []) {
    const record: Record<string, string> = {};
    for (const name of table?.header ?? []) record[name] = row[column(table as Table, name)] ?? "";
    if (!out.has(row[0] ?? "")) out.set(row[0] ?? "", record);
  }
  return out;
}

function specProblems(index: Index, src: Sources): string[] {
  const problems: string[] = [];
  const listed = index.specs ?? [];
  const table = tableWithHeader(section(src.indexMd, "## Specs"), "Spec");
  const paths = (table?.rows ?? []).map((r) => linkTarget(r[0] ?? ""));
  const rows = rowsByFirstColumn(table);
  const byPath = new Map<string, Record<string, string>>();
  for (const r of rows.values()) {
    const path = linkTarget(r.Spec ?? "");
    if (!byPath.has(path)) byPath.set(path, r);
  }
  for (const path of duplicates(listed.map((e) => String(e.path)))) {
    problems.push(`index.yml: spec ${path} is listed more than once`);
  }
  for (const path of duplicates(paths))
    problems.push(`index.md: spec ${path} has more than one row`);
  for (const entry of listed) {
    const path = String(entry.path);
    const dir = /^specs\/([^/]+)\/$/.exec(path)?.[1];
    const spec = dir === undefined ? undefined : own(src.specs, dir);
    if (spec === undefined) problems.push(`index.yml: spec ${path} does not exist`);
    else if (spec === "") problems.push(`index.yml: spec ${path} has no index.md`);
    const row = byPath.get(path);
    if (row === undefined) problems.push(`index.md: spec ${path} is not listed`);
    else if (row.Status !== entry.status)
      problems.push(
        `index.md: spec ${path} is ${row.Status}, index.yml says ${String(entry.status)}`,
      );
  }
  for (const dir of Object.keys(src.specs)) {
    if (!listed.some((e) => e.path === `specs/${dir}/`))
      problems.push(`index.yml: spec ${dir} is not listed`);
  }
  for (const path of byPath.keys()) {
    if (!listed.some((e) => e.path === path))
      problems.push(`index.md: spec ${path} is not in index.yml`);
  }
  return problems;
}

function dependsCell(entry: ChangeEntry): string {
  const deps = Array.isArray(entry.depends_on) ? entry.depends_on.map(String) : [];
  return deps.length === 0 ? "—" : deps.join(", ");
}

function changeProblems(index: Index, src: Sources): string[] {
  const problems: string[] = [];
  const listed = index.changes ?? [];
  const table = tableWithHeader(section(src.indexMd, "## Changes"), "#");
  const rows = rowsByFirstColumn(table);
  for (const id of duplicates(listed.map((e) => String(e.id)))) {
    problems.push(`index.yml: change ${id} is listed more than once`);
  }
  for (const path of duplicates(listed.map((e) => String(e.path)))) {
    problems.push(`index.yml: ${path} is listed more than once`);
  }
  for (const id of duplicates((table?.rows ?? []).map((r) => r[0] ?? ""))) {
    problems.push(`index.md: change ${id} has more than one row`);
  }
  for (const entry of listed) {
    const id = String(entry.id);
    const path = String(entry.path);
    const file = /^changes\/(.+)$/.exec(path)?.[1] ?? "";
    const doc = own(src.changes, file);
    if (doc === undefined) {
      problems.push(`index.yml: change ${id} points at ${path}, which does not exist`);
      continue;
    }
    if (file !== `${id}-${String(entry.name)}.md`)
      problems.push(
        `index.yml: change ${id} is named ${String(entry.name)} but its file is ${file}`,
      );
    const status = statusOf(doc);
    if (status !== entry.status)
      problems.push(
        `index.yml: change ${id} is ${String(entry.status)}, its document says ${status}`,
      );
    if (status === "complete") {
      for (const task of openTasks(doc))
        problems.push(`change ${id} is complete but has an open task: ${task}`);
    }
    const row = rows.get(id);
    if (row === undefined) {
      problems.push(`index.md: change ${id} is not listed`);
      continue;
    }
    const expected: Record<string, string> = {
      Change: path,
      Spec: `specs/${String(entry.spec)}/`,
      Status: String(entry.status),
      "Depends On": dependsCell(entry),
    };
    for (const [name, want] of Object.entries(expected)) {
      const got = name === "Change" || name === "Spec" ? linkTarget(row[name] ?? "") : row[name];
      if (got !== want)
        problems.push(`index.md: change ${id} ${name} is ${got}, index.yml says ${want}`);
    }
  }
  for (const file of Object.keys(src.changes)) {
    if (!listed.some((e) => e.path === `changes/${file}`))
      problems.push(`index.yml: change ${file} is not listed`);
  }
  for (const id of rows.keys()) {
    if (!listed.some((e) => String(e.id) === id))
      problems.push(`index.md: change ${id} is not in index.yml`);
  }
  return problems;
}

function markerProblems(index: Index, src: Sources): string[] {
  return Object.entries(src.specs).flatMap(([dir, text]) =>
    text
      .split("\n")
      .filter((line) => /^> \*\*(Planned|Pending)\b/.test(line))
      .flatMap((line) =>
        [...line.matchAll(/changes\/(\d{4})-[^)#]+\.md/g)].flatMap((m) => {
          const entry = (index.changes ?? []).find((e) => String(e.id) === m[1]);
          return entry?.status === "complete"
            ? [`spec ${dir} keeps a marker for change ${m[1]}, which is complete`]
            : [];
        }),
      ),
  );
}

function indexProblems(src: Sources): string[] {
  const index = Bun.YAML.parse(src.indexYml) as Index;
  return [
    ...specProblems(index, src),
    ...changeProblems(index, src),
    ...markerProblems(index, src),
  ];
}

describe("docs/index.yml and docs/index.md", () => {
  test("list every spec and change with the status and tasks their documents hold", () => {
    const src = sources();
    expect(Object.keys(src.changes).length).toBeGreaterThan(0);
    expect(indexProblems(src)).toEqual([]);
  });

  test("a status that differs from the change document fails", () => {
    const src = sources();
    const block = src.indexYml.indexOf('id: "0042"');
    const at = src.indexYml.indexOf("status: complete", block);
    expect(block).toBeGreaterThan(-1);
    const indexYml = `${src.indexYml.slice(0, at)}status: draft${src.indexYml.slice(at + "status: complete".length)}`;
    expect(indexProblems({ ...src, indexYml })).toEqual([
      "index.yml: change 0042 is draft, its document says complete",
      "index.md: change 0042 Status is complete, index.yml says draft",
    ]);
  });

  test("a complete change with an open task fails", () => {
    const src = sources();
    const doc = src.changes["0042-config-strictness.md"] ?? "";
    const tasks = section(doc, "## Tasks");
    const changed = plant(
      doc,
      tasks,
      tasks.replace("- [x]", () => "- [ ]"),
    );
    expect(
      indexProblems({ ...src, changes: { ...src.changes, "0042-config-strictness.md": changed } }),
    ).toHaveLength(1);
  });

  test("a change missing from index.md fails", () => {
    const src = sources();
    const row = src.indexMd.split("\n").find((line) => line.startsWith("| 0041 |")) ?? "";
    const indexMd = plant(src.indexMd, `${row}\n`, "");
    expect(indexProblems({ ...src, indexMd })).toEqual(["index.md: change 0041 is not listed"]);
  });

  test("a second, conflicting row for a change in index.md fails", () => {
    const src = sources();
    const row = src.indexMd.split("\n").find((line) => line.startsWith("| 0041 |")) ?? "";
    const indexMd = plant(
      src.indexMd,
      `${row}\n`,
      `${row}\n${row.replace("| complete |", () => "| draft |")}\n`,
    );
    expect(indexProblems({ ...src, indexMd })).toEqual([
      "index.md: change 0041 has more than one row",
    ]);
  });

  test("a second row for a spec in index.md fails", () => {
    const src = sources();
    const row = src.indexMd.split("\n").find((line) => line.startsWith("| [rest-api]")) ?? "";
    const indexMd = plant(
      src.indexMd,
      `${row}\n`,
      `${row}\n${row.replace("| active |", () => "| draft |")}\n`,
    );
    expect(indexProblems({ ...src, indexMd })).toEqual([
      "index.md: spec specs/rest-api/ has more than one row",
    ]);
  });

  test("a change listed twice in index.yml fails", () => {
    const src = sources();
    const start = src.indexYml.indexOf('  - id: "0041"');
    const end = src.indexYml.indexOf("  - id:", start + 1);
    expect(start).toBeGreaterThan(-1);
    const indexYml = `${src.indexYml}${src.indexYml.slice(start, end)}`;
    expect(indexProblems({ ...src, indexYml })).toEqual([
      "index.yml: change 0041 is listed more than once",
      "index.yml: changes/0041-search-results.md is listed more than once",
    ]);
  });

  test("a change file named like an Object property is not found", () => {
    const src = sources();
    const indexYml = `${src.indexYml}  - id: "9999"\n    name: x\n    path: changes/constructor\n    spec: architecture\n    status: draft\n    depends_on: []\n`;
    expect(indexProblems({ ...src, indexYml })).toEqual([
      "index.yml: change 9999 points at changes/constructor, which does not exist",
    ]);
  });

  test("a marker for a complete change fails", () => {
    const src = sources();
    const architecture = `${src.specs.architecture ?? ""}\n> **Planned:** [Change 0042](../../changes/0042-config-strictness.md).\n`;
    expect(indexProblems({ ...src, specs: { ...src.specs, architecture } })).toEqual([
      "spec architecture keeps a marker for change 0042, which is complete",
    ]);
  });
});
