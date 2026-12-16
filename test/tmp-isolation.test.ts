import { describe, expect, test } from "bun:test";
import { existsSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openVaultStore, type StoreRow } from "../src/indexer/store.ts";
import { isolateTmpdir, nativeTmpdir, tempDir } from "./helpers/tmp.ts";
import { waitFor } from "./helpers/wait.ts";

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

  test("an index build writes its scratch in this file's TMPDIR, never in the parent", async () => {
    const own = tmpdir();
    const parent = dirname(own);
    const written: string[] = [];
    const parentSeen: string[] = [];
    const ownWatcher = watch(own, (_event, name) => {
      if (name !== null) written.push(name);
    });
    const parentWatcher = watch(parent, (_event, name) => {
      if (name !== null) parentSeen.push(name);
    });
    try {
      const store = await openVaultStore({ dataDir: tempDir("isolation"), slug: "v", dim: 4 });
      await store.upsert(
        "big.md",
        Array.from({ length: 300 }, (_, i) => row(i)),
      );
      await store.close();
      const ownSentinel = basename(tempDir("isolation-sentinel", own));
      const parentSentinel = basename(tempDir("isolation-sentinel", parent));
      await waitFor(() => written.includes(ownSentinel) && parentSeen.includes(parentSentinel));
    } finally {
      ownWatcher.close();
      parentWatcher.close();
    }
    expect(parentSeen.filter((e) => e.startsWith(".tmp"))).toEqual([]);
    const scratch = [...new Set(written.filter((e) => e.startsWith(".tmp")))];
    expect(scratch.length).toBeGreaterThan(0);
    expect(scratch.filter((e) => existsSync(join(own, e)))).toEqual([]);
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
