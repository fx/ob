import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ScannerFile,
  isIndexablePath,
  isMarkdownFile,
  readIndexable,
  readIndexableNote,
  scanVault,
  shouldIgnorePath,
  walkVault,
} from "../../src/indexer/scanner.ts";

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "ob-scanner-test-"));
}

function writeMd(root: string, rel: string, body = "# H\n\nbody"): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body);
}

describe("shouldIgnorePath", () => {
  test.each([
    [".obsidian/workspace.json", true],
    [".trash/old.md", true],
    [".DS_Store", true],
    ["notes/.tmp.md", true],
    ["node_modules/x", true],
    ["notes/foo.md", false],
    ["sub/dir/file.md", false],
    ["", false],
  ])("ignores %s → %s", (rel, expected) => {
    expect(shouldIgnorePath(rel)).toBe(expected);
  });
});

describe("isMarkdownFile", () => {
  test.each([
    ["x.md", true],
    ["x.markdown", true],
    ["x.MD", true],
    ["x.txt", false],
    ["foo", false],
  ])("%s → %s", (p, ok) => {
    expect(isMarkdownFile(p)).toBe(ok);
  });
});

describe("isIndexablePath", () => {
  const root = tmpRoot();
  const outside = tmpRoot();
  writeMd(outside, "target.md");
  for (const rel of [
    "a.md",
    "UPPER.MD",
    "long.Markdown",
    "notes/deep/n.md",
    "notes/plain.txt",
    "node_modules/pkg/n.md",
    "sub/node_modules/n.md",
    "real/inside.md",
    "file.md",
  ]) {
    writeMd(root, rel);
  }
  mkdirSync(join(root, "folder.md"));
  symlinkSync(join(outside, "target.md"), join(root, "link.md"));
  symlinkSync(join(root, "real"), join(root, "linked"));
  mkdirSync(join(root, ".obsidian"));
  writeMd(root, ".obsidian/x.md");
  writeMd(root, "notes/.hidden.md");

  test.each([
    ["a.md", true],
    ["UPPER.MD", true],
    ["long.Markdown", true],
    ["notes/deep/n.md", true],
    ["./a.md", false],
    ["notes//deep/n.md", false],
    ["notes/./deep/n.md", false],
    ["notes/plain.txt", false],
    [".obsidian/x.md", false],
    ["notes/.hidden.md", false],
    ["node_modules/pkg/n.md", false],
    ["sub/node_modules/n.md", false],
    ["link.md", false],
    ["linked/inside.md", false],
    ["folder.md", false],
    ["missing.md", false],
    ["file.md/child.md", false],
    ["../escape.md", false],
    ["/abs.md", false],
    ["", false],
  ])("%s → %s", async (rel, expected) => {
    expect(await isIndexablePath(root, rel)).toBe(expected);
  });
});

describe("walkVault", () => {
  test("yields markdown files only, skipping ignored dirs", () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    writeMd(root, "sub/b.md");
    writeMd(root, ".obsidian/skip.md");
    writeMd(root, "notes/c.markdown");
    writeFileSync(join(root, "x.txt"), "not md");
    const files = Array.from(walkVault(root));
    const rels = files.map((f: ScannerFile) => f.relPath).sort();
    expect(rels).toEqual(["a.md", "notes/c.markdown", "sub/b.md"]);
  });

  test("missing root yields nothing", () => {
    const files = Array.from(walkVault("/nonexistent-/ob-scanner-missing"));
    expect(files).toEqual([]);
  });

  test("a single regular note is walked exactly once", () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    const files = Array.from(walkVault(root));
    expect(files.length).toBe(1);
  });
});

