import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import type { GrepWorkerHandle } from "../../src/vault/grepProtocol.ts";
import type { PathOpHooks } from "../../src/vault/hooks.ts";
import type { McpFixture } from "../mcp/helpers.ts";
import { inProcessGrep, permissionDenied } from "../vault/helpers.ts";
import { makeParityFixture } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

const SCOPE = "scopezz";
const ACCEPT = "application/json, text/event-stream";
const FIXED = "internal server error";

const isDir = (abs: string): boolean => existsSync(abs) && lstatSync(abs).isDirectory();
const isFile = (abs: string): boolean => existsSync(abs) && lstatSync(abs).isFile();

type OpName =
  | "read"
  | "resource read"
  | "write"
  | "patch"
  | "append"
  | "mkdir"
  | "list"
  | "tags"
  | "grep"
  | "search"
  | "copy from"
  | "copy onto"
  | "move from"
  | "move onto"
  | "delete";

type Outcome =
  | { readonly kind: "denied"; readonly hook: string }
  | { readonly kind: "skipped"; readonly hook: string }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "unread" };

const denied = (hook: string): Outcome => ({ kind: "denied", hook });
const skipped = (hook: string): Outcome => ({ kind: "skipped", hook });
const refused = (code: string): Outcome => ({ kind: "refused", code });
const UNREAD: Outcome = { kind: "unread" };

interface Target {
  readonly label: string;
  readonly path: string;
  readonly holds: (root: string) => boolean;
  readonly expect?: Readonly<Record<OpName, Outcome>>;
}

const TARGETS: readonly Target[] = [
  {
    label: "a folder",
    path: "dir",
    holds: (root) => isDir(join(root, "dir")) && isFile(join(root, "dir", "inner.md")),
  },
  {
    label: "a file used as a parent",
    path: "f.md/x.md",
    holds: (root) => isFile(join(root, "f.md")),
  },
  {
    label: "a missing path",
    path: "missing/x.md",
    holds: (root) => !existsSync(join(root, "missing")),
  },
  {
    label: "a 300-byte name",
    path: `${"n".repeat(297)}.md`,
    holds: (root) => !existsSync(join(root, `${"n".repeat(297)}.md`)),
  },
  {
    label: "an unreadable file",
    path: "locked.md",
    holds: (root) => isFile(join(root, "locked.md")),
    expect: {
      read: denied("read"),
      "resource read": denied("read"),
      write: denied("step:write.rename"),
      patch: denied("step:write.read"),
      append: denied("step:write.read"),
      mkdir: refused("invalid_path"),
      list: skipped("listRead"),
      tags: UNREAD,
      grep: skipped("grepRead"),
      search: UNREAD,
      "copy from": denied("step:copy.read"),
      "copy onto": refused("already_exists"),
      "move from": denied("readDir"),
      "move onto": refused("already_exists"),
      delete: denied("step:delete.remove"),
    },
  },
  {
    label: "a file in an unreadable folder",
    path: "lockeddir/x.md",
    holds: (root) => isFile(join(root, "lockeddir", "x.md")),
    expect: {
      read: denied("read"),
      "resource read": denied("read"),
      write: denied("step:write.openTmp"),
      patch: denied("step:write.read"),
      append: denied("step:write.read"),
      mkdir: refused("invalid_path"),
      list: skipped("readDir"),
      tags: UNREAD,
      grep: skipped("grepReadDir"),
      search: UNREAD,
      "copy from": denied("step:copy.read"),
      "copy onto": refused("already_exists"),
      "move from": denied("readDir"),
      "move onto": refused("already_exists"),
      delete: denied("step:delete.remove"),
    },
  },
  {
    label: "an unreadable folder",
    path: "lockeddir",
    holds: (root) => isDir(join(root, "lockeddir")),
    expect: {
      read: denied("read"),
      "resource read": refused("not_found"),
      write: refused("invalid_path"),
      patch: refused("invalid_path"),
      append: refused("invalid_path"),
      mkdir: UNREAD,
      list: skipped("readDir"),
      tags: UNREAD,
      grep: skipped("grepReadDir"),
      search: UNREAD,
      "copy from": refused("invalid_path"),
      "copy onto": refused("already_exists"),
      "move from": denied("readDir"),
      "move onto": refused("already_exists"),
      delete: refused("folder_not_empty"),
    },
  },
];

const LOCKED = /(^|\/)(locked\.md|lockeddir)(\/|$)/;

interface Lock {
  armed: boolean;
  readonly denied: string[];
  readonly hooks: PathOpHooks;
  readonly spawnGrepWorker: () => GrepWorkerHandle;
}

