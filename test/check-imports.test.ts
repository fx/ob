import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkImports } from "./check-imports.ts";
import { tempDir } from "./helpers/tmp.ts";

const SCRIPT = resolve(import.meta.dir, "check-imports.ts");

const TREE: Record<string, string> = {
  "src/errors.ts": "export const e = 1;\n",
  "src/log.ts": "export const l = 1;\n",
  "src/frontmatter.ts": "export const f = 1;\n",
  "src/http/index.ts": "export const h = 1;\n",
  "src/http/routes/grep.ts": "export const g = 1;\n",
  "src/mcp/index.ts": "export const m = 1;\n",
  "src/mcp/tool.ts": "export const t = 1;\n",
  "src/mcp/tools/grep.ts": "export const g = 1;\n",
  "src/vault/files.ts": "export const v = 1;\n",
  "src/vault/grepWorker.ts": "export const w = 1;\n",
  "src/schemas/index.ts": "export const s = 1;\n",
  "src/schemas/files.ts": "export const s = 1;\n",
  "src/config/index.ts": "export const c = 1;\n",
};

function tree(): string {
  const root = tempDir("check-imports");
  for (const [rel, text] of Object.entries(TREE)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  symlinkSync(join(root, "src", "mcp"), join(root, "src", "vault", "linked"));
  return root;
}

const ROOT = tree();

function check(file: string, source: string): string[] {
  return checkImports(ROOT, file, source).map((v) => `${v.line}:${v.column} ${v.message}`);
}

const CORE = "the core never imports an adapter";
const LEAF = "imports nothing from";
const MCP = "src/mcp/ never imports http/";
const ZOD = "src/mcp/tools/ never imports zod";
const FRONTMATTER = "is used only in src/frontmatter.ts";
const LITERAL = "must be a plain string literal";
const STATIC = "cannot be resolved statically";
const WORKER = "a worker in src/ is started from a URL";
const VAULT = "src/vault/move.ts";
const TOOL = "src/mcp/tools/move.ts";

const REJECTED: readonly (readonly [string, string, string, string])[] = [
  ["folder root", VAULT, 'import { m } from "../mcp";', CORE],
  ["folder root with slash", VAULT, 'import { m } from "../mcp/";', CORE],
  ["index without extension", VAULT, 'import { m } from "../mcp/index";', CORE],
  ["index file", VAULT, 'import { m } from "../mcp/index.ts";', CORE],
  ["dotted prefix", VAULT, 'import { g } from "./../http/routes";', CORE],
  ["path through src", VAULT, 'import { h } from "../../src/http";', CORE],
  ["empty segment", VAULT, 'import { m } from "..//mcp";', STATIC],
  ["hex escape", VAULT, 'import { m } from "\\x2e\\x2e/mcp/index.ts";', CORE],
  ["unicode escape", VAULT, 'import { h } from "\\u002e\\u002e/http";', CORE],
  ["absolute path", VAULT, 'import { m } from "/repo/src/mcp/index.ts";', STATIC],
  ["absolute import type", VAULT, 'export type M = import("/repo/src/mcp/index.ts").M;', STATIC],
  ["file URL", VAULT, 'import { m } from "file:///repo/src/mcp/index.ts";', STATIC],
  ["backslash import", VAULT, 'import { m } from "..\\\\mcp\\\\index.ts";', STATIC],
  ["export star", VAULT, 'export * from "../mcp/index.ts";', CORE],
  ["export named", VAULT, 'export { h } from "../http";', CORE],
  ["import type", VAULT, 'import type { M } from "../mcp/index.ts";\nexport type N = M;', CORE],
  ["import() type", VAULT, 'export type M = import("../mcp/index.ts").M;', CORE],
  ["import() call", VAULT, 'export const m = await import("../mcp/index.ts");', CORE],
  ["import() template", VAULT, "export const m = await import(`../mcp/index.ts`);", LITERAL],
  [
    "import() template with a value",
    VAULT,
    'const p = "mcp";\nexport const m = await import(`../${p}/index.ts`);',
    LITERAL,
  ],
  [
    "import() of a variable",
    VAULT,
    'const p = "../mcp/index.ts";\nexport const m = await import(p);',
    LITERAL,
  ],
  ["import equals require", VAULT, 'import m = require("../mcp");\nexport const n = m;', CORE],
  ["require", VAULT, 'export const m = require("../mcp/index.ts");', CORE],
  ["import.meta.resolve", VAULT, 'export const m = import.meta.resolve("../mcp/index.ts");', CORE],
  ["module URL", VAULT, 'export const u = new URL("../mcp/index.ts", import.meta.url);', CORE],
  ["module URL to a folder", VAULT, 'export const u = new URL("../http", import.meta.url);', CORE],
  [
    "module URL with backslashes",
    VAULT,
    'export const u = new URL("./..\\\\http\\\\index.ts", import.meta.url);',
    STATIC,
  ],
  [
    "module URL percent-encoded",
    VAULT,
    'export const u = new URL("./%2e%2e/http/index.ts", import.meta.url);',
    STATIC,
  ],
  [
    "module URL template",
    VAULT,
    "export const u = new URL(`../mcp/index.ts`, import.meta.url);",
    LITERAL,
  ],
  ["worker from a string", VAULT, 'export const w = new Worker("./grepWorker.ts");', WORKER],
  ["symlinked folder", VAULT, 'import { m } from "./linked/index.ts";', CORE],
  ["mcp importing http", "src/mcp/index.ts", 'import { h } from "../http/index.ts";', MCP],
  ["tool importing http root", TOOL, 'import { h } from "../../http";', MCP],
  ["schemas importing a folder", "src/schemas/move.ts", 'import { v } from "../vault";', LEAF],
  [
    "schemas importing a file in a folder",
    "src/schemas/move.ts",
    'import { c } from "../config/index.ts";',
    LEAF,
  ],
  ["config importing a folder", "src/config/move.ts", 'import { s } from "../schemas";', LEAF],
  ["errors importing a folder", "src/errors.ts", 'import { v } from "./vault";', LEAF],
  [
    "errors importing a file in a folder",
    "src/errors.ts",
    'import { v } from "./vault/files.ts";',
    LEAF,
  ],
  ["tool importing zod", TOOL, 'import { z } from "zod";', ZOD],
  ["tool importing a zod subpath", TOOL, 'import { z } from "zod/v4";', ZOD],
  ["tool importing a deeper zod subpath", TOOL, 'import { z } from "zod/v4/core";', ZOD],
  ["tool zod import() type", TOOL, 'export type S = import("zod/v4").ZodString;', ZOD],
  ["core importing gray-matter", VAULT, 'import matter from "gray-matter";', FRONTMATTER],
  [
    "core importing a js-yaml subpath",
    VAULT,
    'import y from "js-yaml/lib/loader.js";',
    FRONTMATTER,
  ],
  ["js-yaml import() type", VAULT, 'export type L = typeof import("js-yaml").load;', FRONTMATTER],
  ["test importing js-yaml", "test/move.test.ts", 'import y from "js-yaml";', FRONTMATTER],
];

const ALLOWED: readonly (readonly [string, string, string])[] = [
  ["root file", VAULT, 'import { e } from "../errors.ts";'],
  ["own folder", VAULT, 'import { v } from "./files.ts";'],
  ["escaped own folder", VAULT, 'import { v } from "\\x2e/files.ts";'],
  ["shared schemas", VAULT, 'import { s } from "../schemas/index.ts";'],
  ["node builtin", VAULT, 'import { promises } from "node:fs";'],
  ["package", VAULT, 'import { z } from "zod";'],
  ["builtin import() type", VAULT, 'export type S = import("node:fs").Stats;'],
  [
    "module URL in its own folder",
    VAULT,
    'export const u = new URL("./grepWorker.ts", import.meta.url);',
  ],
  [
    "worker from a URL",
    VAULT,
    'const u = new URL("./grepWorker.ts", import.meta.url);\nexport const w = new Worker(u);',
  ],
  ["URL that is no module", VAULT, 'export const u = new URL("https://example.invalid/x");'],
  ["http importing mcp", "src/http/index.ts", 'import { m } from "../mcp/index.ts";'],
  ["mcp importing the core", "src/mcp/index.ts", 'import { v } from "../vault/files.ts";'],
  ["tool importing schemas", TOOL, 'import { s } from "../../schemas/index.ts";'],
  ["tool importing its folder", TOOL, 'import { t } from "../tool.ts";'],
  ["schemas importing zod", "src/schemas/move.ts", 'import { z } from "zod/v4";'],
  ["schemas importing a root file", "src/schemas/move.ts", 'import { e } from "../errors.ts";'],
  ["config importing its folder", "src/config/move.ts", 'import { c } from "./index.ts";'],
  ["errors importing a root file", "src/errors.ts", 'import { l } from "./log.ts";'],
  [
    "frontmatter importing gray-matter",
    "src/frontmatter.ts",
    'import matter from "gray-matter";\nimport y from "js-yaml/lib/loader.js";',
  ],
  ["test importing an adapter", "test/move.test.ts", 'import { m } from "../src/mcp/index.ts";'],
  [
    "test import() of a variable",
    "test/move.test.ts",
    'const p = "../src/mcp/index.ts";\nexport const m = await import(p);',
  ],
];

describe("check-imports rejects every spelling that reaches a forbidden module", () => {
  for (const [name, file, source, expected] of REJECTED) {
    test(name, () => {
      const found = check(file, source);
      expect(found).toHaveLength(1);
      expect(found[0]).toContain(expected);
    });
  }
});

describe("check-imports allows what the rules permit", () => {
  for (const [name, file, source] of ALLOWED) {
    test(name, () => {
      expect(check(file, source)).toEqual([]);
    });
  }
});

test("a parse error is reported rather than passed", () => {
  expect(check(VAULT, "import {")[0]).toContain("cannot parse");
});

test("the script checks tracked files under src and test and names the line", () => {
  const root = tempDir("check-imports-repo");
  const files: Record<string, string> = {
    "src/mcp/index.ts": "export const m = 1;\n",
    "src/vault/move.ts": 'import { v } from "./files.ts";\n\nexport const m = v;\n',
    "src/vault/files.ts": "export const v = 1;\n",
    "site/src/vault/x.ts": 'import { m } from "../mcp/index.ts";\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const run = (): { code: number; out: string } => {
    const r = Bun.spawnSync([process.execPath, "--no-env-file", SCRIPT], {
      cwd: root,
      env: { ...process.env, PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}` };
  };
  const git = Bun.spawnSync(["git", "init", "-q"], { cwd: root, env: { PATH: "/usr/bin:/bin" } });
  expect(git.exitCode).toBe(0);
  expect(
    Bun.spawnSync(["git", "add", "-A"], { cwd: root, env: { PATH: "/usr/bin:/bin" } }).exitCode,
  ).toBe(0);
  const clean = run();
  expect(clean.out).toContain("no import against the rules");
  expect(clean.code).toBe(0);
  writeFileSync(join(root, "src/vault/move.ts"), 'export type M = import("../mcp/index.ts").M;\n');
  const dirty = run();
  expect(dirty.out).toContain("src/vault/move.ts:1:17");
  expect(dirty.out).toContain(CORE);
  expect(dirty.code).not.toBe(0);
});
