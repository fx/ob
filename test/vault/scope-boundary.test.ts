import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { InvalidPathError } from "../../src/errors.ts";
import { copyPath } from "../../src/vault/copy.ts";
import { patchFile, readFile } from "../../src/vault/files.ts";
import { grep } from "../../src/vault/grep.ts";
import type { GuardSite } from "../../src/vault/hooks.ts";
import { deletePath, listPaths, movePath } from "../../src/vault/paths.ts";
import type { VaultServiceDeps } from "../../src/vault/service.ts";
import { tempDir } from "../helpers/tmp.ts";
import { makeVaultFixture, type VaultFixture } from "./helpers.ts";

const PREFIX = "a/b";

interface Scoped {
  readonly fx: VaultFixture;
  readonly out: string;
  readonly swap: () => void;
  readonly swapped: () => boolean;
  readonly deps: (site?: GuardSite) => VaultServiceDeps;
}

function put(root: string, rel: string, content: string): void {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function tree(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[]).sort();
}

function scoped(): Scoped {
  const fx = makeVaultFixture();
  const scopeRoot = join(fx.root, PREFIX);
  put(scopeRoot, "src.md", "INSIDE");
  put(scopeRoot, "dir/f.md", "INSIDE");
  const out = tempDir("scope-out");
  put(out, "b/src.md", "OUTSIDE");
  put(out, "b/dir/f.md", "OUTSIDE");
  put(out, "b/outside-only/deeper/g.md", "OUTSIDE");
  let swapped = false;
  const swap = (): void => {
    if (swapped) return;
    swapped = true;
    renameSync(join(fx.root, "a"), join(fx.root, "a-real"));
    symlinkSync(out, join(fx.root, "a"));
  };
  const deps = (site?: GuardSite): VaultServiceDeps => ({
    ...fx.deps,
    vault: (s) => (s === fx.slug ? { slug: fx.slug, name: fx.slug, root: scopeRoot } : null),
    linkScope: (s) => (s === fx.slug ? { root: fx.root, prefix: PREFIX } : null),
    hooks: {
      beforeStep: async (at) => {
        if (at === site) swap();
      },
    },
  });
  return { fx, out, swap, swapped: () => swapped, deps };
}

async function refused(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => null,
    (e: unknown) => e,
  );
}

function causeOf(e: unknown): unknown {
  return e instanceof InvalidPathError ? e : (e as { cause?: unknown } | null)?.cause;
}

describe("a scoped operation checks every ancestor up to the vault root, not the scope root", () => {
  const mutating: [string, GuardSite, (d: VaultServiceDeps, slug: string) => Promise<unknown>][] = [
    [
      "copy reading its source",
      "copy.read",
      (d, s) => copyPath(d, s, "src.md", { destination: "dst.md" }),
    ],
    [
      "copy publishing a file",
      "copy.openTmp",
      (d, s) => copyPath(d, s, "src.md", { destination: "dst.md" }),
    ],
    [
      "copy staging a folder",
      "copy.mkdirStaging",
      (d, s) => copyPath(d, s, "dir", { destination: "dir2", recursive: true }),
    ],
    [
      "copy reading a folder entry",
      "copy.entry",
      (d, s) => copyPath(d, s, "dir", { destination: "dir2", recursive: true }),
    ],
    ["move linking", "move.link", (d, s) => movePath(d, s, "src.md", { destination: "dst.md" })],
    [
      "move renaming a folder",
      "move.rename",
      (d, s) => movePath(d, s, "dir", { destination: "dir2" }),
    ],
    [
      "move removing its source",
      "move.unlinkSource",
      (d, s) => movePath(d, s, "src.md", { destination: "dst.md" }),
    ],
    ["delete", "delete.remove", (d, s) => deletePath(d, s, "src.md")],
    [
      "patch reading the note",
      "write.read",
      (d, s) => patchFile(d, s, "src.md", { edits: [{ old: "INSIDE", new: "X" }] }),
    ],
  ];
  for (const [name, site, op] of mutating) {
    test(`${name}: an ancestor swapped after the scope check is refused and nothing outside changes`, async () => {
      const { fx, out, deps, swapped } = scoped();
      const before = tree(out);
      const err = await refused(() => op(deps(site), fx.slug));
      expect({ name, swapped: swapped() }).toEqual({ name, swapped: true });
      expect({ name, refused: causeOf(err) instanceof InvalidPathError }).toEqual({
        name,
        refused: true,
      });
      expect(tree(out)).toEqual(before);
      expect(readFileSync(join(out, "b", "src.md"), "utf8")).toBe("OUTSIDE");
      expect(readFileSync(join(out, "b", "dir", "f.md"), "utf8")).toBe("OUTSIDE");
    });
  }

  test("a read through a swapped ancestor is refused", async () => {
    const { fx, swap, deps } = scoped();
    swap();
    const err = await refused(() => readFile(deps(), fx.slug, "src.md"));
    expect(err).toBeInstanceOf(InvalidPathError);
  });

  test("a listing through a swapped ancestor names nothing outside", async () => {
    const { fx, swap, deps } = scoped();
    swap();
    expect((await listPaths(deps(), fx.slug)).items).toEqual([]);
    expect((await listPaths(deps(), fx.slug, { prefix: "outside-only/" })).items).toEqual([]);
  });

  test("grep through a swapped ancestor reads nothing outside", async () => {
    const { fx, swap, deps } = scoped();
    swap();
    const r = await grep(deps(), fx.slug, { pattern: "OUTSIDE" });
    expect(r).toEqual({
      matches: [],
      truncated: false,
      reason: null,
      filesScanned: 0,
      filesSkipped: 0,
    });
  });

  test("a walk stops descending once an ancestor above the scope is swapped", async () => {
    const { fx, out, swap, deps } = scoped();
    put(join(fx.root, PREFIX), "p/q/inner.md", "INSIDE");
    put(out, "b/p/q/outside-only/h.md", "OUTSIDE");
    const walking: VaultServiceDeps = {
      ...deps(),
      hooks: {
        beforeReadDir: async (rel) => {
          if (rel === "p") swap();
        },
      },
    };
    const paths = (await listPaths(walking, fx.slug)).items.map((i) => i.path);
    expect(paths.filter((p) => p.startsWith("p/q"))).toEqual([]);
  });

  test("an unswapped scoped copy and move still work inside the scope", async () => {
    const { fx, deps } = scoped();
    await copyPath(deps(), fx.slug, "src.md", { destination: "c.md" });
    await movePath(deps(), fx.slug, "dir", { destination: "moved" });
    const scopeRoot = join(fx.root, PREFIX);
    expect(readFileSync(join(scopeRoot, "c.md"), "utf8")).toBe("INSIDE");
    expect(existsSync(join(scopeRoot, "moved", "f.md"))).toBe(true);
    expect(existsSync(join(scopeRoot, "dir"))).toBe(false);
  });
});