function lock(): Lock {
  const deny = async (hook: string, path: string, syscall?: string): Promise<void> => {
    if (!state.armed || !LOCKED.test(path)) return;
    state.denied.push(hook);
    throw permissionDenied(path, syscall);
  };
  const state: Lock = {
    armed: false,
    denied: [],
    hooks: {
      beforeRead: (p) => deny("read", p),
      beforeListRead: (p) => deny("listRead", p),
      beforeReadDir: (p) => deny("readDir", p, "scandir"),
      beforeStep: async (site, paths) => {
        for (const p of paths) await deny(`step:${site}`, p);
      },
    },
    spawnGrepWorker: inProcessGrep({
      beforeRead: (p) => deny("grepRead", p),
      beforeReadDir: (p) => deny("grepReadDir", p, "scandir"),
    }),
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

interface Answer {
  readonly status: number;
  readonly failed: boolean;
  readonly serverFault: boolean;
  readonly code: string | undefined;
  readonly message: string | undefined;
  readonly requestId: unknown;
  readonly text: string;
}

interface Operation {
  readonly name: OpName;
  readonly adapter: string;
  readonly call: () => Promise<Answer>;
}

interface Seen {
  readonly where: string;
  readonly answer: Answer;
  readonly hooks: readonly string[];
  readonly expected: Outcome | undefined;
}

async function runEach(
  root: string,
  target: Target,
  locked: Lock,
  ops: readonly Operation[],
): Promise<Seen[]> {
  const seen: Seen[] = [];
  for (const op of ops) {
    const where = `${op.adapter} ${op.name} on ${target.label}`;
    locked.armed = false;
    layout(root);
    expect({ where, holds: target.holds(root) && isFile(join(root, "src.md")) }).toEqual({
      where,
      holds: true,
    });
    locked.armed = target.expect !== undefined;
    locked.denied.length = 0;
    const answer = await op.call();
    locked.armed = false;
    seen.push({ where, answer, hooks: [...locked.denied], expected: target.expect?.[op.name] });
  }
  return seen;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function rest(app: Hono, method: string, url: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(url, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const error = res.status >= 400 ? parseRestError(text) : undefined;
  return {
    status: res.status,
    failed: res.status >= 400,
    serverFault: res.status >= 500,
    code: error?.code,
    message: error?.message,
    requestId: error?.details?.requestId,
    text,
  };
}

function parseRestError(
  text: string,
): { code: string; message: string; details?: { requestId?: unknown } } | undefined {
  return (JSON.parse(text) as { error?: { code: string; message: string } }).error;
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
  const payload = failed
    ? (JSON.parse(result?.content[0]?.text ?? "{}") as { code?: string; message?: string })
    : {};
  return {
    status: r.status,
    failed,
    serverFault:
      r.status >= 500 ||
      result === undefined ||
      payload.code === "internal" ||
      payload.code === "embedder_failed",
    code: payload.code,
    message: payload.message,
    requestId: undefined,
    text: r.text,
  };
}

async function mcpResource(app: Hono, url: string, sid: string, path: string): Promise<Answer> {
  const r = await rpc(app, url, sid, "resources/read", { uri: `obvault://v/${path}` });
  const body = JSON.parse(r.text) as {
    error?: { code: number; message: string; data?: { code?: string } };
  };
  const error = body.error;
  return {
    status: r.status,
    failed: error !== undefined,
    serverFault: r.status >= 500 || error?.code === -32603,
    code: error === undefined ? undefined : (error.data?.code ?? String(error.code)),
    message: error?.message,
    requestId: undefined,
    text: r.text,
  };
}

function restOperations(app: Hono, p: string): Operation[] {
  const file = `/v1/vaults/v/files/${encodePath(p)}`;
  const paths = `/v1/vaults/v/paths/${encodePath(p)}`;
  const query = `prefix=${encodeURIComponent(p)}`;
  const op = (name: OpName, call: () => Promise<Answer>): Operation => ({
    name,
    adapter: "REST",
    call,
  });
  return [
    op("read", () => rest(app, "GET", file)),
    op("write", () => rest(app, "PUT", file, { content: "x" })),
    op("patch", () => rest(app, "PATCH", file, { edits: [{ old: "a", new: "b" }] })),
    op("append", () => rest(app, "POST", `${file}:append`, { content: "x" })),
    op("mkdir", () => rest(app, "PUT", `/v1/vaults/v/folders/${encodePath(p)}`)),
    op("list", () => rest(app, "GET", `/v1/vaults/v/paths?${query}`)),
    op("tags", () => rest(app, "GET", `/v1/vaults/v/tags?${query}`)),
    op("grep", () => rest(app, "POST", "/v1/vaults/v/grep", { pattern: "x", prefix: p })),
    op("search", () =>
      rest(app, "POST", "/v1/vaults/v/search", { query: "x", filter: { pathPrefix: p } }),
    ),
    op("copy from", () => rest(app, "POST", `${paths}:copy`, { destination: "copied.md" })),
    op("copy onto", () => rest(app, "POST", "/v1/vaults/v/paths/src.md:copy", { destination: p })),
    op("move from", () => rest(app, "POST", `${paths}:move`, { destination: "moved/p" })),
    op("move onto", () => rest(app, "POST", "/v1/vaults/v/paths/src.md:move", { destination: p })),
    op("delete", () => rest(app, "DELETE", paths)),
  ];
}

function mcpOperations(app: Hono, url: string, sid: string, p: string): Operation[] {
  const tool =
    (name: string, args: Record<string, unknown>): (() => Promise<Answer>) =>
    () =>
      mcpTool(app, url, sid, name, args);
  const op = (name: OpName, call: () => Promise<Answer>): Operation => ({
    name,
    adapter: url === "/mcp" ? "MCP" : "scoped MCP",
    call,
  });
  return [
    op("read", tool("read_file", { path: p })),
    op("resource read", () => mcpResource(app, url, sid, p)),
    op("write", tool("write_file", { path: p, content: "x" })),
    op("patch", tool("patch_file", { path: p, edits: [{ old: "a", new: "b" }] })),
    op("append", tool("append_file", { path: p, content: "x" })),
    op("mkdir", tool("create_folder", { path: p })),
    op("list", tool("list", { prefix: p })),
    op("tags", tool("list_tags", { prefix: p })),
    op("grep", tool("grep", { pattern: "x", prefix: p })),
    op("search", tool("search", { query: "x", filter: { pathPrefix: p } })),
    op("copy from", tool("copy", { path: p, destination: "copied.md" })),
    op("copy onto", tool("copy", { path: "src.md", destination: p })),
    op("move from", tool("move", { path: p, destination: "moved/p" })),
    op("move onto", tool("move", { path: "src.md", destination: p })),
    op("delete", tool("delete", { path: p })),
  ];
}

function outcomeOf(s: Seen): Outcome | { kind: "unexpected"; detail: unknown } {
  const a = s.answer;
  const expected = s.expected;
  if (expected?.kind === "denied" || expected?.kind === "skipped") {
    const hook = s.hooks.includes(expected.hook) ? expected.hook : `none of ${s.hooks}`;
    if (expected.kind === "skipped") return a.failed ? fault(a) : skipped(hook);
    const rest = s.where.startsWith("REST");
    const fixed =
      a.serverFault &&
      a.code === (s.where.includes("resource read") ? "-32603" : "internal") &&
      (a.message ?? "").endsWith(FIXED) &&
      (rest ? a.status === 500 && typeof a.requestId === "string" : true);
    return fixed ? denied(hook) : fault(a);
  }
  if (s.hooks.length > 0) return { kind: "unexpected", detail: s.hooks };
  if (!a.failed) return UNREAD;
  return a.serverFault ? fault(a) : refused(a.code ?? "");
}

function fault(a: Answer): { kind: "unexpected"; detail: unknown } {
  return { kind: "unexpected", detail: a.text.slice(0, 300) };
}

function check(fx: McpFixture, seen: readonly Seen[], hidden: string[]): void {
  for (const s of seen) {
    const where = s.where;
    if (s.expected === undefined) {
      expect({ where, serverFault: s.answer.serverFault }).toEqual({ where, serverFault: false });
    } else {
      expect({ where, outcome: outcomeOf(s) }).toEqual({ where, outcome: s.expected });
    }
    for (const secret of [fx.dataDir, ...hidden]) {
      expect({ where, leaks: s.answer.text.includes(secret) }).toEqual({ where, leaks: false });
    }
  }
}

async function lockedFixture(label: string): Promise<{ fx: McpFixture; locked: Lock }> {
  const locked = lock();
  const fx = await makeParityFixture({
    label,
    hooks: locked.hooks,
    spawnGrepWorker: locked.spawnGrepWorker,
  });
  cleanup.push(fx.stop);
  return { fx, locked };
}

test("no client mistake is a 5xx, every unreadable entry meets its denial, REST and MCP", async () => {
  const { fx, locked } = await lockedFixture("p-error-contract");
  for (const target of TARGETS) {
    const sid = await openSession(fx.app, "/mcp");
    const restOps = restOperations(fx.app, target.path);
    check(fx, await runEach(fx.vaultRoot, target, locked, restOps), []);
    const mcpOps = mcpOperations(fx.app, "/mcp", sid, target.path);
    check(fx, await runEach(fx.vaultRoot, target, locked, mcpOps), []);
  }
});

test("a scoped session meets the same denials and exposes neither data directory nor prefix", async () => {
  const { fx, locked } = await lockedFixture("p-error-contract-scoped");
  const url = `/mcp/v/${SCOPE}`;
  const root = join(fx.vaultRoot, SCOPE);
  for (const target of TARGETS) {
    layout(root);
    const sid = await openSession(fx.app, url);
    const ops = mcpOperations(fx.app, url, sid, target.path);
    check(fx, await runEach(root, target, locked, ops), [SCOPE]);
  }
});
