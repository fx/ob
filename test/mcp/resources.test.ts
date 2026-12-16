import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  buildResourceHandler,
  decodeResourceCursor,
  encodeResourceCursor,
  parseObVaultUri,
} from "../../src/mcp/resources.ts";
import { listPaths } from "../../src/vault/paths.ts";
import type { VaultServiceDeps } from "../../src/vault/service.ts";
import { permissionDenied } from "../vault/helpers.ts";
import { makeMcpFixture, waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

describe("parseObVaultUri", () => {
  test("splits scheme/slug/path", () => {
    expect(parseObVaultUri("obvault://v/notes/x.md")).toEqual({
      slug: "v",
      path: "notes/x.md",
    });
  });

  test("rejects non-obvault scheme", () => {
    expect(() => parseObVaultUri("file:///etc/passwd")).toThrow(McpError);
  });

  test("rejects missing path", () => {
    expect(() => parseObVaultUri("obvault://v")).toThrow(McpError);
    expect(() => parseObVaultUri("obvault://v/")).toThrow(McpError);
    expect(() => parseObVaultUri("obvault:///x.md")).toThrow(McpError);
  });
});

describe("resource cursors", () => {
  test("undefined / empty → undefined", async () => {
    const fx = await makeMcpFixture({ label: "res-cur-empty" });
    cleanup.push(fx.stop);
    expect(decodeResourceCursor(fx.serviceDeps, undefined)).toBeUndefined();
    expect(decodeResourceCursor(fx.serviceDeps, "")).toBeUndefined();
  });

  test("round-trips a vault with and without an inner cursor", async () => {
    const fx = await makeMcpFixture({ label: "res-cur-trip" });
    cleanup.push(fx.stop);
    const d = fx.serviceDeps;
    expect(decodeResourceCursor(d, encodeResourceCursor(d, "v", null))).toEqual({
      slug: "v",
      innerCursor: undefined,
    });
    expect(decodeResourceCursor(d, encodeResourceCursor(d, "v", "inner"))).toEqual({
      slug: "v",
      innerCursor: "inner",
    });
  });

  test("a cursor no page produced is -32602, in any shape or from another scope", async () => {
    const fx = await makeMcpFixture({ label: "res-cur-forged" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "a.md"), "# a");
    writeFileSync(join(fx.vaultRoot, "b.md"), "# b");
    const d = fx.serviceDeps;
    const real = encodeResourceCursor(d, "v", null);
    const scoped = { ...d, linkScope: () => ({ root: fx.vaultRoot, prefix: "n" }) };
    const pathsCursor = (await listPaths(d, "v", { type: "file", limit: 1 })).nextCursor as string;
    const forged = [
      Buffer.from("v\0", "utf8").toString("base64"),
      Buffer.from("v", "utf8").toString("base64"),
      `${real}x`,
      `${Buffer.from("w\0", "utf8").toString("base64url")}${real.slice(real.indexOf("."))}`,
      encodeResourceCursor(scoped, "v", null),
      pathsCursor,
      "!!!",
    ];
    const handler = buildResourceHandler(d, () => ["v"]);
    for (const cursor of forged) {
      const err = await handler.list(cursor).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(-32602);
    }
    expect((await handler.list(real)).resources.map((r) => r.name)).toEqual(["a.md", "b.md"]);
  });
});

describe("resources/list", () => {
  test("returns Markdown documents under obvault://", async () => {
    const fx = await makeMcpFixture({ label: "res-list" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "a.md"), "# a");
    writeFileSync(join(fx.vaultRoot, "b.md"), "# b");
    writeFileSync(join(fx.vaultRoot, "binary.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const list = await fx.resources.list(undefined);
    const uris = list.resources.map((r) => r.uri);
    expect(uris).toContain("obvault://v/a.md");
    expect(uris).toContain("obvault://v/b.md");
    expect(uris.some((u) => u.endsWith(".png"))).toBe(false);
    for (const r of list.resources) expect(r.mimeType).toBe("text/markdown");
  });

  test("empty when no vaults configured", async () => {
    const fx = await makeMcpFixture({ label: "res-empty", slugs: [] });
    cleanup.push(fx.stop);
    const list = await fx.resources.list(undefined);
    expect(list.resources).toEqual([]);
    const forged = await fx.resources.list("!!!").catch((e: unknown) => e);
    expect(forged).toBeInstanceOf(McpError);
    expect((forged as McpError).code).toBe(-32602);
  });

  test("propagates nextCursor when a vault page is full (within-slug pagination)", async () => {
    const fx = await makeMcpFixture({ label: "res-page-within" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "a.md"), "1");
    writeFileSync(join(fx.vaultRoot, "b.md"), "2");
    writeFileSync(join(fx.vaultRoot, "c.md"), "3");
    const small = buildResourceHandler(fx.serviceDeps, () => ["v"], 1);
    const page = await small.list(undefined);
    expect(page.resources).toHaveLength(1);
    expect(page.nextCursor).toBeDefined();
    const dec = decodeResourceCursor(fx.serviceDeps, page.nextCursor);
    expect(dec?.slug).toBe("v");
    expect(dec?.innerCursor).toBeDefined();
  });

  test("paginates across pages within a vault using a cursor", async () => {
    const fx = await makeMcpFixture({ label: "res-page" });
    cleanup.push(fx.stop);
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(fx.vaultRoot, `note-${i}.md`), `# ${i}`);
    }
    const first = await buildResourceHandler(fx.serviceDeps, () => ["v"], 1).list(undefined);
    expect(first.resources.map((r) => r.name)).toEqual(["note-0.md"]);
    const after = await fx.resources.list(first.nextCursor);
    expect(after.resources.map((r) => r.name)).toEqual([
      "note-1.md",
      "note-2.md",
      "note-3.md",
      "note-4.md",
    ]);
  });

  test("advances to the next slug when a vault is exhausted", async () => {
    const fx = await makeMcpFixture({ label: "res-multi", slugs: ["a", "b"] });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.dataDir, "vaults", "b", "only.md"), "# only");
    const page1 = await fx.resources.list(undefined);
    expect(page1.resources).toEqual([]);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await fx.resources.list(page1.nextCursor);
    expect(page2.resources.map((r) => r.uri)).toEqual(["obvault://b/only.md"]);
  });

  test("a page of only non-Markdown files is empty but still carries a cursor", async () => {
    const fx = await makeMcpFixture({ label: "res-nonmd" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "a.png"), new Uint8Array([0x89]));
    writeFileSync(join(fx.vaultRoot, "b.pdf"), new Uint8Array([0x25]));
    writeFileSync(join(fx.vaultRoot, "c.md"), "# c");
    mkdirSync(join(fx.vaultRoot, "folders-are-not-resources"));
    const small = buildResourceHandler(fx.serviceDeps, () => ["v"], 2);
    const page1 = await small.list(undefined);
    expect(page1.resources).toEqual([]);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await small.list(page1.nextCursor);
    expect(page2.resources.map((r) => r.name)).toEqual(["c.md"]);
    expect(page2.nextCursor).toBeUndefined();
  });

  test("pages follow the segment order, so a sibling between a folder's notes is not skipped", async () => {
    const fx = await makeMcpFixture({ label: "res-skip" });
    cleanup.push(fx.stop);
    mkdirSync(join(fx.vaultRoot, "a"));
    writeFileSync(join(fx.vaultRoot, "a", "x.md"), "# x");
    writeFileSync(join(fx.vaultRoot, "a", "y.md"), "# y");
    writeFileSync(join(fx.vaultRoot, "a-b.md"), "# ab");
    const small = buildResourceHandler(fx.serviceDeps, () => ["v"], 1);
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await small.list(cursor);
      names.push(...page.resources.map((r) => r.name));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(names).toEqual(["a/x.md", "a/y.md", "a-b.md"]);
  });

  test("the multi-vault hand-off follows a full page to the next vault", async () => {
    const fx = await makeMcpFixture({ label: "res-handoff", slugs: ["a", "b"] });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.dataDir, "vaults", "a", "one.md"), "# 1");
    writeFileSync(join(fx.dataDir, "vaults", "a", "two.md"), "# 2");
    writeFileSync(join(fx.dataDir, "vaults", "b", "three.md"), "# 3");
    const small = buildResourceHandler(fx.serviceDeps, () => ["a", "b"], 2);
    const p1 = await small.list(undefined);
    expect(p1.resources.map((r) => r.uri)).toEqual(["obvault://a/one.md", "obvault://a/two.md"]);
    expect(decodeResourceCursor(fx.serviceDeps, p1.nextCursor)).toEqual({
      slug: "b",
      innerCursor: undefined,
    });
    const p2 = await small.list(p1.nextCursor);
    expect(p2.resources.map((r) => r.uri)).toEqual(["obvault://b/three.md"]);
    expect(p2.nextCursor).toBeUndefined();
  });

  test("stale cursor naming an unknown slug returns empty", async () => {
    const fx = await makeMcpFixture({ label: "res-stale" });
    cleanup.push(fx.stop);
    const stale = encodeResourceCursor(fx.serviceDeps, "ghost", null);
    const list = await fx.resources.list(stale);
    expect(list.resources).toEqual([]);
  });

  test("a listing failure is -32603 with a fixed message", async () => {
    const fx = await makeMcpFixture({ label: "res-list-fail" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "a.md"), "# a");
    const deps: VaultServiceDeps = {
      ...fx.serviceDeps,
      hooks: {
        beforeListRead: async (): Promise<void> => {
          throw new Error(`boom ${fx.dataDir}`);
        },
      },
    };
    const err = await buildResourceHandler(deps, () => ["v"])
      .list(undefined)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(-32603);
    expect((err as McpError).message).not.toContain(fx.dataDir);
  });

  test("an unreadable note never makes another page, and is skipped with one warning", async () => {
    const fx = await makeMcpFixture({ label: "res-unreadable" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "a.md"), "# a");
    writeFileSync(join(fx.vaultRoot, "z.md"), "# z");
    const warned: unknown[] = [];
    const noop = (): void => {};
    const deps: VaultServiceDeps = {
      ...fx.serviceDeps,
      logger: {
        trace: noop,
        debug: noop,
        info: noop,
        error: noop,
        warn: (_m, f) => {
          warned.push(f);
        },
      },
      hooks: {
        beforeListRead: async (p: string): Promise<void> => {
          if (p === "z.md") throw permissionDenied(join(fx.vaultRoot, p));
        },
      },
    };
    const page = await buildResourceHandler(deps, () => ["v"], 1).list(undefined);
    expect(page).toEqual({
      resources: [{ uri: "obvault://v/a.md", name: "a.md", mimeType: "text/markdown" }],
    });
    expect(warned).toEqual([
      { vault: "v", path: "z.md", error: expect.stringContaining("EACCES") },
    ]);
  });
});

