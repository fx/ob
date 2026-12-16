import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ZodType } from "zod";
import {
  CopyResponse,
  CreateFolderResponse,
  GrepResponse,
  ListPathsResponse,
  ListTagsResponse,
  MoveResponse,
  PatchFileResponse,
  ReadFileMarkdownResponse,
  SearchResponse,
  VaultSummary,
  VaultsListResponse,
  WriteFileResponse,
} from "../../src/schemas/index.ts";
import { type McpFixture, makeMcpFixture } from "../mcp/helpers.ts";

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

const MCP_CALLS: readonly (readonly [string, Record<string, unknown>, ZodType])[] = [
  [
    "write_file",
    { vault: "v", path: "m/a.md", content: "# M\n\nhello #topic\n" },
    WriteFileResponse,
  ],
  [
    "patch_file",
    { vault: "v", path: "m/a.md", edits: [{ old: "hello", new: "hi" }] },
    PatchFileResponse,
  ],
  ["append_file", { vault: "v", path: "m/a.md", content: "more\n" }, WriteFileResponse],
  ["create_folder", { vault: "v", path: "m/empty" }, CreateFolderResponse],
  ["list", { vault: "v" }, ListPathsResponse],
  ["list_vaults", {}, VaultsListResponse],
  ["vault_status", { vault: "v" }, VaultSummary],
  ["search", { vault: "v", query: "hi" }, SearchResponse],
  ["list_tags", { vault: "v" }, ListTagsResponse],
  ["grep", { vault: "v", pattern: "hi", context: 1 }, GrepResponse],
  ["copy", { vault: "v", path: "m/a.md", destination: "m/b.md" }, CopyResponse],
  ["move", { vault: "v", path: "m/b.md", destination: "m/c.md" }, MoveResponse],
];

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
    k in kept ? unknownKeys(kept[k], v, `${at}.${k}`) : [`${at}.${k} is not in the schema`],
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
    for (const [name, args, schema] of MCP_CALLS) {
      const r = await fx.callTool(name, args);
      if (r.isError === true) throw new Error(`${name} failed: ${JSON.stringify(r.parsed)}`);
      bodies.push({ label: `MCP ${name}`, schema, value: r.parsed });
    }
  });

  afterAll(async () => {
    await fx.stop();
  });

  test("every REST and MCP body parses strictly, with no key the schema leaves out", () => {
    expect(bodies.length).toBe(REST_CALLS.length + MCP_CALLS.length);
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

  test("a body missing a key fails", () => {
    const write = bodies.find((b) => b.label === `PUT ${NOTE}`);
    if (write === undefined) throw new Error("no write body");
    const { created: _created, ...value } = write.value as Record<string, unknown>;
    expect(strictProblems({ ...write, value })).toHaveLength(1);
  });
});