describe("readIndexable", () => {
  test("reads an indexable note; a parent swapped or the leaf replaced between open and re-check is skipped", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ob-scanner-outside-"));
    writeFileSync(join(outside, "a.md"), "# OUTSIDE");
    const root = tmpRoot();
    writeMd(root, "notes/a.md", "# inside");
    expect(await readIndexable(root, "notes/a.md")).toBe("# inside");
    const swapped = await readIndexable(root, "notes/a.md", {
      afterOpen: async () => {
        renameSync(join(root, "notes"), join(root, "notes-real"));
        symlinkSync(outside, join(root, "notes"));
      },
    });
    expect(swapped).toBeNull();
    const root2 = tmpRoot();
    writeMd(root2, "a.md", "# first");
    const replaced = await readIndexable(root2, "a.md", {
      afterOpen: async () => {
        renameSync(join(root2, "a.md"), join(root2, "old.md"));
        writeFileSync(join(root2, "a.md"), "# second");
      },
    });
    expect(replaced).toBeNull();
    const root3 = tmpRoot();
    writeMd(root3, "a.md");
    writeMd(root3, "b.md");
    expect(
      await readIndexable(root3, "a.md", { afterOpen: async () => rmSync(join(root3, "a.md")) }),
    ).toBeNull();
    const fifo = await readIndexable(root3, "b.md", {
      afterOpen: async () => {
        rmSync(join(root3, "b.md"));
        expect(Bun.spawnSync(["mkfifo", join(root3, "b.md")]).exitCode).toBe(0);
      },
    });
    expect(fifo).toBeNull();
    expect(await readIndexable(root3, "missing.md")).toBeNull();
  });

  test("the time is taken from the open file before its content is read", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md", "# before");
    utimesSync(join(root, "a.md"), 1_700_000_000.25, 1_700_000_000.25);
    const before = statSync(join(root, "a.md")).mtimeMs;
    const note = await readIndexableNote(root, "a.md", {
      afterOpen: async () => {
        utimesSync(join(root, "a.md"), 1_800_000_000, 1_800_000_000);
      },
    });
    expect(note).toEqual({ content: "# before", mtimeMs: before });
    expect(await readIndexableNote(root, "missing.md")).toBeNull();
  });

  test("a read fault other than a non-indexable entry propagates", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    require("node:fs").chmodSync(join(root, "a.md"), 0o000);
    try {
      await expect(readIndexable(root, "a.md")).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      require("node:fs").chmodSync(join(root, "a.md"), 0o644);
    }
  });
});

