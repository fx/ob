import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ZodType } from "zod";
import {
  CopyResponse,
  CreateFolderResponse,
  DeletePathResponse,
  GrepResponse,
  ListPathsResponse,
  ListTagsResponse,
  MoveResponse,
  PatchFileResponse,
  ReadFileMarkdownResponse,
  ReadFileResponse,
  SearchResponse,
  VaultSummary,
  VaultsListResponse,
  WriteFileResponse,
} from "../../src/schemas/index.ts";
import { type McpFixture, makeMcpFixture } from "../mcp/helpers.ts";
import { own } from "./helpers.ts";

interface RestCall {
  readonly method: string;
  readonly url: string;
  readonly body?: string;
  readonly type?: string;
  readonly schema: ZodType;
}

interface Body {
  readonly label: string;
  readonly schema: ZodType;
  readonly value: unknown;
}

const NOTE = "/v1/vaults/v/files/notes/a.md";

const json = (value: unknown): { body: string; type: string } => ({
  body: JSON.stringify(value),
  type: "application/json",
});

const REST_CALLS: readonly RestCall[] = [
  {
    method: "PUT",
    url: NOTE,
    body: "# A\n\nhello #topic\n",
    type: "text/markdown",
    schema: WriteFileResponse,
  },
  { method: "GET", url: NOTE, schema: ReadFileMarkdownResponse },
  {
    method: "PATCH",
    url: NOTE,
    ...json({ edits: [{ old: "hello", new: "hi" }] }),
    schema: PatchFileResponse,
  },
  {
    method: "POST",
    url: `${NOTE}:append`,
    ...json({ content: "more\n" }),
    schema: WriteFileResponse,
  },
  { method: "PUT", url: "/v1/vaults/v/folders/empty", schema: CreateFolderResponse },
  { method: "GET", url: "/v1/vaults/v/paths", schema: ListPathsResponse },
  { method: "GET", url: "/v1/vaults", schema: VaultsListResponse },
  { method: "GET", url: "/v1/vaults/v", schema: VaultSummary },
  { method: "POST", url: "/v1/vaults/v/search", ...json({ query: "hi" }), schema: SearchResponse },
  { method: "GET", url: "/v1/vaults/v/tags", schema: ListTagsResponse },
  { method: "POST", url: "/v1/vaults/v/grep", ...json({ pattern: "hi" }), schema: GrepResponse },
  {
    method: "POST",
    url: "/v1/vaults/v/paths/notes/a.md:copy",
    ...json({ destination: "notes/b.md" }),
    schema: CopyResponse,
  },
  {
    method: "POST",
    url: "/v1/vaults/v/paths/notes/b.md:move",
    ...json({ destination: "notes/c.md" }),
    schema: MoveResponse,
  },
];

const MCP_SEED: Readonly<Record<string, string>> = {
  "m/a.md": "# M\n\nhello #topic\n",
  "m/mv.md": "# Move me\n",
  "m/del.md": "# Delete me\n",
};

const MCP_SAMPLES: Readonly<Record<string, readonly [Record<string, unknown>, ZodType]>> = {
  list_vaults: [{}, VaultsListResponse],
  vault_status: [{ vault: "v" }, VaultSummary],
  list: [{ vault: "v" }, ListPathsResponse],
  read_file: [{ vault: "v", path: "m/a.md" }, ReadFileResponse],
  write_file: [{ vault: "v", path: "m/w.md", content: "# W\n" }, WriteFileResponse],
  patch_file: [
    { vault: "v", path: "m/a.md", edits: [{ old: "hello", new: "hi" }] },
    PatchFileResponse,
  ],
  append_file: [{ vault: "v", path: "m/a.md", content: "more\n" }, WriteFileResponse],
  create_folder: [{ vault: "v", path: "m/empty" }, CreateFolderResponse],
  delete: [{ vault: "v", path: "m/del.md" }, DeletePathResponse],
  move: [{ vault: "v", path: "m/mv.md", destination: "m/c.md" }, MoveResponse],
  copy: [{ vault: "v", path: "m/a.md", destination: "m/b.md" }, CopyResponse],
  search: [{ vault: "v", query: "hi" }, SearchResponse],
  list_tags: [{ vault: "v" }, ListTagsResponse],
  grep: [{ vault: "v", pattern: "hi", context: 1 }, GrepResponse],
};

