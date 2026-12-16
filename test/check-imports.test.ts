import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, posix, resolve, win32 } from "node:path";
import { checkImports, isResolvedFile } from "./check-imports.ts";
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
  "src/http/plain/index.ts": "export const p = 1;\n",
  "src/http/routes/index.ts": "export const r = 1;\n",
  "src/vault/index.ts": "export const v = 1;\n",
  "src/vault/pkg/package.json": JSON.stringify({ main: "../../mcp/index.ts" }),
  "src/vault/own/package.json": JSON.stringify({ main: "./own.ts" }),
  "src/vault/own/own.ts": "export const o = 1;\n",
  "src/vault/exported/package.json": JSON.stringify({ exports: { ".": "./entry.ts" } }),
  "src/vault/exported/entry.ts": "export const x = 1;\n",
  "node_modules/zod/v4/index.js": "export const z = 1;\n",
  "node_modules/zod/v4/core/index.js": "export const z = 1;\n",
  "node_modules/js-yaml/index.js": "export const y = 1;\n",
  "node_modules/linked-entry/package.json": JSON.stringify({
    name: "linked-entry",
    exports: { ".": "./index.js" },
  }),
  "node_modules/plain-entry/package.json": JSON.stringify({
    name: "plain-entry",
    exports: { ".": "./index.js" },
  }),
  "node_modules/plain-entry/index.js": "export const p = 1;\n",
  "node_modules/zod/index.js": "export const z = 1;\n",
  "node_modules/js-yaml/lib/loader.js": "export const y = 1;\n",
  "node_modules/.store/gray-matter@4/node_modules/gray-matter/index.js": "export const g = 1;\n",
};

