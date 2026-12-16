import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlreadyExistsError, InvalidPathError } from "../../src/errors.ts";
import { copyPath } from "../../src/vault/copy.ts";
import {
  type VaultServiceDeps,
  appendFile,
  patchFile,
  readFile,
  sha256,
  writeFile,
} from "../../src/vault/files.ts";
import { createFolder } from "../../src/vault/folders.ts";
import type { GuardSite, PublishSite } from "../../src/vault/guarded.ts";
import { nextWaiter, pathLockKey, withPathLock } from "../../src/vault/lock.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { deletePath, movePath } from "../../src/vault/paths.ts";
import { publishFile } from "../../src/vault/publish.ts";
import { type VaultFixture, guardAt, makeVaultFixture } from "./helpers.ts";

function put(root: string, rel: string, content = "x"): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

const read = (root: string, rel: string): string => readFileSync(join(root, rel), "utf8");

function tree(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[]).sort();
}

function outsideDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ob-outside-"));
  writeFileSync(join(dir, "keep.md"), "OUTSIDE");
  return dir;
}

function errno(code: string): Error {
  return Object.assign(new Error(`${code}: injected`), { code });
}

type Step = (site: GuardSite, paths: readonly string[]) => Promise<void> | void;

function stepping(fx: VaultFixture, step: Step): VaultServiceDeps {
  return { ...fx.deps, hooks: { beforeStep: async (site, paths) => step(site, paths) } };
}

function swapForSymlink(root: string, folder: string, outside: string): void {
  renameSync(join(root, folder), join(root, `${folder}-real`));
  symlinkSync(outside, join(root, folder));
}

