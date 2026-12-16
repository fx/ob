import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  DocNotFoundError,
  FolderNotEmptyError,
  InvalidPathError,
  InvalidQueryError,
  VaultNotFoundError,
} from "../../src/errors.ts";
import { writeFile } from "../../src/vault/files.ts";
import type { PathOpHooks } from "../../src/vault/hooks.ts";
import { nextWaiter, pathLockKey, withPathLock } from "../../src/vault/lock.ts";
import { vaultPath } from "../../src/vault/path.ts";
import {
  comparePaths,
  deletePath,
  failListing,
  listPaths,
  lstatOrNull,
  type PathEntry,
  walkVaultEntries,
} from "../../src/vault/paths.ts";
import { lstatDestination } from "../../src/vault/publish.ts";
import type { VaultServiceDeps } from "../../src/vault/service.ts";
import { tempDir } from "../helpers/tmp.ts";
import { guardAt, makeVaultFixture, permissionDenied, type VaultFixture } from "./helpers.ts";

function put(root: string, rel: string, content = "x"): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

function withHooks(fx: VaultFixture, hooks: PathOpHooks): VaultServiceDeps {
  return { ...fx.deps, hooks };
}

const tags = (items: readonly PathEntry[]): string[] => items.map((i) => `${i.type}:${i.path}`);

function outsideDir(): string {
  const dir = tempDir("outside");
  writeFileSync(join(dir, "x.md"), "SECRET OUTSIDE");
  return dir;
}

describe("comparePaths", () => {
  test("is segment-wise: a folder precedes its descendants, which precede a-b.md", () => {
    const sorted = ["a-b.md", "a/x.md", "a"].sort(comparePaths);
    expect(sorted).toEqual(["a", "a/x.md", "a-b.md"]);
  });

  test("equal paths compare equal; a proper segment-prefix sorts first", () => {
    expect(comparePaths("a/b", "a/b")).toBe(0);
    expect(comparePaths("a", "a/b")).toBe(-1);
    expect(comparePaths("a/b", "a")).toBe(1);
    expect(comparePaths("ab", "a")).toBe(1);
  });

  test("compares segments by raw code point, not UTF-16 code unit", () => {
    expect(comparePaths("�", "\u{1F600}")).toBe(-1);
    expect(comparePaths("\u{1F600}x", "\u{1F600}y")).toBe(-1);
    expect(comparePaths("A", "a")).toBe(-1);
  });
});

const STRICT = { onReadError: failListing };

describe("walkVaultEntries", () => {
  test("a starting folder that is a symlink, a file, or missing yields nothing", async () => {
    const fx = makeVaultFixture();
    const outside = outsideDir();
    symlinkSync(outside, join(fx.root, "link"));
    put(fx.root, "file.md");
    for (const sub of ["link", "file.md", "missing"]) {
      const seen: string[] = [];
      for await (const e of walkVaultEntries(guardAt(fx.root), sub, undefined, STRICT))
        seen.push(e.rel);
      expect(seen).toEqual([]);
    }
  });

  test("walks a subfolder in pre-order with the default descend", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/b/c.md");
    put(fx.root, "a/z.md");
    const seen: string[] = [];
    for await (const e of walkVaultEntries(guardAt(fx.root), "a", undefined, STRICT))
      seen.push(`${e.type}:${e.rel}`);
    expect(seen).toEqual(["folder:a/b", "file:a/b/c.md", "file:a/z.md"]);
  });
});

function orderedVault(): VaultFixture {
  const fx = makeVaultFixture();
  put(fx.root, "a/x.md", "# x");
  mkdirSync(join(fx.root, "a", "empty"));
  put(fx.root, "a-b.md", "# ab");
  return fx;
}

