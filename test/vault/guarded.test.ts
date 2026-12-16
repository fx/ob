import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocNotFoundError, InvalidPathError } from "../../src/errors.ts";
import {
  type GuardedReadOptions,
  type GuardedReadResult,
  OversizeReadError,
  dropGuarded,
  dropUnlessIndexable,
  guardedRead,
} from "../../src/vault/guarded.ts";
import { pathLockKey, withPathLock } from "../../src/vault/lock.ts";
import { type VaultPath, vaultPath } from "../../src/vault/path.ts";
import { guardAt, makeVaultFixture } from "./helpers.ts";

function readAt(
  root: string,
  rel: VaultPath,
  opts?: GuardedReadOptions,
): Promise<GuardedReadResult> {
  return guardedRead(guardAt(root), root, rel, opts);
}

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-guarded-"));
  mkdirSync(join(root, "a"));
  writeFileSync(join(root, "a", "x.md"), "hello");
  return root;
}

function outside(): string {
  const dir = mkdtempSync(join(tmpdir(), "ob-guarded-out-"));
  writeFileSync(join(dir, "x.md"), "SECRET");
  return dir;
}

describe("guardedRead", () => {
  test("reads the bytes and the opened descriptor's stat", async () => {
    const root = tree();
    const r = await readAt(root, vaultPath("a/x.md"));
    expect(new TextDecoder().decode(r.bytes)).toBe("hello");
    expect(r.stat.isFile()).toBe(true);
    expect(r.stat.size).toBe(5);
  });

  test("a missing file is DocNotFoundError", async () => {
    await expect(readAt(tree(), vaultPath("a/none.md"))).rejects.toBeInstanceOf(DocNotFoundError);
  });

  test("a symlinked leaf or parent is refused before anything is read", async () => {
    const root = tree();
    const out = outside();
    symlinkSync(join(out, "x.md"), join(root, "leaf.md"));
    symlinkSync(out, join(root, "dir"));
    await expect(readAt(root, vaultPath("leaf.md"))).rejects.toBeInstanceOf(InvalidPathError);
    await expect(readAt(root, vaultPath("dir/x.md"))).rejects.toBeInstanceOf(InvalidPathError);
  });

  test("a `..` path is invalid_path and nothing is opened", async () => {
    const root = tree();
    writeFileSync(join(root, "..", "outside.md"), "OUTSIDE");
    let opened = false;
    for (const rel of ["../outside.md", "a/../../outside.md", "/etc/passwd", "."]) {
      const err = await readAt(root, vaultPath(rel), {
        beforeOpen: async () => {
          opened = true;
        },
      }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(InvalidPathError);
    }
    expect(opened).toBe(false);
  });

  test("a directory is not a regular file", async () => {
    await expect(readAt(tree(), vaultPath("a"))).rejects.toBeInstanceOf(InvalidPathError);
  });

  test("a leaf swapped for a symlink after the chain check is not followed (O_NOFOLLOW)", async () => {
    const root = tree();
    const out = outside();
    const err = await readAt(root, vaultPath("a/x.md"), {
      beforeOpen: async () => {
        rmSync(join(root, "a", "x.md"));
        symlinkSync(join(out, "x.md"), join(root, "a", "x.md"));
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvalidPathError);
  });

  test("a parent turned into a file after the chain check is invalid_path", async () => {
    const root = tree();
    const err = await readAt(root, vaultPath("a/x.md"), {
      beforeOpen: async () => {
        rmSync(join(root, "a"), { recursive: true });
        writeFileSync(join(root, "a"), "file now");
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvalidPathError);
  });

  test("a parent swapped for a symlink is caught by the chain check", async () => {
    const root = tree();
    const out = outside();
    renameSync(join(root, "a"), join(root, "a-real"));
    symlinkSync(out, join(root, "a"));
    await expect(readAt(root, vaultPath("a/x.md"))).rejects.toBeInstanceOf(InvalidPathError);
  });

  test("maxBytes: a file at the cap is read, one over it is refused at fstat", async () => {
    const root = tree();
    expect((await readAt(root, vaultPath("a/x.md"), { maxBytes: 5 })).bytes.byteLength).toBe(5);
    const err = await readAt(root, vaultPath("a/x.md"), { maxBytes: 4 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OversizeReadError);
    expect(err).toMatchObject({ path: "a/x.md", maxBytes: 4 });
  });

  test("maxBytes: a file that grows past the cap between fstat and the read is oversize", async () => {
    const root = tree();
    const err = await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 8,
      afterStat: async () => appendFileSync(join(root, "a", "x.md"), " world, much longer"),
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OversizeReadError);
  });

  test("maxBytes: onRead reports at most the cap plus the one sentinel byte", async () => {
    const root = tree();
    const fetched: number[] = [];
    await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 8,
      afterStat: async () => appendFileSync(join(root, "a", "x.md"), "x".repeat(100)),
      onRead: (n) => fetched.push(n),
    }).catch(() => undefined);
    await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 1000,
      onRead: (n) => fetched.push(n),
    });
    expect(fetched).toEqual([9, 105]);
  });

  test("readLimit: sees the fstat before any read, bounds the read, and may refuse it", async () => {
    const root = tree();
    const sizes: number[] = [];
    const fetched: number[] = [];
    const short = await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 100,
      readLimit: (stat) => {
        sizes.push(stat.size);
        return 3;
      },
      onRead: (n) => fetched.push(n),
    });
    expect(new TextDecoder().decode(short.bytes)).toBe("hel");
    expect(short.stat.size).toBe(5);
    const capped = await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 4,
      readLimit: () => 1_000,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(capped).toBeInstanceOf(OversizeReadError);
    const refused = await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 2,
      readLimit: (stat) => {
        sizes.push(stat.size);
        throw new Error("no budget");
      },
      onRead: (n) => fetched.push(n),
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect((refused as Error).message).toBe("no budget");
    expect(sizes).toEqual([5, 5]);
    expect(fetched).toEqual([3]);
  });

  test("readLimit: endStat is a second fstat taken after the read; absent without readLimit", async () => {
    const root = tree();
    const grown = await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 100,
      readLimit: () => 5,
      afterStat: async () => appendFileSync(join(root, "a", "x.md"), "!!"),
    });
    expect(new TextDecoder().decode(grown.bytes)).toBe("hello");
    expect(grown.stat.size).toBe(5);
    expect(grown.endStat?.size).toBe(7);
    expect((await readAt(root, vaultPath("a/x.md"), { maxBytes: 100 })).endStat).toBeUndefined();
  });

  test("maxBytes: growth that stays within the cap is returned, never beyond it", async () => {
    const root = tree();
    const r = await readAt(root, vaultPath("a/x.md"), {
      maxBytes: 8,
      afterStat: async () => appendFileSync(join(root, "a", "x.md"), "!!!"),
    });
    expect(new TextDecoder().decode(r.bytes)).toBe("hello!!!");
  });
});