async function whileLocked<T>(
  fx: VaultFixture,
  rel: string,
  during: () => void,
  op: () => Promise<T>,
): Promise<{ result: Promise<T> }> {
  const key = pathLockKey(fx.root, vaultPath(rel));
  const waiting = nextWaiter(key);
  let release!: () => void;
  const held = withPathLock(
    key,
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  const result = op();
  result.catch(() => undefined);
  await Promise.race([
    waiting,
    result.then(
      () => Promise.reject(new Error("the operation finished without waiting on the lock")),
      (e: unknown) => Promise.reject(e),
    ),
  ]);
  during();
  release();
  await held;
  return { result };
}

const LONG_NAME = `${"n".repeat(252)}.md`;

describe("a parent swapped for a symlink while a write waits for its lock", () => {
  const cases: [string, (fx: VaultFixture) => Promise<unknown>][] = [
    ["PUT", (fx) => writeFile(fx.deps, fx.slug, "d/x.md", { kind: "markdown", content: "NEW" })],
    ["PATCH", (fx) => patchFile(fx.deps, fx.slug, "d/x.md", { edits: [{ old: "OLD", new: "N" }] })],
    [":append", (fx) => appendFile(fx.deps, fx.slug, "d/x.md", new TextEncoder().encode("N"))],
    ["folder creation", (fx) => createFolder(fx.deps, fx.slug, "d/x.md")],
  ];
  for (const [name, op] of cases) {
    test(`${name} is invalid_path and creates nothing outside the vault`, async () => {
      const fx = makeVaultFixture();
      const out = outsideDir();
      writeFileSync(join(out, "x.md"), "OLD");
      mkdirSync(join(fx.root, "d"));
      if (name !== "folder creation" && name !== "PUT") put(fx.root, "d/x.md", "OLD");
      const { result } = await whileLocked(
        fx,
        "d/x.md",
        () => swapForSymlink(fx.root, "d", out),
        () => op(fx),
      );
      await expect(result).rejects.toBeInstanceOf(InvalidPathError);
      expect(readdirSync(out).sort()).toEqual(["keep.md", "x.md"]);
      expect(read(out, "x.md")).toBe("OLD");
      expect(fx.calls.reindex).toEqual([]);
    });
  }
});

describe("a source's parent swapped for a symlink while a path operation waits for its lock", () => {
  type Op = (deps: VaultServiceDeps, slug: string) => Promise<unknown>;
  const cases: [string, string, Op][] = [
    [
      "folder copy",
      "d/src",
      (d, s) => copyPath(d, s, "d/src", { destination: "new/dst", recursive: true }),
    ],
    ["file copy", "d/src/f.md", (d, s) => copyPath(d, s, "d/src/f.md", { destination: "new/dst" })],
    ["folder move", "d/src", (d, s) => movePath(d, s, "d/src", { destination: "new/dst" })],
    ["file move", "d/src/f.md", (d, s) => movePath(d, s, "d/src/f.md", { destination: "new/dst" })],
    ["folder delete", "d/src", (d, s) => deletePath(d, s, "d/src", { recursive: true })],
    ["file delete", "d/src/f.md", (d, s) => deletePath(d, s, "d/src/f.md")],
  ];
  for (const [name, source, op] of cases) {
    test(`${name} is invalid_path before it takes any step`, async () => {
      const fx = makeVaultFixture();
      const out = outsideDir();
      put(out, "src/f.md", "OUTSIDE");
      put(fx.root, "d/src/f.md", "INSIDE");
      const steps: GuardSite[] = [];
      const deps = stepping(fx, (site) => {
        steps.push(site);
      });
      const { result } = await whileLocked(
        fx,
        source,
        () => swapForSymlink(fx.root, "d", out),
        () => op(deps, fx.slug),
      );
      await expect(result).rejects.toBeInstanceOf(InvalidPathError);
      expect({ name, steps }).toEqual({ name, steps: [] });
      expect(existsSync(join(fx.root, "new"))).toBe(false);
      expect(tree(out)).toEqual(["keep.md", "src", "src/f.md"]);
      expect(read(join(fx.root, "d-real"), "src/f.md")).toBe("INSIDE");
    });
  }
});

describe("a failure injected at any step leaves the folder listing unchanged", () => {
  const writeSites = [
    "parents.mkdir",
    "write.openTmp",
    "write.writeTmp",
    "write.statTmp",
    "write.rename",
  ] as const;
  for (const site of writeSites) {
    test(`PUT failing at ${site}`, async () => {
      const fx = makeVaultFixture();
      put(fx.root, "keep.md", "K");
      const before = tree(fx.root);
      const deps = stepping(fx, (s) => {
        if (s === site) throw errno("EIO");
      });
      await expect(
        writeFile(deps, fx.slug, "new/deep/x.md", { kind: "markdown", content: "X" }),
      ).rejects.toMatchObject({ code: "EIO" });
      expect(tree(fx.root)).toEqual(before);
    });
  }

  for (const site of ["write.read", "write.openTmp", "write.writeTmp", "write.rename"] as const) {
    test(`PATCH and :append failing at ${site}`, async () => {
      const fx = makeVaultFixture();
      put(fx.root, "n/x.md", "OLD");
      const before = tree(fx.root);
      const deps = stepping(fx, (s) => {
        if (s === site) throw errno("EIO");
      });
      await expect(
        patchFile(deps, fx.slug, "n/x.md", { edits: [{ old: "OLD", new: "NEW" }] }),
      ).rejects.toMatchObject({ code: "EIO" });
      await expect(
        appendFile(deps, fx.slug, "n/x.md", new TextEncoder().encode("!")),
      ).rejects.toMatchObject({ code: "EIO" });
      expect(tree(fx.root)).toEqual(before);
      expect(read(fx.root, "n/x.md")).toBe("OLD");
    });
  }

  for (const site of ["parents.mkdir", "folder.mkdir"] as const) {
    test(`folder creation failing at ${site}`, async () => {
      const fx = makeVaultFixture();
      put(fx.root, "keep.md", "K");
      const before = tree(fx.root);
      let failed = false;
      const deps = stepping(fx, (s) => {
        if (s !== site || failed) return;
        failed = true;
        throw errno("EIO");
      });
      await expect(createFolder(deps, fx.slug, "a/b/c")).rejects.toMatchObject({ code: "EIO" });
      expect(tree(fx.root)).toEqual(before);
    });
  }
});

describe("PUT onto a folder", () => {
  test("is invalid_path and leaves nothing behind", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "notes", "dir.md"), { recursive: true });
    const before = tree(fx.root);
    await expect(
      writeFile(fx.deps, fx.slug, "notes/dir.md", { kind: "markdown", content: "X" }),
    ).rejects.toBeInstanceOf(InvalidPathError);
    expect(tree(fx.root)).toEqual(before);
  });

  test("a folder that appears after the check is invalid_path and leaves no temp file", async () => {
    const fx = makeVaultFixture();
    const deps = stepping(fx, (site, paths) => {
      if (site === "write.rename") mkdirSync(paths[1] as string);
    });
    await expect(
      writeFile(deps, fx.slug, "x.md", { kind: "markdown", content: "X" }),
    ).rejects.toBeInstanceOf(InvalidPathError);
    expect(tree(fx.root)).toEqual(["x.md"]);
  });

  test("a copy onto a folder that appears after the check is already_exists", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "a.md", "A");
    put(fx.root, "b.md", "B");
    const deps = stepping(fx, (site, paths) => {
      if (site !== "copy.rename") return;
      rmSync(paths[1] as string);
      mkdirSync(paths[1] as string);
    });
    await expect(
      copyPath(deps, fx.slug, "a.md", { destination: "b.md", overwrite: true }),
    ).rejects.toBeInstanceOf(AlreadyExistsError);
    expect(tree(fx.root)).toEqual(["a.md", "b.md"]);
  });
});