function unknownKeys(parsed: unknown, value: unknown, at: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) =>
      unknownKeys(Array.isArray(parsed) ? parsed[i] : undefined, v, `${at}[${i}]`),
    );
  }
  if (typeof value !== "object" || value === null) return [];
  const kept =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  return Object.entries(value).flatMap(([k, v]) =>
    Object.hasOwn(kept, k)
      ? unknownKeys(kept[k], v, `${at}.${k}`)
      : [`${at}.${k} is not in the schema`],
  );
}

function strictProblems(body: Body): string[] {
  const parsed = body.schema.safeParse(body.value);
  if (!parsed.success) {
    return parsed.error.issues.map(
      (i) => `${body.label}: ${i.path.join(".") || "(root)"}: ${i.message}`,
    );
  }
  return unknownKeys(parsed.data, body.value, body.label);
}

describe("live response bodies against the response schemas", () => {
  let fx: McpFixture;
  const bodies: Body[] = [];
  let tools: string[] = [];

  beforeAll(async () => {
    fx = await makeMcpFixture({ label: "docs-responses" });
    for (const call of REST_CALLS) {
      const headers: Record<string, string> = { accept: "application/json" };
      if (call.type !== undefined) headers["content-type"] = call.type;
      const res = await fx.app.request(call.url, {
        method: call.method,
        headers,
        ...(call.body !== undefined && { body: call.body }),
      });
      const label = `${call.method} ${call.url}`;
      if (res.status !== 200)
        throw new Error(`${label} answered ${res.status}: ${await res.text()}`);
      bodies.push({ label, schema: call.schema, value: await res.json() });
    }
    for (const [path, text] of Object.entries(MCP_SEED)) {
      mkdirSync(dirname(join(fx.vaultRoot, path)), { recursive: true });
      writeFileSync(join(fx.vaultRoot, path), text);
    }
    tools = fx.registry.list().map((t) => t.name);
    for (const name of tools) {
      const sample = own(MCP_SAMPLES, name);
      if (sample === undefined) continue;
      const [args, schema] = sample;
      const r = await fx.callTool(name, args);
      if (r.isError === true) throw new Error(`${name} failed: ${JSON.stringify(r.parsed)}`);
      bodies.push({ label: `MCP ${name}`, schema, value: r.parsed });
    }
  });

  afterAll(async () => {
    await fx.stop();
  });

  test("every registered tool has a sample call and a response schema, and no other", () => {
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter((name) => own(MCP_SAMPLES, name) === undefined)).toEqual([]);
    expect(Object.keys(MCP_SAMPLES).filter((name) => !tools.includes(name))).toEqual([]);
  });

  test("every REST and MCP body parses strictly, with no key the schema leaves out", () => {
    expect(bodies.length).toBe(REST_CALLS.length + tools.length);
    expect(bodies.flatMap(strictProblems)).toEqual([]);
  });

  test("a body with a planted key fails, however deep the key sits", () => {
    const status = bodies.find((b) => b.label === "GET /v1/vaults/v");
    if (status === undefined) throw new Error("no vault status body");
    const value = structuredClone(status.value) as { indexer: Record<string, unknown> };
    value.indexer.planted = 1;
    expect(strictProblems({ ...status, value })).toEqual([
      "GET /v1/vaults/v.indexer.planted is not in the schema",
    ]);
  });

  test("a key named like an Object property is still unknown", () => {
    const write = bodies.find((b) => b.label === `PUT ${NOTE}`);
    if (write === undefined) throw new Error("no write body");
    const value = { ...(write.value as Record<string, unknown>), constructor: 1, toString: 2 };
    expect(strictProblems({ ...write, value })).toEqual([
      `PUT ${NOTE}.constructor is not in the schema`,
      `PUT ${NOTE}.toString is not in the schema`,
    ]);
  });

  test("a body missing a key fails", () => {
    const write = bodies.find((b) => b.label === `PUT ${NOTE}`);
    if (write === undefined) throw new Error("no write body");
    const { created: _created, ...value } = write.value as Record<string, unknown>;
    expect(strictProblems({ ...write, value })).toHaveLength(1);
  });
});
