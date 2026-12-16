import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HTTP_STATUS } from "../../src/http/errors.ts";
import { type McpFixture, makeMcpFixture } from "../mcp/helpers.ts";
import {
  codeSpans,
  headings,
  normalizeRoute,
  plant,
  readRepoFile,
  section,
  tableWithHeader,
} from "./helpers.ts";

interface Sources {
  readonly rest: string;
  readonly mcp: string;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function sources(): Sources {
  return {
    rest: readRepoFile("docs/specs/rest-api/index.md"),
    mcp: readRepoFile("docs/specs/mcp-server/index.md"),
  };
}

function documentedRoutes(src: Sources): string[] {
  const rest = headings(src.rest).flatMap((h) => {
    const m = /^#{2,6} `([A-Z]+) (\S+)`$/.exec(h);
    return m === null ? [] : [`${m[1]} ${normalizeRoute(m[2] ?? "")}`];
  });
  const table = tableWithHeader(section(src.mcp, "### Session scoping"), "Route");
  const mcp = (table?.rows ?? []).flatMap((row) => {
    const cell = row[0] ?? "";
    const path = codeSpans(cell)[0] ?? "";
    const methods = cell.slice(0, cell.indexOf("`")).trim().split("/");
    return methods.map((m) => `${m} ${normalizeRoute(path)}`);
  });
  return [...rest, ...mcp].sort();
}

function heldRoutes(fx: McpFixture): string[] {
  const held = fx.app.routes
    .filter((r) => METHODS.includes(r.method))
    .map((r) => `${r.method} ${normalizeRoute(r.path)}`);
  return [...new Set(held)].sort();
}

function routeProblems(src: Sources, held: readonly string[]): string[] {
  const documented = documentedRoutes(src);
  const dupes = documented.filter((r, i) => documented.indexOf(r) !== i);
  return [
    ...held.filter((r) => !documented.includes(r)).map((r) => `${r} is served but not documented`),
    ...documented.filter((r) => !held.includes(r)).map((r) => `${r} is documented but not served`),
    ...dupes.map((r) => `${r} is documented twice`),
  ];
}

function statusProblems(src: Sources): string[] {
  const errorModel = section(src.rest, "### Error model");
  const table = tableWithHeader(errorModel, "Status");
  const documented = new Map<string, number>();
  const problems: string[] = [];
  if (table === undefined) return ["REST API spec: no code-and-status table"];
  for (const row of table.rows) {
    const status = Number(row[0]);
    for (const code of codeSpans(row[1] ?? "").filter((c) => /^[a-z_]+$/.test(c))) {
      if (documented.has(code)) problems.push(`${code} is in the table twice`);
      documented.set(code, status);
    }
  }
  const codes = Object.keys(HTTP_STATUS);
  for (const [code, status] of Object.entries(HTTP_STATUS)) {
    const doc = documented.get(code);
    if (doc === undefined) problems.push(`${code} (${status}) is missing from the table`);
    else if (doc !== status)
      problems.push(`${code} is ${doc} in the table but ${status} in src/http/errors.ts`);
  }
  for (const code of documented.keys()) {
    if (!codes.includes(code))
      problems.push(`${code} is in the table but not in src/http/errors.ts`);
  }
  const closed = /`code` MUST come from a closed set: (.*?)\.(?:\s|$)/.exec(errorModel)?.[1];
  if (closed === undefined) return [...problems, "REST API spec: no closed set of codes"];
  const listed = codeSpans(closed);
  problems.push(
    ...codes.filter((c) => !listed.includes(c)).map((c) => `${c} is missing from the closed set`),
    ...listed
      .filter((c) => !codes.includes(c))
      .map((c) => `${c} is in the closed set but not in src/http/errors.ts`),
  );
  return problems;
}

describe("REST routes and error codes in the specs", () => {
  let fx: McpFixture;
  let held: string[] = [];

  beforeAll(async () => {
    fx = await makeMcpFixture({ label: "docs-rest" });
    held = heldRoutes(fx);
  });

  afterAll(async () => {
    await fx.stop();
  });

  test("every route the server holds is documented, and no other", () => {
    expect(held.length).toBeGreaterThan(0);
    expect(routeProblems(sources(), held)).toEqual([]);
  });

  test("the code-and-status table and the closed set match src/http/errors.ts", () => {
    expect(statusProblems(sources())).toEqual([]);
  });

  test("a route heading that names no route fails", () => {
    const src = sources();
    const rest = plant(
      src.rest,
      "#### `GET /v1/vaults/:slug/tags`",
      "#### `GET /v1/vaults/:slug/labels`",
    );
    expect(routeProblems({ ...src, rest }, held)).toEqual([
      "GET /v1/vaults/:slug/tags is served but not documented",
      "GET /v1/vaults/:slug/labels is documented but not served",
    ]);
  });

  test("a scoped MCP route missing from the session table fails", () => {
    const src = sources();
    const mcp = plant(src.mcp, "| POST/GET/DELETE `/mcp/:slug` |", "| POST/GET `/mcp/:slug` |");
    expect(routeProblems({ ...src, mcp }, held)).toEqual([
      "DELETE /mcp/:slug is served but not documented",
    ]);
  });

  test("a code under the wrong status fails", () => {
    const src = sources();
    const rest = plant(src.rest, "| 413 | `payload_too_large` |", "| 400 | `payload_too_large` |");
    expect(statusProblems({ ...src, rest })).toEqual([
      "payload_too_large is 400 in the table but 413 in src/http/errors.ts",
    ]);
  });

  test("Hono's patterns read as the spec writes them", () => {
    expect(normalizeRoute("/v1/vaults/:slug/files/:path{.+:append}")).toBe(
      "/v1/vaults/:slug/files/*path:append",
    );
    expect(normalizeRoute("/mcp/:slug/:prefix{.+}")).toBe("/mcp/:slug/*prefix");
  });
});
