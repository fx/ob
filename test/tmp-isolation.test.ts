import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openVaultStore, type StoreRow } from "../src/indexer/store.ts";
import { isolateTmpdir, nativeTmpdir, tempDir } from "./helpers/tmp.ts";

function row(i: number): StoreRow {
  return {
    path: "big.md",
    chunkIndex: i,
    headingPath: [],
    text: `t${i}`,
    embedText: `t${i}`,
    frontmatter: {},
    links: [],
    tags: [],
    mtimeMs: 1,
    sha256: "x",
    vector: Float32Array.from([Math.cos(i), Math.sin(i), 0, 0]),
  };
}

describe("per-file TMPDIR", () => {
  test("each test file runs in its own TMPDIR, which native code sees too", () => {
    const dir = tmpdir();
    expect(basename(dir).startsWith("ob-test-")).toBe(true);
    expect(nativeTmpdir()).toBe(dir);
  });

  test("an index build leaves its scratch in this file's TMPDIR, never in the parent", async () => {
    const parent = dirname(tmpdir());
    const parentBefore = new Set(readdirSync(parent).filter((e) => e.startsWith(".tmp")));
    const ownBefore = new Set(readdirSync(tmpdir()));
    const store = await openVaultStore({ dataDir: tempDir("isolation"), slug: "v", dim: 4 });
    await store.upsert(
      "big.md",
      Array.from({ length: 300 }, (_, i) => row(i)),
    );
    void store.close();
    const scratch = readdirSync(tmpdir()).filter((e) => e.startsWith(".tmp") && !ownBefore.has(e));
    expect(scratch.length).toBeGreaterThan(0);
    const leaked = readdirSync(parent).filter((e) => e.startsWith(".tmp") && !parentBefore.has(e));
    expect(leaked).toEqual([]);
  });

  test("releasing a TMPDIR removes it with whatever native code left in it and restores the parent", () => {
    const outer = tmpdir();
    const inner = isolateTmpdir();
    expect(tmpdir()).toBe(inner.dir);
    expect(nativeTmpdir()).toBe(inner.dir);
    tempDir("inner-leftover", inner.dir);
    inner.release();
    expect(existsSync(inner.dir)).toBe(false);
    expect(tmpdir()).toBe(outer);
    expect(nativeTmpdir()).toBe(outer);
    expect(inner.parent).toBe(outer);
    expect(join(inner.parent, basename(inner.dir))).toBe(inner.dir);
  });
});
