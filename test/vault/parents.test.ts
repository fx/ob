import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidPathError } from "../../src/errors.ts";
import {
  createdStagingRoot,
  guarded,
  releaseStagingRoot,
  stagingInterior,
} from "../../src/vault/guarded.ts";
import { ensureParents, errnoOf, removeCreatedParents } from "../../src/vault/parents.ts";
import { guardAt } from "./helpers.ts";

function root(): string {
  return mkdtempSync(join(tmpdir(), "ob-parents-"));
}

describe("ensureParents", () => {
  test("creates the missing levels top-down and records only those", async () => {
    const r = root();
    mkdirSync(join(r, "a"));
    const created = await ensureParents(guardAt(r), join(r, "a", "b", "c", "x.md"), "a/b/c/x.md");
    expect(created).toEqual([join(r, "a", "b"), join(r, "a", "b", "c")]);
    expect(await ensureParents(guardAt(r), join(r, "top.md"), "top.md")).toEqual([]);
  });

  test("a parent that is a file, or a component above one, is invalid_path", async () => {
    const r = root();
    writeFileSync(join(r, "f.md"), "file");
    await expect(
      ensureParents(guardAt(r), join(r, "f.md", "x.md"), "f.md/x.md"),
    ).rejects.toBeInstanceOf(InvalidPathError);
    await expect(
      ensureParents(guardAt(r), join(r, "f.md", "y", "x.md"), "f.md/y/x.md"),
    ).rejects.toBeInstanceOf(InvalidPathError);
    const out = mkdtempSync(join(tmpdir(), "ob-parents-out-"));
    symlinkSync(out, join(r, "link"));
    await expect(
      ensureParents(guardAt(r), join(r, "link", "x.md"), "link/x.md"),
    ).rejects.toBeInstanceOf(InvalidPathError);
    expect(readdirSync(out)).toEqual([]);
  });

  test("a symlink above the nearest existing parent is refused under the destination's name", async () => {
    const r = root();
    const out = mkdtempSync(join(tmpdir(), "ob-parents-out-"));
    mkdirSync(join(out, "sub"));
    symlinkSync(out, join(r, "link"));
    const err = await ensureParents(
      guardAt(r),
      join(r, "link", "sub", "x.md"),
      "link/sub/x.md",
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvalidPathError);
    expect((err as InvalidPathError).path).toBe("link/sub/x.md");
    expect(readdirSync(join(out, "sub"))).toEqual([]);
  });

  test("an lstat fault other than a missing level propagates", async () => {
    const r = root();
    mkdirSync(join(r, "locked"));
    chmodSync(join(r, "locked"), 0o000);
    try {
      const err = await ensureParents(
        guardAt(r),
        join(r, "locked", "a", "x.md"),
        "locked/a/x.md",
      ).catch((e) => e);
      expect(errnoOf(err)).toBe("EACCES");
    } finally {
      chmodSync(join(r, "locked"), 0o755);
    }
  });

  test("a mkdir fault removes the levels this call already created", async () => {
    const r = root();
    const g = guardAt(r, {
      beforeStep: async (site, paths) => {
        if (site === "parents.mkdir" && (paths[0] as string).endsWith("/c")) {
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
      },
    });
    await expect(ensureParents(g, join(r, "a", "b", "c", "x.md"), "a/b/c/x.md")).rejects.toThrow(
      "EIO",
    );
    expect(readdirSync(r)).toEqual([]);
  });
});

describe("removeCreatedParents", () => {
  test("a deepest recorded level removed by a concurrent delete counts as cleaned; empty ancestors still go", async () => {
    const r = root();
    const created = await ensureParents(guardAt(r), join(r, "a", "b", "c", "x.md"), "a/b/c/x.md");
    rmdirSync(join(r, "a", "b", "c"));
    await removeCreatedParents(guardAt(r), created);
    expect(existsSync(join(r, "a"))).toBe(false);
  });

  test("a middle level made non-empty stops the walk, keeping it and everything above", async () => {
    const r = root();
    const created = await ensureParents(guardAt(r), join(r, "a", "b", "c", "x.md"), "a/b/c/x.md");
    writeFileSync(join(r, "a", "b", "theirs.md"), "outside writer");
    await removeCreatedParents(guardAt(r), created);
    expect(existsSync(join(r, "a", "b", "c"))).toBe(false);
    expect(readdirSync(join(r, "a", "b"))).toEqual(["theirs.md"]);
    expect(existsSync(join(r, "a"))).toBe(true);
  });
});

describe("guarded", () => {
  test("checks every path's chain immediately before the call", async () => {
    const r = root();
    const out = mkdtempSync(join(tmpdir(), "ob-parents-out-"));
    mkdirSync(join(r, "ok"));
    symlinkSync(out, join(r, "bad"));
    let ran = false;
    await expect(
      guarded(guardAt(r), "move.rename", [join(r, "ok", "a"), join(r, "bad", "b")], async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(InvalidPathError);
    expect(ran).toBe(false);
    expect(await guarded(guardAt(r), "move.rename", [join(r, "ok", "a")], async () => 7)).toBe(7);
  });
});

describe("stagingInterior", () => {
  test("rejects any target not strictly inside a live staging root this call created", async () => {
    const r = root();
    const stagingAbs = join(r, ".x.uuid.copy");
    mkdirSync(stagingAbs);
    const staging = createdStagingRoot(stagingAbs);
    const op = async (): Promise<string> => "ran";
    expect(await stagingInterior(staging, join(stagingAbs, "a", "b.md"), op)).toBe("ran");
    for (const target of [
      stagingAbs,
      join(r, "elsewhere.md"),
      `${stagingAbs}-sibling/a.md`,
      `${stagingAbs}/../escape.md`,
      `${stagingAbs}/./a.md`,
    ]) {
      await expect(stagingInterior(staging, target, op)).rejects.toThrow("staging root");
    }
    await expect(
      stagingInterior({ abs: stagingAbs }, join(stagingAbs, "a.md"), op),
    ).rejects.toThrow("staging root");
    releaseStagingRoot(staging);
    await expect(stagingInterior(staging, join(stagingAbs, "a.md"), op)).rejects.toThrow(
      "staging root",
    );
  });
});