describe("folders and FIFOs in place of a file", () => {
  test("GET, PATCH and :append on a folder are invalid_path", async () => {
    const fx = makeVaultFixture();
    mkdirSync(join(fx.root, "notes.md"));
    await expect(readFile(fx.deps, fx.slug, "notes.md")).rejects.toBeInstanceOf(InvalidPathError);
    await expect(
      patchFile(fx.deps, fx.slug, "notes.md", { edits: [{ old: "a", new: "b" }] }),
    ).rejects.toBeInstanceOf(InvalidPathError);
    await expect(
      appendFile(fx.deps, fx.slug, "notes.md", new TextEncoder().encode("x")),
    ).rejects.toBeInstanceOf(InvalidPathError);
  });

  test("a FIFO does not hang a read, a patch or an append", async () => {
    const fx = makeVaultFixture();
    const made = spawnSync("mkfifo", [join(fx.root, "pipe.md")]);
    expect(made.status).toBe(0);
    await expect(readFile(fx.deps, fx.slug, "pipe.md")).rejects.toBeInstanceOf(InvalidPathError);
    await expect(
      patchFile(fx.deps, fx.slug, "pipe.md", { edits: [{ old: "a", new: "b" }] }),
    ).rejects.toBeInstanceOf(InvalidPathError);
    await expect(
      appendFile(fx.deps, fx.slug, "pipe.md", new TextEncoder().encode("x")),
    ).rejects.toBeInstanceOf(InvalidPathError);
  });

  test("a FIFO that appears while a PUT waits for its lock is refused, not replaced", async () => {
    const fx = makeVaultFixture();
    const { result } = await whileLocked(
      fx,
      "pipe.md",
      () => expect(spawnSync("mkfifo", [join(fx.root, "pipe.md")]).status).toBe(0),
      () => writeFile(fx.deps, fx.slug, "pipe.md", { kind: "markdown", content: "X" }),
    );
    await expect(result).rejects.toBeInstanceOf(InvalidPathError);
    expect(lstatSync(join(fx.root, "pipe.md")).isFIFO()).toBe(true);
    expect(readdirSync(fx.root)).toEqual(["pipe.md"]);
  });

  test("a FIFO that appears while a delete waits for its lock is refused, not removed", async () => {
    const fx = makeVaultFixture();
    put(fx.root, "pipe.md", "X");
    const { result } = await whileLocked(
      fx,
      "pipe.md",
      () => {
        unlinkSync(join(fx.root, "pipe.md"));
        expect(spawnSync("mkfifo", [join(fx.root, "pipe.md")]).status).toBe(0);
      },
      () => deletePath(fx.deps, fx.slug, "pipe.md"),
    );
    await expect(result).rejects.toBeInstanceOf(InvalidPathError);
    expect(lstatSync(join(fx.root, "pipe.md")).isFIFO()).toBe(true);
  });

  test("a segment over 255 bytes is invalid_path on every file operation", async () => {
    const fx = makeVaultFixture();
    const long = `${"é".repeat(127)}x.md`;
    const ops: (() => Promise<unknown>)[] = [
      () => readFile(fx.deps, fx.slug, long),
      () => writeFile(fx.deps, fx.slug, long, { kind: "markdown", content: "x" }),
      () => patchFile(fx.deps, fx.slug, long, { edits: [{ old: "a", new: "b" }] }),
      () => appendFile(fx.deps, fx.slug, long, new TextEncoder().encode("x")),
      () => createFolder(fx.deps, fx.slug, `d/${long}`),
    ];
    for (const op of ops) await expect(op()).rejects.toBeInstanceOf(InvalidPathError);
  });
});

