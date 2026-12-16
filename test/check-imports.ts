import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { parseSync } from "oxc-parser";

export interface ImportViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

type Node = Record<string, unknown>;

const CORE = new Set(["vault", "indexer", "embeddings", "obsidian"]);
const ADAPTERS = new Set(["http", "mcp"]);
const LEAVES = new Set(["schemas", "config"]);
const FRONTMATTER_PACKAGES = new Set(["gray-matter", "js-yaml"]);
const FRONTMATTER_FILE = "src/frontmatter.ts";
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const RELATIVE = /^\.{1,2}(?:\/[A-Za-z0-9._@-]+)*\/?$/;
const PACKAGE =
  /^(?:(?:node|bun):)?(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9._@-]+)*$/;
const DIRECTION = "see docs/specs/architecture/index.md#shared-service-core";

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringLiteral(node: unknown): string | null {
  if (isNode(node) && node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

function isImportMetaUrl(node: unknown): boolean {
  return (
    isNode(node) &&
    node.type === "MemberExpression" &&
    isNode(node.object) &&
    node.object.type === "MetaProperty" &&
    isNode(node.object.meta) &&
    node.object.meta.name === "import" &&
    isNode(node.property) &&
    node.property.name === "url"
  );
}

function isImportMetaResolve(node: unknown): boolean {
  return (
    isNode(node) &&
    node.type === "MemberExpression" &&
    isNode(node.object) &&
    node.object.type === "MetaProperty" &&
    isNode(node.property) &&
    node.property.name === "resolve"
  );
}

function isRequire(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (node.type === "Identifier") return node.name === "require";
  return (
    node.type === "MemberExpression" &&
    isNode(node.object) &&
    node.object.type === "Identifier" &&
    node.object.name === "require"
  );
}

interface Reference {
  readonly node: unknown;
  readonly at: number;
  readonly kind: "module" | "url" | "worker";
}

function references(program: unknown): Reference[] {
  const found: Reference[] = [];
  const at = (n: Node): number => (typeof n.start === "number" ? n.start : 0);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isNode(value)) return;
    switch (value.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
        if (value.source !== null && value.source !== undefined) {
          found.push({ node: value.source, at: at(value), kind: "module" });
        }
        break;
      case "ImportExpression":
      case "TSImportType":
        found.push({ node: value.source, at: at(value), kind: "module" });
        break;
      case "TSExternalModuleReference":
        found.push({ node: value.expression, at: at(value), kind: "module" });
        break;
      case "CallExpression": {
        const args = Array.isArray(value.arguments) ? value.arguments : [];
        if (isRequire(value.callee) || isImportMetaResolve(value.callee)) {
          found.push({ node: args[0], at: at(value), kind: "module" });
        }
        break;
      }
      case "NewExpression": {
        const args = Array.isArray(value.arguments) ? value.arguments : [];
        const callee = isNode(value.callee) ? value.callee.name : undefined;
        if (callee === "URL" && isImportMetaUrl(args[1])) {
          found.push({ node: args[0], at: at(value), kind: "url" });
        } else if (callee === "Worker") {
          found.push({ node: args[0], at: at(value), kind: "worker" });
        }
        break;
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== "parent") visit(child);
    }
  };
  visit(program);
  return found;
}

function packageName(specifier: string): string {
  const bare = specifier.replace(/^(?:node|bun):/, "");
  const parts = bare.split("/");
  return bare.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? bare);
}

function resolvedPath(root: string, target: string): string {
  const abs = join(root, target);
  if (!existsSync(abs)) return target;
  return relative(realpathSync(root), realpathSync(abs)).split(sep).join("/");
}

function folderOf(root: string, path: string): string | null {
  const parts = path.split("/");
  if (parts[0] !== "src" || parts.length < 2) return null;
  const top = parts[1] ?? "";
  if (parts.length > 2) return top;
  const abs = join(root, path);
  if (existsSync(abs)) return statSync(abs).isDirectory() ? top : null;
  return /\.[A-Za-z0-9]+$/.test(top) ? null : top;
}