describe("resources/read", () => {
  test("returns Markdown text with text/markdown mime", async () => {
    const fx = await makeMcpFixture({ label: "res-read" });
    cleanup.push(fx.stop);
    await waitFor(() => fx.indexer.status("v")?.state === "ready");
    writeFileSync(join(fx.vaultRoot, "x.md"), "# hi\nbody");
    const read = await fx.resources.read("obvault://v/x.md");
    expect(read.contents).toHaveLength(1);
    const c = read.contents[0];
    expect(c.uri).toBe("obvault://v/x.md");
    expect(c.mimeType).toBe("text/markdown");
    expect(c.text).toBe("# hi\nbody");
  });

  test("rejects non-Markdown URIs with not_found", async () => {
    const fx = await makeMcpFixture({ label: "res-nonmd" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "data.png"), new Uint8Array([0]));
    let err: unknown;
    try {
      await fx.resources.read("obvault://v/data.png");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(McpError);
    const m = err as McpError;
    expect((m.data as { code: string } | undefined)?.code).toBe("not_found");
  });

  test("unknown vault → not_found", async () => {
    const fx = await makeMcpFixture({ label: "res-unknown" });
    cleanup.push(fx.stop);
    let err: unknown;
    try {
      await fx.resources.read("obvault://ghost/x.md");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(McpError);
    expect(((err as McpError).data as { code: string }).code).toBe("not_found");
  });

  test("unknown URI scheme → not_found", async () => {
    const fx = await makeMcpFixture({ label: "res-bad-uri" });
    cleanup.push(fx.stop);
    let err: unknown;
    try {
      await fx.resources.read("file:///etc/passwd");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(McpError);
    expect(((err as McpError).data as { code: string }).code).toBe("not_found");
  });

  test("missing file → not_found", async () => {
    const fx = await makeMcpFixture({ label: "res-missing" });
    cleanup.push(fx.stop);
    let err: unknown;
    try {
      await fx.resources.read("obvault://v/missing.md");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(McpError);
    expect(((err as McpError).data as { code: string }).code).toBe("not_found");
  });

  test("an untyped read failure is an internal error with a fixed message, not not_found", async () => {
    const fx = await makeMcpFixture({ label: "res-untyped" });
    cleanup.push(fx.stop);
    writeFileSync(join(fx.vaultRoot, "eio.md"), "x");
    const open = spyOn(fs, "open").mockImplementation((() =>
      Promise.reject(
        Object.assign(new Error("EIO: i/o error"), { code: "EIO" }),
      )) as typeof fs.open);
    let err: unknown;
    try {
      await fx.resources.read("obvault://v/eio.md");
    } catch (e) {
      err = e;
    } finally {
      open.mockRestore();
    }
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(-32603);
    expect((err as McpError).data).toBeUndefined();
    expect((err as McpError).message).toContain("internal server error");
    expect((err as McpError).message).not.toContain("EIO");
  });
});