describe("listPaths", () => {
  test("files and folders in one segment-ordered listing", async () => {
    const fx = orderedVault();
    const page = await listPaths(fx.deps, fx.slug);
    expect(tags(page.items)).toEqual(["folder:a", "folder:a/empty", "file:a/x.md", "file:a-b.md"]);
    expect(page.nextCursor).toBeNull();
    for (const item of page.items) {
      if (item.type === "file") {
        expect(Object.keys(item).sort()).toEqual(
          ["contentType", "mtimeMs", "path", "sha256", "size", "type"].sort(),
        );
      } else {
        expect(Object.keys(item).sort()).toEqual(["mtimeMs", "path", "type"]);
      }
    }
    const x = page.items.find((i) => i.path === "a/x.md");
    expect(x).toMatchObject({
      size: 3,
      contentType: "text/markdown; charset=utf-8",
      sha256: new Bun.CryptoHasher("sha256").update("# x").digest("hex"),
    });
  });

  test("pagination does not skip a sibling that sorts between a folder's descendants", async () => {
    const fx = orderedVault();
    const first = await listPaths(fx.deps, fx.slug, { limit: 3 });
    expect(first.items.at(-1)?.path).toBe("a/x.md");
    expect(first.nextCursor).not.toBeNull();
    const second = await listPaths(fx.deps, fx.slug, {
      limit: 3,
      cursor: first.nextCursor as string,
    });
    expect(tags(second.items)).toEqual(["file:a-b.md"]);
    expect(second.nextCursor).toBeNull();
  });

  test("paging visits every entry exactly once at every page size", async () => {
    const fx = orderedVault();
    put(fx.root, "a/sub/deep.md");
    put(fx.root, "a.md");
    put(fx.root, "b/c.md");
    const all = tags((await listPaths(fx.deps, fx.slug)).items);
    for (let limit = 1; limit <= all.length; limit++) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listPaths(fx.deps, fx.slug, { limit, cursor });
        seen.push(...tags(page.items));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(seen).toEqual(all);
    }
  });

  test("empty folders are visible; a type=file listing of them is empty", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "notes", "scratchpad"), { recursive: true });
    expect(tags((await listPaths(fx.deps, fx.slug)).items)).toEqual([
      "folder:notes",
      "folder:notes/scratchpad",
    ]);
    expect(await listPaths(fx.deps, fx.slug, { type: "file" })).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  test("recursive=false lists the direct children of the prefix's folder", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/a.md");
    put(fx.root, "notes/sub/b.md");
    put(fx.root, "top.md");
    const page = await listPaths(fx.deps, fx.slug, { prefix: "notes/", recursive: false });
    expect(tags(page.items)).toEqual(["file:notes/a.md", "folder:notes/sub"]);
  });

  test("recursive=false at the root lists the top level only", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/a.md");
    put(fx.root, "notes/sub/b.md");
    put(fx.root, "top.md");
    const page = await listPaths(fx.deps, fx.slug, { recursive: false });
    expect(tags(page.items)).toEqual(["folder:notes", "file:top.md"]);
  });

  test("recursive=false with a partial last segment behaves like `ls notes/s*`", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/a.md");
    put(fx.root, "notes/sub/b.md");
    put(fx.root, "notes/sx.md");
    const page = await listPaths(fx.deps, fx.slug, { prefix: "notes/s", recursive: false });
    expect(tags(page.items)).toEqual(["folder:notes/sub", "file:notes/sx.md"]);
  });

  test("a recursive prefix is literal and excludes the prefix folder itself", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/a.md");
    put(fx.root, "notes/sub/b.md");
    put(fx.root, "notes-old/c.md");
    put(fx.root, "other/d.md");
    const page = await listPaths(fx.deps, fx.slug, { prefix: "notes/" });
    expect(tags(page.items)).toEqual([
      "file:notes/a.md",
      "folder:notes/sub",
      "file:notes/sub/b.md",
    ]);
    const loose = await listPaths(fx.deps, fx.slug, { prefix: "notes" });
    expect(loose.items.map((i) => i.path)).toEqual([
      "notes",
      "notes/a.md",
      "notes/sub",
      "notes/sub/b.md",
      "notes-old",
      "notes-old/c.md",
    ]);
  });

  test("the type filter applies before limit", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/1.md");
    put(fx.root, "b/2.md");
    put(fx.root, "c/3.md");
    const first = await listPaths(fx.deps, fx.slug, { type: "folder", limit: 2 });
    expect(tags(first.items)).toEqual(["folder:a", "folder:b"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await listPaths(fx.deps, fx.slug, {
      type: "folder",
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(tags(second.items)).toEqual(["folder:c"]);
    expect(second.nextCursor).toBeNull();
    const files = await listPaths(fx.deps, fx.slug, { type: "file", limit: 2 });
    expect(tags(files.items)).toEqual(["file:a/1.md", "file:b/2.md"]);
  });

  test("a cursor resumes strictly after it, even past folders sorted before it", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/x.md");
    put(fx.root, "b.md");
    put(fx.root, "c/y.md");
    const first = await listPaths(fx.deps, fx.slug, { limit: 3 });
    expect(tags(first.items)).toEqual(["folder:a", "file:a/x.md", "file:b.md"]);
    const page = await listPaths(fx.deps, fx.slug, { cursor: first.nextCursor as string });
    expect(tags(page.items)).toEqual(["folder:c", "file:c/y.md"]);
    const top = await listPaths(fx.deps, fx.slug, { limit: 1 });
    const inside = await listPaths(fx.deps, fx.slug, { cursor: top.nextCursor as string });
    expect(inside.items[0]?.path).toBe("a/x.md");
    expect((await listPaths(fx.deps, fx.slug, { cursor: "" })).items).toHaveLength(5);
  });

  test("a cursor whose last entry was deleted still resumes strictly after it", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "b/x.md");
    put(fx.root, "c.md");
    const first = await listPaths(fx.deps, fx.slug, { limit: 3 });
    expect(tags(first.items)).toEqual(["file:a.md", "folder:b", "file:b/x.md"]);
    rmSync(join(fx.root, "b"), { recursive: true });
    const next = await listPaths(fx.deps, fx.slug, {
      limit: 3,
      cursor: first.nextCursor as string,
    });
    expect(next).toEqual({ items: [expect.objectContaining({ path: "c.md" })], nextCursor: null });
  });

  test("a cursor no page produced is invalid_query", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "b.md");
    const real = (await listPaths(fx.deps, fx.slug, { limit: 1 })).nextCursor as string;
    const tag = real.slice(real.indexOf("."));
    const forged = (path: string): string => Buffer.from(path, "utf8").toString("base64url");
    const invented = [
      "!!!not base64",
      "YQ",
      ".",
      real.slice(0, real.indexOf(".")),
      `${real}x`,
      forged("z-never-existed.md"),
      Buffer.from("z-never-existed.md", "utf8").toString("base64"),
      `${forged("z-never-existed.md")}${tag}`,
      `${forged("a.md")}.${"A".repeat(43)}`,
      `${forged("../up.md")}${tag}`,
    ];
    for (const cursor of invented) {
      await expect(listPaths(fx.deps, fx.slug, { cursor })).rejects.toBeInstanceOf(
        InvalidQueryError,
      );
    }
    expect(tags((await listPaths(fx.deps, fx.slug, { cursor: real })).items)).toEqual([
      "file:b.md",
    ]);
  });

  test("a cursor is bound to the vault, scope and query that produced it", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "n/a.md");
    put(fx.root, "n/b.md");
    const other = join(fx.root, "..", "w");
    put(other, "n/a.md");
    put(other, "n/b.md");
    const twoVaults: VaultServiceDeps = {
      ...fx.deps,
      vault: (s) => (s === "w" ? { slug: "w", name: "w", root: other } : fx.deps.vault(s)),
    };
    const opts = { prefix: "n/", type: "file", recursive: true, limit: 1 } as const;
    const real = (await listPaths(twoVaults, fx.slug, opts)).nextCursor as string;
    const scoped: VaultServiceDeps = {
      ...fx.deps,
      linkScope: () => ({ root: fx.root, prefix: "n" }),
    };
    const reuses: [VaultServiceDeps, string, object][] = [
      [twoVaults, "w", opts],
      [scoped, fx.slug, opts],
      [twoVaults, fx.slug, { ...opts, prefix: "n" }],
      [twoVaults, fx.slug, { ...opts, type: "folder" }],
      [twoVaults, fx.slug, { ...opts, type: undefined }],
      [twoVaults, fx.slug, { ...opts, recursive: false }],
    ];
    for (const [deps, slug, o] of reuses) {
      await expect(listPaths(deps, slug, { ...o, cursor: real })).rejects.toBeInstanceOf(
        InvalidQueryError,
      );
    }
    const next = await listPaths(twoVaults, fx.slug, { ...opts, limit: 5, cursor: real });
    expect(tags(next.items)).toEqual(["file:n/b.md"]);
  });

  test("orders mixed-case and astral names by raw code point", async () => {
    const fx = makeVaultFixture();
    for (const n of ["a.md", "Z.md", "A.md", "\u{1F600}.md", "�.md"]) put(fx.root, n);
    const page = await listPaths(fx.deps, fx.slug);
    expect(page.items.map((i) => i.path)).toEqual(["A.md", "Z.md", "a.md", "�.md", "\u{1F600}.md"]);
  });

  test("includes every file type; omits hidden entries, symlinks, and all below them", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "real.md");
    put(fx.root, "img.png");
    put(fx.root, ".obsidian/app.json");
    put(fx.root, ".hidden.md");
    put(fx.root, "a/.trash/old.md");
    put(fx.root, "real-dir/inner.md");
    symlinkSync(join(fx.root, "real.md"), join(fx.root, "link.md"));
    symlinkSync(join(fx.root, "real-dir"), join(fx.root, "link-dir"));
    const page = await listPaths(fx.deps, fx.slug);
    expect(tags(page.items)).toEqual([
      "folder:a",
      "file:img.png",
      "folder:real-dir",
      "file:real-dir/inner.md",
      "file:real.md",
    ]);
    expect(page.items.find((i) => i.path === "img.png")).toMatchObject({
      contentType: "image/png",
    });
  });

  test("never emits the vault root, and a missing root lists as empty", async () => {
    const fx = makeVaultFixture();
    expect(await listPaths(fx.deps, fx.slug)).toEqual({ items: [], nextCursor: null });
    rmSync(fx.root, { recursive: true });
    expect(await listPaths(fx.deps, fx.slug)).toEqual({ items: [], nextCursor: null });
    writeFileSync(fx.root, "not a dir");
    expect(await listPaths(fx.deps, fx.slug)).toEqual({ items: [], nextCursor: null });
  });

  test("throws VaultNotFoundError for an unknown slug", async () => {
    const fx = makeVaultFixture();
    await expect(listPaths(fx.deps, "missing")).rejects.toBeInstanceOf(VaultNotFoundError);
  });

  test("a file removed while the walk reads it is skipped", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "ghost.md");
    put(fx.root, "z.md");
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p === "ghost.md") rmSync(join(fx.root, "ghost.md"));
      },
    });
    expect((await listPaths(deps, fx.slug)).items.map((i) => i.path)).toEqual(["a.md", "z.md"]);
  });

  test("a folder removed or turned into a file mid-walk is skipped", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "gone/x.md");
    put(fx.root, "swapped/y.md");
    put(fx.root, "z.md");
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p !== "a.md") return;
        rmSync(join(fx.root, "gone"), { recursive: true });
        rmSync(join(fx.root, "swapped"), { recursive: true });
        writeFileSync(join(fx.root, "swapped"), "now a file");
      },
    });
    expect((await listPaths(deps, fx.slug)).items.map((i) => i.path)).toEqual(["a.md", "z.md"]);
  });

  test("a folder replaced by a file between its check and its read is not listed", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/x.md");
    put(fx.root, "b.md");
    const deps = withHooks(fx, {
      beforeReadDir: async (p) => {
        if (p !== "a") return;
        rmSync(join(fx.root, "a"), { recursive: true });
        writeFileSync(join(fx.root, "a"), "now a file");
      },
    });
    expect(tags((await listPaths(deps, fx.slug)).items)).toEqual(["file:b.md"]);
    put(fx.root, "c/y.md");
    expect(tags((await listPaths(deps, fx.slug, { recursive: false })).items)).toEqual([
      "file:a",
      "file:b.md",
      "folder:c",
    ]);
  });

  test("a file that stopped being a regular file is skipped", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "f.md");
    put(fx.root, "z.md");
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p !== "f.md") return;
        rmSync(join(fx.root, "f.md"));
        mkdirSync(join(fx.root, "f.md"));
      },
    });
    expect((await listPaths(deps, fx.slug)).items.map((i) => i.path)).toEqual(["z.md"]);
  });

  test("an operational read failure mid-walk skips the entry with a warning", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "f.md");
    const server = createServer();
    try {
      const deps = withHooks(fx, {
        beforeListRead: async (p) => {
          if (p !== "f.md") return;
          rmSync(join(fx.root, "f.md"));
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(join(fx.root, "f.md"), resolve);
          });
        },
      });
      expect((await listPaths(deps, fx.slug)).items).toEqual([]);
      expect(fx.logCalls.warn.map((c) => c.fields?.path)).toEqual(["f.md"]);
    } finally {
      server.close();
    }
  });

  test("an unreadable entry never makes another page: the last readable page ends the listing", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "z.md");
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p === "z.md") throw permissionDenied(join(fx.root, p));
      },
    });
    expect(await listPaths(deps, fx.slug, { limit: 1 })).toEqual({
      items: [expect.objectContaining({ path: "a.md" })],
      nextCursor: null,
    });
    expect(fx.logCalls.warn.map((c) => c.fields)).toEqual([
      { vault: "v", path: "z.md", error: expect.stringContaining("EACCES") },
    ]);
  });

  test("an unreadable folder is skipped with one warning, recursive or not", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "locked/x.md");
    const deps = withHooks(fx, {
      beforeReadDir: async (p) => {
        if (p === "locked") throw permissionDenied(join(fx.root, p), "scandir");
      },
    });
    for (const recursive of [true, false]) {
      fx.logCalls.warn.length = 0;
      expect(await listPaths(deps, fx.slug, { recursive, limit: 1 })).toEqual({
        items: [expect.objectContaining({ path: "a.md" })],
        nextCursor: null,
      });
      expect(fx.logCalls.warn.map((c) => c.fields?.path)).toEqual(["locked"]);
    }
  });

  test("recursive=false skips a folder whose opened handle cannot be inspected, with one warning", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    put(fx.root, "locked/x.md");
    put(fx.root, "z/y.md");
    const deps = withHooks(fx, {
      afterOpenDir: async (p) => {
        if (p === "locked") throw permissionDenied(join(fx.root, p), "fstat");
      },
    });
    expect(tags((await listPaths(deps, fx.slug, { recursive: false })).items)).toEqual([
      "file:a.md",
      "folder:z",
    ]);
    expect(fx.logCalls.warn.map((c) => c.fields?.path)).toEqual(["locked"]);
  });

  test("recursive=false lists a readable folder and skips one removed before its check", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "gone/x.md");
    put(fx.root, "kept/y.md");
    const deps = withHooks(fx, {
      beforeReadDir: async (p) => {
        if (p === "gone") rmSync(join(fx.root, p), { recursive: true });
      },
    });
    expect(tags((await listPaths(deps, fx.slug, { recursive: false })).items)).toEqual([
      "folder:kept",
    ]);
    expect(fx.logCalls.warn).toEqual([]);
  });

  test("a read failure that is not a filesystem error still fails the listing", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    const deps = withHooks(fx, {
      beforeListRead: async () => {
        throw new Error("not a filesystem error");
      },
    });
    await expect(listPaths(deps, fx.slug)).rejects.toThrow("not a filesystem error");
  });

  test("recursive=false never opens a folder swapped for an outside symlink after its check", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/inside.md");
    put(fx.root, "b.md");
    const outside = outsideDir();
    mkdirSync(join(outside, "a"));
    const swapped: string[] = [];
    const deps = withHooks(fx, {
      beforeReadDir: async (p) => {
        if (p !== "a") return;
        swapped.push(p);
        rmSync(join(fx.root, "a"), { recursive: true });
        symlinkSync(outside, join(fx.root, "a"));
      },
    });
    const page = await listPaths(deps, fx.slug, { recursive: false });
    expect(swapped).toEqual(["a"]);
    expect(tags(page.items)).toEqual(["file:b.md"]);
    expect(JSON.stringify([page, fx.logCalls])).not.toContain(outside);
    expect(fx.logCalls.warn).toEqual([]);
  });

  test("recursive=false never accepts a folder reached through an ancestor swapped after its check", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "p/a/inside.md");
    const outside = outsideDir();
    mkdirSync(join(outside, "a"));
    const deps = withHooks(fx, {
      beforeReadDir: async (p) => {
        if (p !== "p/a") return;
        renameSync(join(fx.root, "p"), join(fx.root, "p-real"));
        symlinkSync(outside, join(fx.root, "p"));
      },
    });
    const page = await listPaths(deps, fx.slug, { prefix: "p/", recursive: false });
    expect(page).toEqual({ items: [], nextCursor: null });
    expect(JSON.stringify(fx.logCalls)).not.toContain(outside);
  });

  test("a folder swapped for an outside symlink before its descent is skipped", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "p/f.md");
    put(fx.root, "p/q/inside.md");
    const outside = outsideDir();
    put(outside, "deep/secret.md", "SECRET");
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p !== "p/f.md") return;
        rmSync(join(fx.root, "p", "q"), { recursive: true });
        symlinkSync(outside, join(fx.root, "p", "q"));
      },
    });
    const page = await listPaths(deps, fx.slug);
    expect(tags(page.items)).toEqual(["folder:p", "file:p/f.md"]);
  });

  test("an intermediate folder swapped after it was yielded is never followed", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "p/f.md");
    put(fx.root, "p/q/r/inside.md");
    const outside = outsideDir();
    put(outside, "q/r/secret.md", "SECRET");
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p !== "p/f.md") return;
        renameSync(join(fx.root, "p"), join(fx.root, "p-moved"));
        symlinkSync(outside, join(fx.root, "p"));
      },
    });
    const page = await listPaths(deps, fx.slug);
    expect(tags(page.items)).toEqual(["folder:p"]);
    expect(JSON.stringify(page)).not.toContain("secret");
  });

  test("a parent swapped for a symlink before the read is skipped and nothing outside is read", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/x.md", "inside");
    put(fx.root, "b.md");
    const outside = outsideDir();
    const deps = withHooks(fx, {
      beforeListRead: async (p) => {
        if (p !== "a/x.md") return;
        renameSync(join(fx.root, "a"), join(fx.root, "a-moved"));
        symlinkSync(outside, join(fx.root, "a"));
      },
    });
    const page = await listPaths(deps, fx.slug);
    expect(page.items.map((i) => i.path)).toEqual(["a", "b.md"]);
    expect(JSON.stringify(page)).not.toContain(
      new Bun.CryptoHasher("sha256").update("SECRET OUTSIDE").digest("hex"),
    );
  });
});