describe("drop guard", () => {
  test("drops a path with nothing at it", async () => {
    const fx = makeVaultFixture();
    fx.indexed.add("gone.md");
    await dropGuarded(fx.deps, fx.slug, vaultPath("gone.md"));
    expect(fx.indexed.has("gone.md")).toBe(false);
  });

  test("keeps the rows of an indexable note that exists at the path", async () => {
    const fx = makeVaultFixture();
    writeFileSync(join(fx.root, "note.md"), "x");
    fx.indexed.add("note.md");
    await dropGuarded(fx.deps, fx.slug, vaultPath("note.md"));
    expect(fx.calls.drop).toEqual([]);
    expect(fx.indexed.has("note.md")).toBe(true);
  });

  test("drops the rows of a symlink, a folder, or a non-indexable file at the path", async () => {
    const fx = makeVaultFixture();
    const out = outside();
    symlinkSync(join(out, "x.md"), join(fx.root, "link.md"));
    mkdirSync(join(fx.root, "dir.md"));
    mkdirSync(join(fx.root, "node_modules"));
    writeFileSync(join(fx.root, "node_modules", "n.md"), "x");
    for (const p of ["link.md", "dir.md", "node_modules/n.md"]) {
      fx.indexed.add(p);
      await dropGuarded(fx.deps, fx.slug, vaultPath(p));
    }
    expect([...fx.indexed]).toEqual([]);
  });

  test("runs the check and the drop under the path's write lock", async () => {
    const fx = makeVaultFixture();
    let release!: () => void;
    const held = withPathLock(
      pathLockKey(fx.root, vaultPath("x.md")),
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const guarded = dropGuarded(fx.deps, fx.slug, vaultPath("x.md"));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(fx.calls.isIndexable).toEqual([]);
    release();
    await Promise.all([held, guarded]);
    expect(fx.calls.drop).toEqual([{ slug: fx.slug, path: "x.md" }]);
  });

  test("an unsafe path is refused before any lock, check, or drop", async () => {
    const fx = makeVaultFixture();
    for (const p of ["../x.md", "/abs.md", ".hidden/x.md"]) {
      await dropGuarded(fx.deps, fx.slug, vaultPath(p));
    }
    expect(fx.calls.isIndexable).toEqual([]);
    expect(fx.calls.drop).toEqual([]);
    expect(
      fx.logCalls.warn.filter((c) => c.msg === "drop guard refused an unsafe path"),
    ).toHaveLength(3);
  });

  test("dropUnlessIndexable never throws: a failing drop is logged", async () => {
    const fx = makeVaultFixture();
    fx.failNextDrop(new Error("boom"));
    await dropUnlessIndexable(fx.deps, fx.slug, vaultPath("x.md"));
    expect(fx.logCalls.warn.find((c) => c.fields?.error === "boom")).toBeDefined();
  });
});