describe("a 255-byte name", () => {
  test("can be written, copied and link-rewritten", async () => {
    const fx = makeVaultFixture();
    expect(Buffer.byteLength(LONG_NAME)).toBe(255);
    await writeFile(fx.deps, fx.slug, `a/${LONG_NAME}`, { kind: "markdown", content: "[[t]]" });
    await copyPath(fx.deps, fx.slug, `a/${LONG_NAME}`, { destination: `b/${LONG_NAME}` });
    put(fx.root, "t.md", "T");
    const res = await movePath(fx.deps, fx.slug, "t.md", { destination: "u.md" });
    expect(res.links?.failed).toEqual([]);
    expect(read(fx.root, `a/${LONG_NAME}`)).toBe("[[u]]");
    expect(read(fx.root, `b/${LONG_NAME}`)).toBe("[[u]]");
    expect(readdirSync(join(fx.root, "a"))).toEqual([LONG_NAME]);
  });
});

describe("response metadata describes the published bytes", () => {
  test("a file deleted during the reindex still answers 200 with its metadata", async () => {
    const fx = makeVaultFixture();
    const deps: VaultServiceDeps = {
      ...fx.deps,
      indexer: {
        ...fx.deps.indexer,
        reindex: async (s, p) => {
          unlinkSync(join(fx.root, p));
          return fx.deps.indexer.reindex(s, p);
        },
      },
    };
    const bytes = new TextEncoder().encode("published");
    const res = await writeFile(deps, fx.slug, "gone.txt", {
      kind: "raw",
      contentType: "text/plain",
      bytes,
    });
    expect(existsSync(join(fx.root, "gone.txt"))).toBe(false);
    expect(res).toMatchObject({ path: "gone.txt", size: 9, sha256: sha256(bytes), created: true });
    expect(res.mtimeMs).toBeGreaterThan(0);
    put(fx.root, "p.md", "OLD");
    const patched = await patchFile(deps, fx.slug, "p.md", {
      edits: [{ old: "OLD", new: "NEWER" }],
    });
    expect(patched.size).toBe(5);
    put(fx.root, "q.md", "Q");
    const appended = await appendFile(deps, fx.slug, "q.md", new TextEncoder().encode("12"));
    expect(appended.size).toBe(3);
  });
});

