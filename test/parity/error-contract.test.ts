import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { PathOpHooks } from "../../src/vault/files.ts";
import type { McpFixture } from "../mcp/helpers.ts";
import { permissionDenied } from "../vault/helpers.ts";
import { makeParityFixture } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const SCOPE = "scopezz";
const ACCEPT = "application/json, text/event-stream";

interface Target {
  readonly label: string;
  readonly path: string;
  readonly clientMistake: boolean;
  readonly holds: (root: string) => boolean;
}

const isDir = (abs: string): boolean => existsSync(abs) && lstatSync(abs).isDirectory();
const isFile = (abs: string): boolean => existsSync(abs) && lstatSync(abs).isFile();

const TARGETS: readonly Target[] = [
  {
    label: "a folder",
    path: "dir",
    clientMistake: true,
    holds: (root) => isDir(join(root, "dir")) && isFile(join(root, "dir", "inner.md")),
  },
  {
    label: "a file used as a parent",
    path: "f.md/x.md",
    clientMistake: true,
    holds: (root) => isFile(join(root, "f.md")),
  },
  {
    label: "a missing path",
    path: "missing/x.md",
    clientMistake: true,
    holds: (root) => !existsSync(join(root, "missing")),
  },
  {
    label: "a 300-byte name",
    path: `${"n".repeat(297)}.md`,
    clientMistake: true,
    holds: (root) => !existsSync(join(root, `${"n".repeat(297)}.md`)),
  },
  {
    label: "an unreadable file",
    path: "locked.md",
    clientMistake: false,
    holds: (root) => isFile(join(root, "locked.md")),
  },
  {
    label: "an unreadable folder",
    path: "lockeddir/x.md",
    clientMistake: false,
    holds: (root) => isFile(join(root, "lockeddir", "x.md")),
  },
  {
    label: "an unreadable folder itself",
    path: "lockeddir",
    clientMistake: false,
    holds: (root) => isDir(join(root, "lockeddir")),
  },
];

const LOCKED = /(^|\/)(locked\.md|lockeddir)(\/|$)/;

interface Lock {
  armed: boolean;
  readonly hooks: PathOpHooks;
}

function lock(): Lock {
  const state: Lock = {
    armed: false,
    hooks: {
      beforeStep: async (_site, paths) => {
        const hit = paths.find((p) => LOCKED.test(p));
        if (state.armed && hit !== undefined) throw permissionDenied(hit);
      },
      beforeListRead: async (p) => {
        if (state.armed && LOCKED.test(p)) throw permissionDenied(p);
      },
      beforeReadDir: async (p) => {
        if (state.armed && LOCKED.test(p)) throw permissionDenied(p, "scandir");
      },
    },
  };
  return state;
}

function layout(root: string): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "dir"), { recursive: true });
  writeFileSync(join(root, "dir", "inner.md"), "inner\n");
  writeFileSync(join(root, "f.md"), "file\n");
  writeFileSync(join(root, "src.md"), "source\n");
  writeFileSync(join(root, "locked.md"), "locked\n");
  mkdirSync(join(root, "lockeddir"));
  writeFileSync(join(root, "lockeddir", "x.md"), "hidden\n");
}

type Operation = () => Promise<Answer>;

async function runEach(
  root: string,
  target: Target,
  locked: Lock,
  ops: readonly Operation[],
): Promise<Answer[]> {
  const answers: Answer[] = [];
  for (const op of ops) {
    locked.armed = false;
    layout(root);
    expect({
      target: target.label,
      holds: target.holds(root) && isFile(join(root, "src.md")),
    }).toEqual({
      target: target.label,
      holds: true,
    });
    locked.armed = !target.clientMistake;
    answers.push(await op());
  }
  locked.armed = false;
  return answers;
}