describe("deletePath on a file", () => {
  test("removes the file first, then drops its rows under the drop guard", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/x.md", "# x");
    fx.indexed.add("notes/x.md");
    const deps = withHooks(fx, {
      beforeRemove: async (p) => {
        fx.events.push(`beforeRemove:${p}`);
      },
      afterRemove: async (p) => {
        fx.events.push(`afterRemove:${p}`);
        expect(existsSync(join(fx.root, "notes/x.md"))).toBe(false);
      },
    });
    await deletePath(deps, fx.slug, "notes/x.md");
    expect(existsSync(join(fx.root, "notes/x.md"))).toBe(false);
    expect(fx.events).toEqual([
      "beforeRemove:notes/x.md",
      "afterRemove:notes/x.md",
      "isIndexable:notes/x.md",
      "drop:notes/x.md",
    ]);
    expect(fx.indexed.has("notes/x.md")).toBe(false);
  });

  test("drops a non-Markdown file's rows too (no extension check)", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "img.png");
    await deletePath(fx.deps, fx.slug, "img.png");
    expect(fx.calls.drop).toEqual([{ slug: fx.slug, path: "img.png" }]);
  });

  test("rm -r on a file removes the file", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "x.md");
    await deletePath(fx.deps, fx.slug, "x.md", { recursive: true });
    expect(existsSync(join(fx.root, "x.md"))).toBe(false);
  });

  test("a note recreated after the removal keeps its rows", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "x.md", "old");
    fx.indexed.add("x.md");
    const deps = withHooks(fx, {
      afterRemove: async () => writeFileSync(join(fx.root, "x.md"), "recreated"),
    });
    await deletePath(deps, fx.slug, "x.md");
    expect(fx.calls.drop).toEqual([]);
    expect(fx.indexed.has("x.md")).toBe(true);
  });

  test("a symlink recreated after the removal loses the rows", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "x.md", "old");
    fx.indexed.add("x.md");
    const outside = outsideDir();
    const deps = withHooks(fx, {
      afterRemove: async () => symlinkSync(join(outside, "x.md"), join(fx.root, "x.md")),
    });
    await deletePath(deps, fx.slug, "x.md");
    expect(fx.indexed.has("x.md")).toBe(false);
  });

  test("a removal failure leaves the file and every index entry in place", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "x.md");
    fx.indexed.add("x.md");
    const deps = withHooks(fx, {
      beforeRemove: async () => {
        rmSync(join(fx.root, "x.md"));
        put(fx.root, "x.md/child.md");
      },
    });
    await expect(deletePath(deps, fx.slug, "x.md")).rejects.toThrow();
    expect(existsSync(join(fx.root, "x.md/child.md"))).toBe(true);
    expect(fx.calls.drop).toEqual([]);
    expect(fx.indexed.has("x.md")).toBe(true);
  });

  test("a file removed by an outside deleter first still counts as deleted", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "x.md");
    fx.indexed.add("x.md");
    const deps = withHooks(fx, { beforeRemove: async () => rmSync(join(fx.root, "x.md")) });
    await deletePath(deps, fx.slug, "x.md");
    expect(fx.indexed.has("x.md")).toBe(false);
  });

  test("a parent swapped for a symlink just before the unlink removes nothing", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a/b/x.md", "inside");
    fx.indexed.add("a/b/x.md");
    const outside = outsideDir();
    put(outside, "b/x.md", "OUTSIDE");
    const deps = withHooks(fx, {
      beforeRemove: async () => {
        renameSync(join(fx.root, "a"), join(fx.root, "a-real"));
        symlinkSync(outside, join(fx.root, "a"));
      },
    });
    await expect(deletePath(deps, fx.slug, "a/b/x.md")).rejects.toBeInstanceOf(InvalidPathError);
    expect(existsSync(join(outside, "b/x.md"))).toBe(true);
    expect(existsSync(join(fx.root, "a-real/b/x.md"))).toBe(true);
    expect(fx.calls.drop).toEqual([]);
    expect(fx.indexed.has("a/b/x.md")).toBe(true);
  });

  test("a drop failure is logged and does not fail the delete", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md");
    fx.failNextDrop(new Error("dropfail"));
    await deletePath(fx.deps, fx.slug, "a.md");
    expect(existsSync(join(fx.root, "a.md"))).toBe(false);
    expect(fx.logCalls.warn.find((c) => c.fields?.error === "dropfail")?.fields).toMatchObject({
      vault: fx.slug,
      path: "a.md",
    });
    put(fx.root, "b.md");
    fx.failNextDrop("string-drop");
    await deletePath(fx.deps, fx.slug, "b.md");
    expect(fx.logCalls.warn.find((c) => c.fields?.error === "string-drop")).toBeDefined();
  });

  test("tolerates a trailing slash and non-canonical segments", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes/b.md");
    put(fx.root, "a.md");
    await deletePath(fx.deps, fx.slug, "notes//b.md/");
    await deletePath(fx.deps, fx.slug, "./a.md");
    expect(fx.calls.drop.map((d) => d.path)).toEqual(["notes/b.md", "a.md"]);
  });
});