describe("scanVault", () => {
  test("a note that became a FIFO after the walk is skipped and nothing blocks", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    const seen: string[] = [];
    const summary = await scanVault(
      root,
      async (f) => {
        seen.push(f.relPath);
      },
      {
        lookupFingerprint: async () => {
          rmSync(join(root, "a.md"));
          Bun.spawnSync(["mkfifo", join(root, "a.md")]);
          return undefined;
        },
      },
    );
    expect(seen).toEqual([]);
    expect(summary.errors).toBe(0);
  });

  test("a leaf or parent swapped for a symlink after the walk is never followed by the read", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ob-scanner-outside-"));
    writeFileSync(join(outside, "a.md"), "# OUTSIDE-CONTENT");
    for (const swap of ["leaf", "parent"] as const) {
      const root = tmpRoot();
      writeMd(root, "notes/a.md", "# inside");
      const seen: string[] = [];
      const summary = await scanVault(
        root,
        async (_f, content) => {
          seen.push(content);
        },
        {
          lookupFingerprint: async () => {
            if (swap === "leaf") {
              rmSync(join(root, "notes", "a.md"));
              symlinkSync(join(outside, "a.md"), join(root, "notes", "a.md"));
            } else {
              renameSync(join(root, "notes"), join(root, "notes-real"));
              symlinkSync(outside, join(root, "notes"));
            }
            return undefined;
          },
        },
      );
      expect([swap, seen]).toEqual([swap, []]);
      expect(summary.errors).toBe(0);
    }
  });

  test("a read fault other than a non-indexable entry is counted as an error", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    const summary = await scanVault(root, async () => undefined, {
      lookupFingerprint: async () => {
        require("node:fs").chmodSync(join(root, "a.md"), 0o000);
        return undefined;
      },
    });
    require("node:fs").chmodSync(join(root, "a.md"), 0o644);
    expect(summary.errors).toBe(1);
  });

  test("a file that stopped being indexable after the walk listed it is not processed", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    writeMd(root, "b.md");
    const seen: string[] = [];
    const summary = await scanVault(
      root,
      async (file) => {
        seen.push(file.relPath);
        require("node:fs").rmSync(join(root, file.relPath === "a.md" ? "b.md" : "a.md"));
      },
      { concurrency: 1 },
    );
    expect(seen.length).toBe(1);
    expect(summary).toEqual({ scanned: 1, skipped: 0, errors: 0 });
  });

  test("processes every markdown file with concurrency cap", async () => {
    const root = tmpRoot();
    for (let i = 0; i < 12; i++) writeMd(root, `notes/${i}.md`);
    const seen: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const summary = await scanVault(
      root,
      async (file) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        seen.push(file.relPath);
        inFlight--;
      },
      { concurrency: 3 },
    );
    expect(seen.length).toBe(12);
    expect(summary.scanned).toBe(12);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  test("default concurrency is 4", async () => {
    const root = tmpRoot();
    for (let i = 0; i < 6; i++) writeMd(root, `n${i}.md`);
    let inFlight = 0;
    let maxInFlight = 0;
    await scanVault(root, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    });
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  test("sha256 short-circuit skips matching files when mtime differs", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md", "same");
    writeMd(root, "b.md", "different");
    let processed = 0;
    const summary = await scanVault(
      root,
      async () => {
        processed++;
      },
      {
        statMtimeMs: async () => 0,
        readFile: async (p) => (p.endsWith("a.md") ? "same" : "different"),
        sha256: (c) => c,
        lookupFingerprint: async (rel) =>
          rel === "a.md" ? { mtimeMs: 1, sha256: "same" } : undefined,
      },
    );
    expect(processed).toBe(1);
    expect(summary.scanned).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.errors).toBe(0);
  });

  test("mtime gate skips files even without re-reading them", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md", "any content");
    let reads = 0;
    const summary = await scanVault(root, async () => undefined, {
      readFile: async () => {
        reads++;
        return "";
      },
      statMtimeMs: async () => 42,
      lookupFingerprint: async () => ({ mtimeMs: 42, sha256: "anything" }),
    });
    expect(reads).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(summary.scanned).toBe(0);
  });

  test("mtime gate compares whole milliseconds", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md", "any content");
    let reads = 0;
    const summary = await scanVault(root, async () => undefined, {
      readFile: async () => {
        reads++;
        return "";
      },
      statMtimeMs: async () => 42.875,
      lookupFingerprint: async () => ({ mtimeMs: 42, sha256: "anything" }),
    });
    expect(reads).toBe(0);
    expect(summary.skipped).toBe(1);
  });

  test("stat failure falls through to read+hash path", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md", "content");
    let processed = 0;
    const summary = await scanVault(
      root,
      async () => {
        processed++;
      },
      {
        statMtimeMs: async () => {
          throw new Error("stat boom");
        },
        readFile: async () => "content",
        sha256: () => "different-sha",
        lookupFingerprint: async () => ({ mtimeMs: 1, sha256: "stored-sha" }),
      },
    );
    expect(processed).toBe(1);
    expect(summary.scanned).toBe(1);
  });

  test("processor exceptions are counted as errors and don't halt the scan", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    writeMd(root, "b.md");
    let processed = 0;
    const summary = await scanVault(root, async (file) => {
      processed++;
      if (file.relPath === "a.md") throw new Error("boom");
    });
    expect(processed).toBe(2);
    expect(summary.errors).toBe(1);
    expect(summary.scanned).toBe(1);
  });

  test("a fingerprint the store cannot read fails the scan and stops it", async () => {
    const root = tmpRoot();
    for (let i = 0; i < 12; i++) writeMd(root, `n${i}.md`);
    let lookups = 0;
    let processed = 0;
    await expect(
      scanVault(
        root,
        async () => {
          processed++;
        },
        {
          concurrency: 2,
          lookupFingerprint: async () => {
            lookups++;
            throw new Error("table unreadable");
          },
        },
      ),
    ).rejects.toThrow("table unreadable");
    expect(processed).toBe(0);
    expect(lookups).toBeLessThanOrEqual(2);
  });

  test("uses default statMtimeMs (real fs.stat) when none injected", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md", "content");
    let processed = 0;
    const summary = await scanVault(
      root,
      async () => {
        processed++;
      },
      {
        readFile: async () => "content",
        sha256: () => "different-sha",
        lookupFingerprint: async () => ({ mtimeMs: 1, sha256: "stored" }),
      },
    );
    expect(processed).toBe(1);
    expect(summary.scanned).toBe(1);
  });

  test("clamps concurrency to ≥ 1", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    const summary = await scanVault(root, async () => undefined, { concurrency: 0 });
    expect(summary.scanned).toBe(1);
  });

  test("a read failure is handed to onReadError and still counted", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    writeMd(root, "b.md");
    const handed: [string, string][] = [];
    const summary = await scanVault(root, async () => undefined, {
      readFile: async (abs) => {
        if (abs.endsWith("a.md")) throw new Error("EIO");
        return "# B";
      },
      onReadError: async (file, error) => {
        handed.push([file.relPath, (error as Error).message]);
      },
    });
    expect(handed).toEqual([["a.md", "EIO"]]);
    expect(summary.errors).toBe(1);
    expect(summary.scanned).toBe(1);
  });

  test("readFile failure is counted as an error", async () => {
    const root = tmpRoot();
    writeMd(root, "a.md");
    const summary = await scanVault(root, async () => undefined, {
      readFile: async () => {
        throw new Error("nope");
      },
    });
    expect(summary.errors).toBe(1);
  });
});