function tree(): string {
  const root = tempDir("check-imports");
  for (const [rel, text] of Object.entries(TREE)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  symlinkSync(join(root, "src", "mcp"), join(root, "src", "vault", "linked"));
  symlinkSync(join(root, "src", "mcp", "index.ts"), join(root, "src", "vault", "alias.ts"));
  mkdirSync(join(root, "src", "vault", "indexed"));
  symlinkSync(
    join(root, "src", "http", "index.ts"),
    join(root, "src", "vault", "indexed", "index.ts"),
  );
  symlinkSync(
    join(root, "node_modules", ".store", "gray-matter@4", "node_modules", "gray-matter"),
    join(root, "node_modules", "gray-matter"),
  );
  symlinkSync(
    join(root, "node_modules", "js-yaml", "lib", "loader.js"),
    join(root, "src", "vault", "yaml.js"),
  );
  for (const name of ["view.tsx", "mod.mts", "com.cts"]) {
    symlinkSync(join(root, "src", "mcp", "index.ts"), join(root, "src", "vault", name));
  }
  symlinkSync(
    join(root, "src", "mcp", "index.ts"),
    join(root, "node_modules", "linked-entry", "index.js"),
  );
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
const WORKER = "a worker in src/ is started from new URL(..., import.meta.url)";
const META = "import.meta in src/ is read only through a static property";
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
  [
    "import.meta resolve by a string key",
    VAULT,
    'export const m = import.meta["resolve"]("../mcp/index.ts");',
    CORE,
  ],
  [
    "import.meta resolve by a template key",
    VAULT,
    'export const m = import.meta[`resolve`]("../mcp/index.ts");',
    CORE,
  ],
  [
    "module URL from import.meta by a string key",
    VAULT,
    'export const u = new URL("../mcp/index.ts", import.meta["url"]);',
    CORE,
  ],
  [
    "module URL from import.meta by a template key",
    VAULT,
    'export const u = new URL("../mcp/index.ts", import.meta[`url`]);',
    CORE,
  ],
  [
    "import.meta by a variable key",
    VAULT,
    'const k = "resolve";\nexport const m = import.meta[k]("../mcp/index.ts");',
    META,
  ],
  [
    "import.meta by a template key with a value",
    VAULT,
    'const k = "solve";\nexport const m = import.meta[`re${k}`]("../mcp/index.ts");',
    META,
  ],
  [
    "import.meta held in a variable",
    VAULT,
    'const meta = import.meta;\nexport const m = meta.resolve("../mcp/index.ts");',
    META,
  ],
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
  ["worker from a parameter", VAULT, "export const spawn = (p: string) => new Worker(p);", WORKER],
  [
    "worker from a concatenation",
    VAULT,
    'const base = "./";\nexport const w = new Worker(base + "grepWorker.ts");',
    WORKER,
  ],
  [
    "worker from a let",
    VAULT,
    'let u = new URL("./grepWorker.ts", import.meta.url).href;\nu = "../mcp/index.ts";\nexport const w = new Worker(u);',
    WORKER,
  ],
  [
    "worker from a shadowed const",
    VAULT,
    'const u = new URL("./grepWorker.ts", import.meta.url).href;\nexport const spawn = (u: string) => new Worker(u);',
    WORKER,
  ],
  ["extensionless symlink to an adapter file", VAULT, 'import { m } from "./alias";', CORE],
  [".js naming a .ts symlink", VAULT, 'import { m } from "./alias.js";', CORE],
  [".jsx naming a .tsx symlink", VAULT, 'import { m } from "./view.jsx";', CORE],
  [".mjs naming a .mts symlink", VAULT, 'import { m } from "./mod.mjs";', CORE],
  [".cjs naming a .cts symlink", VAULT, 'import { m } from "./com.cjs";', CORE],
  ["folder whose package.json main points into mcp", VAULT, 'import { m } from "./pkg";', CORE],
  ["package whose exports entry links into mcp", VAULT, 'import { m } from "linked-entry";', CORE],
  ["missing file", VAULT, 'import { m } from "./missing.ts";', "does not resolve"],
  [
    "relative folder with only exports",
    VAULT,
    'import { x } from "./exported";',
    "does not resolve",
  ],
  ["missing package", VAULT, 'import { m } from "no-such-package";', "does not resolve"],
  ["folder whose index is a symlink", VAULT, 'import { h } from "./indexed";', CORE],
  ["adapter folder index without extension", VAULT, 'import { p } from "../http/plain";', CORE],
  [
    "tool reaching zod through node_modules",
    TOOL,
    'import { z } from "../../../node_modules/zod/index.js";',
    ZOD,
  ],
  ["tool reaching the zod folder", TOOL, 'import { z } from "../../../node_modules/zod";', ZOD],
  [
    "core reaching js-yaml through node_modules",
    VAULT,
    'import y from "../../node_modules/js-yaml/lib/loader.js";',
    FRONTMATTER,
  ],
  [
    "core reaching gray-matter through a linked store",
    VAULT,
    'import m from "../../node_modules/gray-matter/index.js";',
    FRONTMATTER,
  ],
  ["core reaching js-yaml through a symlink in src", VAULT, 'import y from "./yaml";', FRONTMATTER],
  [
    "test reaching js-yaml through node_modules",
    "test/move.test.ts",
    'import y from "../node_modules/js-yaml/lib/loader.js";',
    FRONTMATTER,
  ],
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
  [
    "new.target.resolve is no module reference",
    VAULT,
    'export function F(this: unknown): unknown {\n  return new.target.resolve("../mcp/index.ts");\n}',
  ],
  ["import.meta.main", VAULT, "export const main = import.meta.main;"],
  ["import.meta by a string key", VAULT, 'export const dir = import.meta["dir"];'],
  [
    "import.meta resolve by a string key in its own folder",
    VAULT,
    'export const f = import.meta["resolve"]("./files.ts");',
  ],
  [
    "worker from a module URL keyed by a string",
    VAULT,
    'export const w = new Worker(new URL("./grepWorker.ts", import.meta["url"]));',
  ],
  [
    "import.meta held in a variable in a test",
    "test/move.test.ts",
    "export const meta = import.meta;",
  ],
  [".js naming a .ts file in its own folder", VAULT, 'import { v } from "./files.js";'],
  ["folder whose package.json main stays in it", VAULT, 'import { o } from "./own";'],
  ["package whose exports entry is its own file", VAULT, 'import { p } from "plain-entry";'],
  ["builtin without prefix", VAULT, 'import { promises } from "fs";'],
  ["bun builtin", VAULT, 'import { file } from "bun";'],
  ["missing file in a test", "test/move.test.ts", 'import { m } from "./missing.ts";'],
  [
    "worker from an inline module URL",
    VAULT,
    'export const w = new Worker(new URL("./grepWorker.ts", import.meta.url).href);',
  ],
  [
    "worker from a module-level const, as the grep worker starts",
    VAULT,
    'const GREP_WORKER_URL = new URL("./grepWorker.ts", import.meta.url).href;\nexport function spawn(): Worker {\n  return new Worker(GREP_WORKER_URL);\n}',
  ],
  [
    "core reaching zod through node_modules",
    VAULT,
    'import { z } from "../../node_modules/zod/index.js";',
  ],
  [
    "test reaching zod through node_modules",
    "test/move.test.ts",
    'import { z } from "../node_modules/zod/index.js";',
  ],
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

test("a resolved file is told from a builtin on POSIX and Windows paths", () => {
  expect(isResolvedFile("/repo/src/mcp/index.ts", posix)).toBe(true);
  expect(isResolvedFile("node:fs", posix)).toBe(false);
  expect(isResolvedFile("C:\\repo\\src\\mcp\\index.ts", win32)).toBe(true);
  expect(isResolvedFile("\\\\server\\share\\src\\mcp\\index.ts", win32)).toBe(true);
  expect(isResolvedFile("node:fs", win32)).toBe(false);
  expect(isResolvedFile("bun:test", win32)).toBe(false);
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
    "src/vault/view.jsx":
      'import { v } from "./files.ts";\n\nexport const View = () => <p>{v}</p>;\n',
    "src/vault/load.mjs": 'import { v } from "./files.ts";\n\nexport const w = v;\n',
    "src/vault/load.cjs": 'const { v } = require("./files.ts");\n\nmodule.exports = v;\n',
    "src/vault/load.mts": 'import { v } from "./files.ts";\n\nexport const w = v;\n',
    "src/vault/load.cts": 'import { v } from "./files.ts";\n\nexport const w = v;\n',
    "src/vault/view.tsx":
      'import { v } from "./files.ts";\n\nexport const View = () => <p>{v}</p>;\n',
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
  for (const name of ["view.jsx", "load.mjs", "load.cjs", "load.mts", "load.cts", "view.tsx"]) {
    const text = files[`src/vault/${name}`] ?? "";
    writeFileSync(join(root, "src/vault", name), text.replace("./files.ts", "../mcp/index.ts"));
  }
  const kinds = run();
  for (const name of ["view.jsx", "load.mjs", "load.cjs", "load.mts", "load.cts", "view.tsx"]) {
    expect(kinds.out).toContain(`src/vault/${name}:1:`);
  }
  expect(kinds.out).not.toContain("site/");
  expect(kinds.code).not.toBe(0);
});
