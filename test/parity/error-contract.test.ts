import { afterEach, expect, test } from "bun:test";
import {
  constants,
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { McpFixture } from "../mcp/helpers.ts";
import { makeParityFixture } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const SCOPE = "scopezz";
const ACCEPT = "application/json, text/event-stream";
const RUNS_AS_ROOT = process.getuid?.() === 0;

interface Target {
  readonly label: string;
  readonly path: string;
  readonly clientMistake: boolean;
}

const TARGETS: readonly Target[] = [
  { label: "a folder", path: "dir", clientMistake: true },
  { label: "a file used as a parent", path: "f.md/x.md", clientMistake: true },
  { label: "a missing path", path: "missing/x.md", clientMistake: true },
  { label: "a 300-byte name", path: `${"n".repeat(297)}.md`, clientMistake: true },
  ...(RUNS_AS_ROOT
    ? []
    : [
        { label: "an unreadable file", path: "locked.md", clientMistake: false },
        { label: "an unreadable folder", path: "lockeddir/x.md", clientMistake: false },
        { label: "an unreadable folder itself", path: "lockeddir", clientMistake: false },
      ]),
];

function layout(root: string, target: Target): () => void {
  clear(root);
  mkdirSync(join(root, "dir"), { recursive: true });
  writeFileSync(join(root, "dir", "inner.md"), "inner\n");
  writeFileSync(join(root, "f.md"), "file\n");
  writeFileSync(join(root, "src.md"), "source\n");
  writeFileSync(join(root, "locked.md"), "locked\n");
  mkdirSync(join(root, "lockeddir"));
  writeFileSync(join(root, "lockeddir", "x.md"), "hidden\n");
  if (!target.clientMistake) {
    chmodSync(join(root, "locked.md"), 0o000);
    chmodSync(join(root, "lockeddir"), 0o000);
    expect(() => accessSync(join(root, "locked.md"), constants.R_OK)).toThrow();
    expect(() => readdirSync(join(root, "lockeddir"))).toThrow();
  }
  return () => clear(root);
}

function relaxTree(abs: string): void {
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) return;
  if (!st.isDirectory()) {
    chmodSync(abs, 0o644);
    return;
  }
  chmodSync(abs, 0o755);
  for (const name of readdirSync(abs)) relaxTree(join(abs, name));
}

function clear(root: string): void {
  if (existsSync(root)) {
    relaxTree(root);
    rmSync(root, { recursive: true, force: true });
  }
  mkdirSync(root, { recursive: true });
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

async function restOperations(app: Hono, p: string): Promise<Answer[]> {
  const file = `/v1/vaults/v/files/${encodePath(p)}`;
  const paths = `/v1/vaults/v/paths/${encodePath(p)}`;
  const query = `prefix=${encodeURIComponent(p)}`;
  return [
    await rest(app, "GET file", "GET", file),
    await rest(app, "PUT file", "PUT", file, { content: "x" }),
    await rest(app, "PATCH file", "PATCH", file, { edits: [{ old: "a", new: "b" }] }),
    await rest(app, ":append", "POST", `${file}:append`, { content: "x" }),
    await rest(app, "PUT folder", "PUT", `/v1/vaults/v/folders/${encodePath(p)}`),
    await rest(app, "GET paths", "GET", `/v1/vaults/v/paths?${query}`),
    await rest(app, "GET tags", "GET", `/v1/vaults/v/tags?${query}`),
    await rest(app, "grep", "POST", "/v1/vaults/v/grep", { pattern: "x", prefix: p }),
    await rest(app, "search", "POST", "/v1/vaults/v/search", {
      query: "x",
      filter: { pathPrefix: p },
    }),
    await rest(app, ":copy from", "POST", `${paths}:copy`, { destination: "copied.md" }),
    await rest(app, ":copy onto", "POST", "/v1/vaults/v/paths/src.md:copy", { destination: p }),
    await rest(app, ":move from", "POST", `${paths}:move`, { destination: "moved/p" }),
    await rest(app, ":move onto", "POST", "/v1/vaults/v/paths/src.md:move", { destination: p }),
    await rest(app, "DELETE", "DELETE", paths),
  ];
}

async function mcpOperations(app: Hono, url: string, sid: string, p: string): Promise<Answer[]> {
  const tool = (name: string, args: Record<string, unknown>): Promise<Answer> =>
    mcpTool(app, url, sid, name, args);
  return [
    await tool("read_file", { path: p }),
    await mcpResource(app, url, sid, p),
    await tool("write_file", { path: p, content: "x" }),
    await tool("patch_file", { path: p, edits: [{ old: "a", new: "b" }] }),
    await tool("append_file", { path: p, content: "x" }),
    await tool("create_folder", { path: p }),
    await tool("list", { prefix: p }),
    await tool("list_tags", { prefix: p }),
    await tool("grep", { pattern: "x", prefix: p }),
    await tool("search", { query: "x", filter: { pathPrefix: p } }),
    await tool("copy", { path: p, destination: "copied.md" }),
    await tool("copy", { path: "src.md", destination: p }),
    await tool("move", { path: p, destination: "moved/p" }),
    await tool("move", { path: "src.md", destination: p }),
    await tool("delete", { path: p }),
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
  const fx = await makeParityFixture({ label: "p-error-contract" });
  cleanup.push(fx.stop);
  for (const target of TARGETS) {
    const restore = layout(fx.vaultRoot, target);
    cleanup.push(restore);
    const sid = await openSession(fx.app, "/mcp");
    check(fx, target, await restOperations(fx.app, target.path), []);
    check(fx, target, await mcpOperations(fx.app, "/mcp", sid, target.path), []);
    restore();
  }
});

test("a scoped session exposes neither the data directory nor its scope prefix", async () => {
  const fx = await makeParityFixture({ label: "p-error-contract-scoped" });
  cleanup.push(fx.stop);
  const url = `/mcp/v/${SCOPE}`;
  for (const target of TARGETS) {
    const restore = layout(join(fx.vaultRoot, SCOPE), target);
    cleanup.push(restore);
    const sid = await openSession(fx.app, url);
    check(fx, target, await mcpOperations(fx.app, url, sid, target.path), [SCOPE]);
    restore();
  }
});