describe("deletePath on a folder", () => {
  test("removes an empty folder without recursive", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "empty"));
    await deletePath(fx.deps, fx.slug, "empty/");
    expect(existsSync(join(fx.root, "empty"))).toBe(false);
    expect(fx.calls.indexedPaths).toEqual([{ slug: fx.slug, prefix: "empty/" }]);
  });

  test("refuses a non-empty folder without recursive and changes nothing", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "projects/alpha/intro.md", "intro");
    fx.indexed.add("projects/alpha/intro.md");
    await expect(deletePath(fx.deps, fx.slug, "projects/alpha")).rejects.toBeInstanceOf(
      FolderNotEmptyError,
    );
    expect(Bun.file(join(fx.root, "projects/alpha/intro.md")).size).toBe(5);
    expect(fx.calls.drop).toEqual([]);
    expect(fx.calls.indexedPaths).toEqual([]);
  });

  test("a child that appears after the emptiness check is folder_not_empty and survives", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "racy"));
    const deps = withHooks(fx, {
      beforeRemove: async () => writeFileSync(join(fx.root, "racy", "child.md"), "new"),
    });
    await expect(deletePath(deps, fx.slug, "racy")).rejects.toBeInstanceOf(FolderNotEmptyError);
    expect(existsSync(join(fx.root, "racy", "child.md"))).toBe(true);
  });

  test("any other rmdir failure propagates unchanged", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "empty"));
    const deps = withHooks(fx, { beforeRemove: async () => rmSync(join(fx.root, "empty")) });
    const err = await deletePath(deps, fx.slug, "empty").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(FolderNotEmptyError);
    expect(err).not.toBeInstanceOf(DocNotFoundError);
  });

  test("recursive delete drops every indexed path under the folder after removing it", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "archive/2024/jan.md", "# jan");
    put(fx.root, "archive/2024-old.md", "# old");
    put(fx.root, "archive/2024/cover.png");
    put(fx.root, "archive/2024-x/keep.md");
    for (const p of ["archive/2024/jan.md", "archive/2024-old.md", "archive/2024-x/keep.md"]) {
      fx.indexed.add(p);
    }
    const existedAtDrop: boolean[] = [];
    const deps: VaultServiceDeps = {
      ...fx.deps,
      indexer: {
        ...fx.deps.indexer,
        drop: async (s, p) => {
          existedAtDrop.push(existsSync(join(fx.root, p)));
          await fx.deps.indexer.drop(s, p);
        },
      },
      hooks: { afterRemove: async (p) => void fx.events.push(`afterRemove:${p}`) },
    };
    await deletePath(deps, fx.slug, "archive/2024", { recursive: true });
    expect(existsSync(join(fx.root, "archive/2024"))).toBe(false);
    expect(fx.events.indexOf("afterRemove:archive/2024")).toBeLessThan(
      fx.events.indexOf("indexedPaths:archive/2024/"),
    );
    expect(fx.calls.drop.map((d) => d.path)).toEqual(["archive/2024/jan.md"]);
    expect(existedAtDrop).toEqual([false]);
    expect([...fx.indexed].filter((p) => p.startsWith("archive/2024/"))).toEqual([]);
    expect(fx.indexed.has("archive/2024-old.md")).toBe(true);
    expect(fx.indexed.has("archive/2024-x/keep.md")).toBe(true);
  });

  test("a note written and indexed into the folder before the removal is dropped", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "folder/a.md");
    fx.indexed.add("folder/a.md");
    put(fx.root, "folder-x/b.md");
    fx.indexed.add("folder-x/b.md");
    const deps = withHooks(fx, {
      beforeRemove: async () => {
        put(fx.root, "folder/late.md", "# late");
        fx.indexed.add("folder/late.md");
      },
    });
    await deletePath(deps, fx.slug, "folder", { recursive: true });
    expect([...fx.indexed].filter((p) => p.startsWith("folder/"))).toEqual([]);
    expect(fx.calls.drop.map((d) => d.path).sort()).toEqual(["folder/a.md", "folder/late.md"]);
    expect(fx.indexed.has("folder-x/b.md")).toBe(true);
  });

  test("an indexable note recreated under the folder after the removal keeps its rows", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "folder/a.md");
    put(fx.root, "folder/b.md");
    fx.indexed.add("folder/a.md");
    fx.indexed.add("folder/b.md");
    const deps = withHooks(fx, { afterRemove: async () => put(fx.root, "folder/a.md", "back") });
    await deletePath(deps, fx.slug, "folder", { recursive: true });
    expect(fx.indexed.has("folder/a.md")).toBe(true);
    expect(fx.indexed.has("folder/b.md")).toBe(false);
  });

  test("a symlink recreated at a path under the folder loses its rows", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "folder/a.md");
    fx.indexed.add("folder/a.md");
    const outside = outsideDir();
    const deps = withHooks(fx, {
      afterRemove: async () => {
        mkdirSync(join(fx.root, "folder"));
        symlinkSync(join(outside, "x.md"), join(fx.root, "folder/a.md"));
      },
    });
    await deletePath(deps, fx.slug, "folder", { recursive: true });
    expect(fx.indexed.has("folder/a.md")).toBe(false);
  });

  test("a parent swapped for a symlink just before the removal removes nothing outside", async () => {
    for (const recursive of [true, false]) {
      const fx = makeVaultFixture();
      const target = recursive ? "a/b" : "a/e";
      if (recursive) put(fx.root, "a/b/x.md");
      else mkdirSync(join(fx.root, "a", "e"), { recursive: true });
      const outside = outsideDir();
      put(outside, "b/x.md", "OUTSIDE");
      mkdirSync(join(outside, "e"));
      const deps = withHooks(fx, {
        beforeRemove: async () => {
          renameSync(join(fx.root, "a"), join(fx.root, "a-real"));
          symlinkSync(outside, join(fx.root, "a"));
        },
      });
      await expect(deletePath(deps, fx.slug, target, { recursive })).rejects.toBeInstanceOf(
        InvalidPathError,
      );
      expect(existsSync(join(outside, "b/x.md"))).toBe(true);
      expect(existsSync(join(outside, "e"))).toBe(true);
      expect(existsSync(join(fx.root, "a-real", target.slice(2)))).toBe(true);
      expect(fx.calls.indexedPaths).toEqual([]);
    }
  });

  test("an ancestor swapped for a symlink before the emptiness probe is invalid_path", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "a", "e"), { recursive: true });
    const outside = outsideDir();
    put(outside, "e/keep.md", "OUTSIDE");
    let release!: () => void;
    const key = pathLockKey(fx.root, vaultPath("a/e"));
    const held = withPathLock(
      key,
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const queued = nextWaiter(key);
    const del = deletePath(fx.deps, fx.slug, "a/e").then(
      () => null,
      (e: unknown) => e,
    );
    await queued;
    renameSync(join(fx.root, "a"), join(fx.root, "a-real"));
    symlinkSync(outside, join(fx.root, "a"));
    release();
    await held;
    const err = await del;
    expect(err).toBeInstanceOf(InvalidPathError);
    expect(err).not.toBeInstanceOf(FolderNotEmptyError);
    expect(existsSync(join(outside, "e/keep.md"))).toBe(true);
    expect(existsSync(join(fx.root, "a-real/e"))).toBe(true);
  });

  test("a failed recursive removal leaves every index entry in place", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "d/n.md");
    fx.indexed.add("d/n.md");
    const deps = withHooks(fx, {
      beforeRemove: async () => rmSync(join(fx.root, "d"), { recursive: true }),
    });
    await expect(deletePath(deps, fx.slug, "d", { recursive: true })).rejects.toThrow();
    expect(fx.calls.indexedPaths).toEqual([]);
    expect(fx.calls.drop).toEqual([]);
    expect(fx.indexed.has("d/n.md")).toBe(true);
  });

  test("an indexedPaths failure is logged and does not fail the delete", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "d/n.md");
    fx.failNextIndexedPaths(new Error("index down"));
    await deletePath(fx.deps, fx.slug, "d", { recursive: true });
    expect(existsSync(join(fx.root, "d"))).toBe(false);
    expect(fx.logCalls.warn.find((c) => c.fields?.error === "index down")?.fields).toMatchObject({
      vault: fx.slug,
      path: "d",
    });
    put(fx.root, "e/n.md");
    fx.failNextIndexedPaths("string-fail");
    await deletePath(fx.deps, fx.slug, "e", { recursive: true });
    expect(fx.logCalls.warn.find((c) => c.fields?.error === "string-fail")).toBeDefined();
  });

  test("a drop failure during a recursive delete is logged, the rest still dropped", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "d/a.md");
    put(fx.root, "d/b.md");
    fx.indexed.add("d/a.md");
    fx.indexed.add("d/b.md");
    fx.failNextDrop(new Error("indexer down"));
    await deletePath(fx.deps, fx.slug, "d", { recursive: true });
    expect(fx.logCalls.warn.find((c) => c.fields?.error === "indexer down")).toBeDefined();
    expect(fx.indexed.has("d/b.md")).toBe(false);
  });
});