interface Answer {
  readonly op: string;
  readonly failed: boolean;
  readonly serverFault: boolean;
  readonly text: string;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function rest(
  app: Hono,
  op: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<Answer> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(url, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { op: `REST ${op}`, failed: res.status >= 400, serverFault: res.status >= 500, text };
}

let rpcId = 1;

async function rpc(app: Hono, url: string, sid: string, method: string, params: unknown) {
  const res = await app.request(url, {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json", "mcp-session-id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
  });
  return { status: res.status, text: await res.text() };
}

async function openSession(app: Hono, url: string): Promise<string> {
  const init = await app.request(url, {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "contract", version: "0" },
      },
    }),
  });
  expect(init.status).toBe(200);
  const sid = init.headers.get("mcp-session-id") ?? "";
  await app.request(url, {
    method: "POST",
    headers: { accept: ACCEPT, "content-type": "application/json", "mcp-session-id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  return sid;
}

async function mcpTool(
  app: Hono,
  url: string,
  sid: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> {
  const r = await rpc(app, url, sid, "tools/call", { name, arguments: { vault: "v", ...args } });
  const body = JSON.parse(r.text) as {
    result?: { isError?: boolean; content: { text: string }[] };
  };
  const result = body.result;
  const failed = result?.isError === true;
  const code = failed ? (JSON.parse(result?.content[0]?.text ?? "{}") as { code?: string }) : {};
  const serverFault =
    r.status >= 500 ||
    result === undefined ||
    code.code === "internal" ||
    code.code === "embedder_failed";
  return { op: `MCP ${name}`, failed, serverFault, text: r.text };
}

async function mcpResource(app: Hono, url: string, sid: string, path: string): Promise<Answer> {
  const r = await rpc(app, url, sid, "resources/read", { uri: `obvault://v/${path}` });
  const body = JSON.parse(r.text) as { error?: { code: number } };
  return {
    op: "MCP resources/read",
    failed: body.error !== undefined,
    serverFault: r.status >= 500 || body.error?.code === -32603,
    text: r.text,
  };
}

function restOperations(app: Hono, p: string): Operation[] {
  const file = `/v1/vaults/v/files/${encodePath(p)}`;
  const paths = `/v1/vaults/v/paths/${encodePath(p)}`;
  const query = `prefix=${encodeURIComponent(p)}`;
  return [
    () => rest(app, "GET file", "GET", file),
    () => rest(app, "PUT file", "PUT", file, { content: "x" }),
    () => rest(app, "PATCH file", "PATCH", file, { edits: [{ old: "a", new: "b" }] }),
    () => rest(app, ":append", "POST", `${file}:append`, { content: "x" }),
    () => rest(app, "PUT folder", "PUT", `/v1/vaults/v/folders/${encodePath(p)}`),
    () => rest(app, "GET paths", "GET", `/v1/vaults/v/paths?${query}`),
    () => rest(app, "GET tags", "GET", `/v1/vaults/v/tags?${query}`),
    () => rest(app, "grep", "POST", "/v1/vaults/v/grep", { pattern: "x", prefix: p }),
    () =>
      rest(app, "search", "POST", "/v1/vaults/v/search", {
        query: "x",
        filter: { pathPrefix: p },
      }),
    () => rest(app, ":copy from", "POST", `${paths}:copy`, { destination: "copied.md" }),
    () => rest(app, ":copy onto", "POST", "/v1/vaults/v/paths/src.md:copy", { destination: p }),
    () => rest(app, ":move from", "POST", `${paths}:move`, { destination: "moved/p" }),
    () => rest(app, ":move onto", "POST", "/v1/vaults/v/paths/src.md:move", { destination: p }),
    () => rest(app, "DELETE", "DELETE", paths),
  ];
}

function mcpOperations(app: Hono, url: string, sid: string, p: string): Operation[] {
  const tool = (name: string, args: Record<string, unknown>): Promise<Answer> =>
    mcpTool(app, url, sid, name, args);
  return [
    () => tool("read_file", { path: p }),
    () => mcpResource(app, url, sid, p),
    () => tool("write_file", { path: p, content: "x" }),
    () => tool("patch_file", { path: p, edits: [{ old: "a", new: "b" }] }),
    () => tool("append_file", { path: p, content: "x" }),
    () => tool("create_folder", { path: p }),
    () => tool("list", { prefix: p }),
    () => tool("list_tags", { prefix: p }),
    () => tool("grep", { pattern: "x", prefix: p }),
    () => tool("search", { query: "x", filter: { pathPrefix: p } }),
    () => tool("copy", { path: p, destination: "copied.md" }),
    () => tool("copy", { path: "src.md", destination: p }),
    () => tool("move", { path: p, destination: "moved/p" }),
    () => tool("move", { path: "src.md", destination: p }),
    () => tool("delete", { path: p }),
  ];
}

function check(fx: McpFixture, target: Target, answers: readonly Answer[], hidden: string[]): void {
  for (const a of answers) {
    const where = `${a.op} on ${target.label}`;
    if (target.clientMistake)
      expect({ where, serverFault: a.serverFault }).toEqual({ where, serverFault: false });
    for (const secret of [fx.dataDir, ...hidden]) {
      expect({ where, leaks: a.text.includes(secret) }).toEqual({ where, leaks: false });
    }
  }
}

test("no client mistake is a 5xx and no error exposes the data directory, REST and MCP", async () => {
  const locked = lock();
  const fx = await makeParityFixture({ label: "p-error-contract", hooks: locked.hooks });
  cleanup.push(fx.stop);
  for (const target of TARGETS) {
    const sid = await openSession(fx.app, "/mcp");
    const restOps = restOperations(fx.app, target.path);
    check(fx, target, await runEach(fx.vaultRoot, target, locked, restOps), []);
    const mcpOps = mcpOperations(fx.app, "/mcp", sid, target.path);
    check(fx, target, await runEach(fx.vaultRoot, target, locked, mcpOps), []);
  }
});

test("a scoped session exposes neither the data directory nor its scope prefix", async () => {
  const locked = lock();
  const fx = await makeParityFixture({ label: "p-error-contract-scoped", hooks: locked.hooks });
  cleanup.push(fx.stop);
  const url = `/mcp/v/${SCOPE}`;
  const root = join(fx.vaultRoot, SCOPE);
  for (const target of TARGETS) {
    layout(root);
    const sid = await openSession(fx.app, url);
    const ops = mcpOperations(fx.app, url, sid, target.path);
    check(fx, target, await runEach(root, target, locked, ops), [SCOPE]);
  }
});
