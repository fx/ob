import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..", "..");

export function readRepoFile(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

export interface Table {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function headingLevel(line: string): number {
  const match = /^(#{1,6}) /.exec(line);
  return match?.[1]?.length ?? 0;
}

export function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) return "";
  const level = headingLevel(heading);
  let fenced = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    const inner = headingLevel(line);
    if (!fenced && inner > 0 && inner <= level) return lines.slice(start, i).join("\n");
  }
  return lines.slice(start).join("\n");
}

export function headings(text: string): string[] {
  let fenced = false;
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (!fenced && headingLevel(line) > 0) out.push(line);
  }
  return out;
}

export function splitRow(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  let code = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    if (ch === "\\" && body[i + 1] === "|") {
      cell += "|";
      i++;
      continue;
    }
    if (ch === "`") code = !code;
    if (ch === "|" && !code) {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function isRow(line: string | undefined): boolean {
  return line?.trim().startsWith("|") === true;
}

function isDelimiter(line: string | undefined): boolean {
  return line !== undefined && /^\|?(\s*:?-{3,}:?\s*\|)+\s*(:?-{3,}:?\s*)?$/.test(line.trim());
}

export function tables(text: string): Table[] {
  const lines = text.split("\n");
  const out: Table[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!isRow(lines[i]) || !isDelimiter(lines[i + 1])) continue;
    const header = splitRow(lines[i] ?? "");
    const rows: string[][] = [];
    let j = i + 2;
    while (isRow(lines[j])) {
      rows.push(splitRow(lines[j] ?? ""));
      j++;
    }
    out.push({ header, rows });
    i = j - 1;
  }
  return out;
}

export function tableWithHeader(text: string, first: string): Table | undefined {
  return tables(text).find((t) => t.header[0] === first);
}

export function column(table: Table, name: string): number {
  return table.header.indexOf(name);
}

export function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
}

export function plant(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`planted error needs ${JSON.stringify(from)}`);
  return text.replace(from, () => to);
}

export function normalizeRoute(path: string): string {
  return path.replace(
    /:(\w+)\{\.\+(:\w+)?\}/g,
    (_m, name: string, verb: string | undefined) => `*${name}${verb ?? ""}`,
  );
}

export function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}