describe("deletePath validation", () => {
  test("a missing path is not_found", async () => {
    const fx = makeVaultFixture();
    await expect(deletePath(fx.deps, fx.slug, "notes/missing.md")).rejects.toBeInstanceOf(
      DocNotFoundError,
    );
  });

  test("a path under an existing file is invalid_path", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "notes", "a file");
    await expect(deletePath(fx.deps, fx.slug, "notes/sub")).rejects.toBeInstanceOf(
      InvalidPathError,
    );
  });

  test("refuses symlinked targets and leaves what they point at alone", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "real/keep.md");
    symlinkSync(join(fx.root, "real"), join(fx.root, "linked"));
    symlinkSync(join(fx.root, "real/keep.md"), join(fx.root, "shadow.md"));
    await expect(
      deletePath(fx.deps, fx.slug, "linked", { recursive: true }),
    ).rejects.toBeInstanceOf(InvalidPathError);
    await expect(deletePath(fx.deps, fx.slug, "linked/keep.md")).rejects.toBeInstanceOf(
      InvalidPathError,
    );
    await expect(deletePath(fx.deps, fx.slug, "shadow.md")).rejects.toBeInstanceOf(
      InvalidPathError,
    );
    expect(existsSync(join(fx.root, "real/keep.md"))).toBe(true);
    expect(fx.calls.drop).toEqual([]);
  });

  test("never addresses the vault root, a traversal, an absolute or a hidden path", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "keep.md");
    for (const p of [".", "./", "", "/", "../escape", "/etc/passwd", ".obsidian", "a/.trash"]) {
      await expect(deletePath(fx.deps, fx.slug, p, { recursive: true })).rejects.toBeInstanceOf(
        InvalidPathError,
      );
    }
    expect(existsSync(join(fx.root, "keep.md"))).toBe(true);
    expect(fx.calls.drop).toEqual([]);
  });

  test("throws VaultNotFoundError for an unknown slug", async () => {
    const fx = makeVaultFixture();
    await expect(deletePath(fx.deps, "missing", "x.md")).rejects.toBeInstanceOf(VaultNotFoundError);
  });
});