function layerRule(file: string, target: string | null): string | null {
  if (target === null) return null;
  const parts = file.split("/");
  const own = parts.length > 2 ? (parts[1] ?? null) : null;
  if (file === "src/errors.ts") {
    return `src/errors.ts imports nothing from a src/ folder, here ${target}/; ${DIRECTION}`;
  }
  if (own !== null && LEAVES.has(own) && target !== own) {
    return `src/${own}/ imports nothing from another src/ folder, here ${target}/; ${DIRECTION}`;
  }
  if (own !== null && CORE.has(own) && ADAPTERS.has(target)) {
    return `the core never imports an adapter: src/${own}/ imports ${target}/; ${DIRECTION}`;
  }
  if (own === "mcp" && target === "http") {
    return `http mounts mcp, so src/mcp/ never imports http/; ${DIRECTION}`;
  }
  return null;
}

function packageRule(file: string, name: string): string | null {
  if (FRONTMATTER_PACKAGES.has(name) && file !== FRONTMATTER_FILE) {
    return `${name} is used only in ${FRONTMATTER_FILE}; frontmatter is read and written only through it`;
  }
  if (name === "zod" && file.startsWith("src/mcp/tools/")) {
    return `src/mcp/tools/ never imports zod; a tool takes its input schema from src/schemas/; ${DIRECTION}`;
  }
  return null;
}

function judge(root: string, file: string, ref: Reference): string | null {
  const specifier = stringLiteral(ref.node);
  const inSrc = file.startsWith("src/");
  if (ref.kind === "worker") {
    const spelled = specifier !== null || (isNode(ref.node) && ref.node.type === "TemplateLiteral");
    return inSrc && spelled
      ? "a worker in src/ is started from a URL built with new URL(..., import.meta.url)"
      : null;
  }
  if (specifier === null) {
    return inSrc ? "a module reference in src/ must be a plain string literal" : null;
  }
  const url = ref.kind === "url";
  if (url || specifier.startsWith(".")) {
    const spelled = url && !specifier.startsWith(".") ? `./${specifier}` : specifier;
    if (!RELATIVE.test(spelled)) {
      return inSrc ? `module path "${specifier}" cannot be resolved statically` : null;
    }
    if (!inSrc) return null;
    const target = resolvedPath(root, posix.normalize(posix.join(posix.dirname(file), spelled)));
    return layerRule(file, folderOf(root, target));
  }
  if (!PACKAGE.test(specifier)) {
    return inSrc ? `module specifier "${specifier}" cannot be resolved statically` : null;
  }
  return packageRule(file, packageName(specifier));
}

function position(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
}

export function checkImports(root: string, file: string, text: string): ImportViolation[] {
  const parsed = parseSync(file, text, { sourceType: "module" });
  const out: ImportViolation[] = [];
  for (const error of parsed.errors) {
    out.push({ file, line: 1, column: 1, message: `cannot parse: ${error.message}` });
  }
  for (const ref of references(parsed.program)) {
    const message = judge(root, file, ref);
    if (message !== null) out.push({ file, ...position(text, ref.at), message });
  }
  return out;
}

export function checkRepository(root: string, files: readonly string[]): ImportViolation[] {
  return files
    .filter((f) => SOURCE.test(f) && (f.startsWith("src/") || f.startsWith("test/")))
    .flatMap((f) => checkImports(root, f, readFileSync(join(root, f), "utf8")));
}

if (import.meta.main) {
  const root = process.cwd();
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", "src", "test"], { cwd: root });
  if (listed.exitCode !== 0) {
    process.stderr.write(listed.stderr.toString());
    process.exit(2);
  }
  const files = listed.stdout.toString().split("\0").filter(Boolean);
  const found = checkRepository(root, files);
  for (const v of found) process.stderr.write(`${v.file}:${v.line}:${v.column} ${v.message}\n`);
  if (found.length > 0) process.exit(1);
  process.stdout.write(
    `[check-imports] ${files.length} tracked files, no import against the rules\n`,
  );
}