describe("a temp file left behind by a failed publish", () => {
  const cases: [PublishSite, (fx: VaultFixture, deps: VaultServiceDeps) => Promise<unknown>][] = [
    ["write", (fx, d) => writeFile(d, fx.slug, "x.md", { kind: "markdown", content: "X" })],
    ["copy", (fx, d) => copyPath(d, fx.slug, "a.md", { destination: "x.md" })],
    ["rewrite", (fx, d) => movePath(d, fx.slug, "a.md", { destination: "b.md" })],
  ];
  const temps = (root: string): string[] =>
    readdirSync(root).filter((n) => /^\.[0-9a-f-]+\.tmp$/.test(n));
  const tempWarnings = (fx: VaultFixture) =>
    fx.logCalls.warn.filter((w) => typeof w.fields?.temp === "string");

  for (const [site, op] of cases) {
    test(`${site}: a temp it cannot remove after a failed stat is reported, and the stat error stands`, async () => {
      const fx = makeVaultFixture();
      put(fx.root, "a.md", "A");
      put(fx.root, "n.md", "[[a]]");
      const deps = stepping(fx, (at) => {
        if (at === `${site}.statTmp`) throw errno("EIO");
        if (at === `${site}.unlinkTmp`) throw errno("EACCES");
      });
      const outcome = await op(fx, deps).then(
        (r) => r,
        (e: unknown) => e,
      );
      if (site === "rewrite") {
        expect((outcome as { links: { failed: { path: string }[] } }).links.failed).toEqual([
          expect.objectContaining({ path: "n.md" }),
        ]);
      } else {
        expect(outcome).toMatchObject({ code: "EIO" });
      }
      const left = temps(fx.root);
      expect(left).toHaveLength(1);
      expect(tempWarnings(fx)).toEqual([
        {
          msg: expect.any(String),
          fields: expect.objectContaining({
            vault: fx.slug,
            temp: left[0],
            error: expect.stringContaining("EACCES"),
          }),
        },
      ]);
    });

    test(`${site}: a temp already gone after a failed stat is not reported`, async () => {
      const fx = makeVaultFixture();
      put(fx.root, "a.md", "A");
      put(fx.root, "n.md", "[[a]]");
      const deps = stepping(fx, (at, paths) => {
        if (at !== `${site}.statTmp`) return;
        unlinkSync(paths[0] as string);
        throw errno("EIO");
      });
      await op(fx, deps).catch(() => undefined);
      expect(temps(fx.root)).toEqual([]);
      expect(tempWarnings(fx)).toEqual([]);
    });
  }
});

describe("publishFile", () => {
  test("a temp file whose stat fails is removed", async () => {
    const fx = makeVaultFixture();
    const deps = stepping(fx, (site) => {
      if (site === "rewrite.statTmp") throw errno("EIO");
    });
    await expect(
      publishFile({
        g: guardAt(fx.root, deps.hooks),
        site: "rewrite",
        dstAbs: join(fx.root, "x.md"),
        dst: "x.md",
        bytes: new Uint8Array([1]),
        replace: true,
        uuid: () => "u",
        onTempLeft: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(readdirSync(fx.root)).toEqual([]);
  });
});

test("a path the filesystem calls too long under a deep vault root is invalid_path on every operation", async () => {
  const fx = makeVaultFixture();
  let root = fx.root;
  while (root.length < 3700) root = join(root, "d".repeat(200));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "s.md"), "S");
  const deps: VaultServiceDeps = {
    ...fx.deps,
    vault: (s) => (s === fx.slug ? { slug: fx.slug, name: fx.slug, root } : null),
  };
  const rel = `${"n".repeat(250)}/${"m".repeat(250)}.md`;
  const ops: [string, () => Promise<unknown>][] = [
    ["read", () => readFile(deps, fx.slug, rel)],
    ["write", () => writeFile(deps, fx.slug, rel, { kind: "markdown", content: "x" })],
    ["patch", () => patchFile(deps, fx.slug, rel, { edits: [{ old: "a", new: "b" }] })],
    ["append", () => appendFile(deps, fx.slug, rel, new TextEncoder().encode("x"))],
    ["folder", () => createFolder(deps, fx.slug, rel)],
    ["delete", () => deletePath(deps, fx.slug, rel)],
    ["move to", () => movePath(deps, fx.slug, "s.md", { destination: rel })],
    ["copy to", () => copyPath(deps, fx.slug, "s.md", { destination: rel })],
    ["move from", () => movePath(deps, fx.slug, rel, { destination: "t.md" })],
    ["copy from", () => copyPath(deps, fx.slug, rel, { destination: "t.md" })],
  ];
  for (const [name, op] of ops) {
    const err = await op().then(
      () => null,
      (e: unknown) => e,
    );
    expect({ name, invalidPath: err instanceof InvalidPathError }).toEqual({
      name,
      invalidPath: true,
    });
  }
  expect(readdirSync(root)).toEqual(["s.md"]);
});
