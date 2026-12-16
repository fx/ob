import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeParityFixture } from "./helpers.ts";

interface Shared {
  readonly rest: string;
  readonly mcp: string;
  readonly parity: string;
}

interface OneSided {
  readonly rest?: string;
  readonly mcp?: string;
  readonly reason: string;
}

const SHARED: readonly Shared[] = [
  { rest: "GET /v1/vaults", mcp: "list_vaults", parity: "list_vaults.test.ts" },
  { rest: "GET /v1/vaults/:slug", mcp: "vault_status", parity: "vault_status.test.ts" },
  { rest: "GET /v1/vaults/:slug/paths", mcp: "list", parity: "list.test.ts" },
  { rest: "GET /v1/vaults/:slug/files/:path{.+}", mcp: "read_file", parity: "read_file.test.ts" },
  { rest: "PUT /v1/vaults/:slug/files/:path{.+}", mcp: "write_file", parity: "write_file.test.ts" },
  {
    rest: "PATCH /v1/vaults/:slug/files/:path{.+}",
    mcp: "patch_file",
    parity: "patch_file.test.ts",
  },
  {
    rest: "POST /v1/vaults/:slug/files/:path{.+:append}",
    mcp: "append_file",
    parity: "append_file.test.ts",
  },
  {
    rest: "PUT /v1/vaults/:slug/folders/:path{.+}",
    mcp: "create_folder",
    parity: "create_folder.test.ts",
  },
  { rest: "DELETE /v1/vaults/:slug/paths/:path{.+}", mcp: "delete", parity: "delete.test.ts" },
  { rest: "POST /v1/vaults/:slug/paths/:path{.+:move}", mcp: "move", parity: "move.test.ts" },
  { rest: "POST /v1/vaults/:slug/paths/:path{.+:copy}", mcp: "copy", parity: "move.test.ts" },
  { rest: "POST /v1/vaults/:slug/search", mcp: "search", parity: "search.test.ts" },
  { rest: "GET /v1/vaults/:slug/tags", mcp: "list_tags", parity: "list_tags.test.ts" },
  { rest: "POST /v1/vaults/:slug/grep", mcp: "grep", parity: "grep.test.ts" },
];

const ONE_SIDED: readonly OneSided[] = [
  { rest: "GET /healthz", reason: "liveness probe for the container runtime" },
  { rest: "GET /readyz", reason: "readiness probe for the container runtime" },
  { rest: "POST /mcp", reason: "the MCP transport itself" },
  { rest: "GET /mcp", reason: "the MCP transport itself" },
  { rest: "DELETE /mcp", reason: "the MCP transport itself" },
  { rest: "POST /mcp/:slug", reason: "the scoped MCP transport" },
  { rest: "GET /mcp/:slug", reason: "the scoped MCP transport" },
  { rest: "DELETE /mcp/:slug", reason: "the scoped MCP transport" },
  { rest: "POST /mcp/:slug/:prefix{.+}", reason: "the scoped MCP transport" },
  { rest: "GET /mcp/:slug/:prefix{.+}", reason: "the scoped MCP transport" },
  { rest: "DELETE /mcp/:slug/:prefix{.+}", reason: "the scoped MCP transport" },
];

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function surfaces(): Promise<{ routes: string[]; tools: string[] }> {
  const fx = await makeParityFixture({ label: "p-capabilities" });
  cleanup.push(fx.stop);
  const routes = [
    ...new Set(fx.app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`)),
  ].sort();
  const tools = fx.registry
    .list()
    .map((t) => t.name)
    .sort();
  return { routes, tools };
}

describe("capability table", () => {
  test("every REST route and every MCP tool is in the table", async () => {
    const { routes, tools } = await surfaces();
    const tableRoutes = [
      ...SHARED.map((c) => c.rest),
      ...ONE_SIDED.flatMap((c) => (c.rest === undefined ? [] : [c.rest])),
    ].sort();
    const tableTools = [
      ...SHARED.map((c) => c.mcp),
      ...ONE_SIDED.flatMap((c) => (c.mcp === undefined ? [] : [c.mcp])),
    ].sort();
    expect(routes).toEqual(tableRoutes);
    expect(tools).toEqual(tableTools);
  });

  test("a capability on one side only records why", () => {
    for (const c of ONE_SIDED) {
      expect([c.rest ?? c.mcp, c.reason.trim().length > 0]).toEqual([c.rest ?? c.mcp, true]);
      expect(c.rest === undefined || c.mcp === undefined).toBe(true);
    }
  });

  test("every shared capability has a parity test that calls its tool", () => {
    for (const c of SHARED) {
      const file = join(import.meta.dir, c.parity);
      expect([c.mcp, existsSync(file)]).toEqual([c.mcp, true]);
      expect([c.mcp, readFileSync(file, "utf8").includes(`"${c.mcp}"`)]).toEqual([c.mcp, true]);
    }
  });
});