describe("canonical lock keys", () => {
  test("a delete and a write through aliases of one file contend on one lock", async () => {
    const fx = makeVaultFixture();
    let release!: () => void;
    const key = pathLockKey(fx.root, vaultPath("notes/x.md"));
    const held = withPathLock(
      key,
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const settled: string[] = [];
    let startDelete!: () => void;
    const deleteStarted = new Promise<void>((r) => {
      startDelete = r;
    });
    const descriptor = fx.deps.vault(fx.slug) as NonNullable<ReturnType<VaultServiceDeps["vault"]>>;
    let inFirstTick = false;
    let firstRead = true;
    const writeDeps: VaultServiceDeps = {
      ...fx.deps,
      vault: () => ({
        ...descriptor,
        get root(): string {
          if (firstRead) {
            firstRead = false;
            inFirstTick = true;
            queueMicrotask(() => {
              inFirstTick = false;
            });
          } else if (!inFirstTick) {
            queueMicrotask(startDelete);
          }
          return descriptor.root;
        },
      }),
    };
    const writeQueued = nextWaiter(key);
    const write = writeFile(writeDeps, fx.slug, "notes//x.md", {
      kind: "markdown",
      content: "# x",
    }).then(() => void settled.push("write"));
    await deleteStarted;
    await writeQueued;
    const deleteQueued = nextWaiter(key);
    const del = deletePath(fx.deps, fx.slug, "./notes/x.md/").then(
      () => void settled.push("delete"),
    );
    await deleteQueued;
    expect(settled).toEqual([]);
    expect(existsSync(join(fx.root, "notes/x.md"))).toBe(false);
    release();
    await Promise.all([held, write, del]);
    expect(settled).toEqual(["write", "delete"]);
    expect(existsSync(join(fx.root, "notes/x.md"))).toBe(false);
  });
});

describe("lstat helpers", () => {
  const tooLong = (): string => join(makeVaultFixture().root, "a".repeat(300));

  test("lstatOrNull rethrows anything but a vanished path", async () => {
    await expect(lstatOrNull(tooLong())).rejects.toMatchObject({ code: "ENAMETOOLONG" });
  });

  test("lstatDestination rethrows anything but ENOENT and ENOTDIR", async () => {
    await expect(lstatDestination(tooLong(), "dst.md")).rejects.toMatchObject({
      code: "ENAMETOOLONG",
    });
  });
});
