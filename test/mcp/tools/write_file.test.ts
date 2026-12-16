import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeMcpFixture, waitFor } from "../helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

test("write_file Markdown sets indexed=true (waits for indexer ready)", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-md" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: "# hi",
  });
  expect(r.isError).toBeUndefined();
  const parsed = r.parsed as { created: boolean; indexed: boolean };
  expect(parsed.created).toBe(true);
  expect(parsed.indexed).toBe(true);
});

test("write_file binary base64 round-trips", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-bin" });
  cleanup.push(fx.stop);
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "x.bin",
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
    contentType: "application/octet-stream",
  });
  expect(r.isError).toBeUndefined();
  const onDisk = readFileSync(join(fx.vaultRoot, "x.bin"));
  expect(Array.from(onDisk)).toEqual([1, 2, 3, 4, 5]);
});

test("write_file rejects unknown encoding via Zod", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-bad" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: "x",
    encoding: "rot13",
  });
  expect(r.isError).toBe(true);
  expect((r.parsed as { code: string }).code).toBe("invalid_input");
});

test("write_file with frontmatter on Markdown", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-fm" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: "body",
    frontmatter: { title: "hi" },
  });
  expect(r.isError).toBeUndefined();
  const onDisk = readFileSync(join(fx.vaultRoot, "n.md"), "utf8");
  expect(onDisk).toBe("---\ntitle: hi\n---\nbody");
});

test("write_file Markdown with base64 encoding decodes to UTF-8 text", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-md-b64" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: Buffer.from("# héllo", "utf8").toString("base64"),
    encoding: "base64",
  });
  expect(r.isError).toBeUndefined();
  expect(readFileSync(join(fx.vaultRoot, "n.md"), "utf8")).toContain("# héllo");
});

test("write_file raw text on a non-Markdown path is written as UTF-8 bytes", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-raw" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "notes.txt",
    content: "plain ✓",
    contentType: "text/plain",
  });
  expect(r.isError).toBeUndefined();
  expect(readFileSync(join(fx.vaultRoot, "notes.txt"), "utf8")).toBe("plain ✓");
});

test("write_file rejects content that is not valid base64 and writes nothing", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-bad-b64" });
  cleanup.push(fx.stop);
  for (const content of ["not base64!", "aGk", "aG k=", "aGk=\n"]) {
    const r = await fx.callTool("write_file", {
      vault: "v",
      path: "x.bin",
      content,
      encoding: "base64",
    });
    expect(r.isError).toBe(true);
    expect((r.parsed as { code: string }).code).toBe("invalid_input");
  }
  expect(existsSync(join(fx.vaultRoot, "x.bin"))).toBe(false);
});

test("write_file base64 to a Markdown path keeps every byte", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-md-bytes" });
  cleanup.push(fx.stop);
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x0d, 0x0a, 0xe9, 0x00, 0xff, 0x0a]);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
  });
  expect(r.isError).toBeUndefined();
  expect(new Uint8Array(readFileSync(join(fx.vaultRoot, "n.md")))).toEqual(bytes);
});

test("write_file frontmatter on a non-Markdown path is unsupported_media_type", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-fm-txt" });
  cleanup.push(fx.stop);
  const sent = [
    { encoding: "utf-8", content: "body" },
    { encoding: "base64", content: Buffer.from("body").toString("base64") },
    { encoding: "base64", content: Buffer.from([0x23, 0xe9, 0xff]).toString("base64") },
  ];
  for (const { encoding, content } of sent) {
    const r = await fx.callTool("write_file", {
      vault: "v",
      path: "notes.txt",
      content,
      encoding,
      frontmatter: { title: "hi" },
    });
    expect(r.isError).toBe(true);
    expect((r.parsed as { code: string }).code).toBe("unsupported_media_type");
  }
  expect(existsSync(join(fx.vaultRoot, "notes.txt"))).toBe(false);
});

test("write_file base64 with frontmatter on Markdown writes the decoded text", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-fm-b64" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: Buffer.from("# héllo", "utf8").toString("base64"),
    encoding: "base64",
    frontmatter: { title: "hi" },
  });
  expect(r.isError).toBeUndefined();
  const onDisk = readFileSync(join(fx.vaultRoot, "n.md"), "utf8");
  expect(onDisk).toBe("---\ntitle: hi\n---\n# héllo");
});

test("write_file base64 with frontmatter that is not UTF-8 is invalid_input", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-fm-b64-bad" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("write_file", {
    vault: "v",
    path: "n.md",
    content: Buffer.from([0x23, 0xe9]).toString("base64"),
    encoding: "base64",
    frontmatter: { title: "hi" },
  });
  expect(r.isError).toBe(true);
  expect((r.parsed as { code: string }).code).toBe("invalid_input");
  expect(existsSync(join(fx.vaultRoot, "n.md"))).toBe(false);
});

test("write_file checks vault, path and media type before the frontmatter text", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-order" });
  cleanup.push(fx.stop);
  const notUtf8 = Buffer.from([0x23, 0xe9]).toString("base64");
  const cases = [
    { vault: "nope", path: "n.md", code: "vault_not_found" },
    { vault: "v", path: "../n.md", code: "invalid_path" },
    { vault: "v", path: "n.txt", code: "unsupported_media_type" },
    { vault: "v", path: "n.md", code: "invalid_input" },
  ];
  for (const c of cases) {
    const r = await fx.callTool("write_file", {
      vault: c.vault,
      path: c.path,
      content: notUtf8,
      encoding: "base64",
      frontmatter: { title: "hi" },
    });
    expect(r.isError).toBe(true);
    expect((r.parsed as { code: string }).code).toBe(c.code);
  }
});

test("write_file invalid base64 is invalid_input whatever the path and frontmatter", async () => {
  const fx = await makeMcpFixture({ label: "tool-wf-bad-b64-fm" });
  cleanup.push(fx.stop);
  for (const path of ["n.md", "n.txt"]) {
    const r = await fx.callTool("write_file", {
      vault: "v",
      path,
      content: "not base64!",
      encoding: "base64",
      frontmatter: { title: "hi" },
    });
    expect(r.isError).toBe(true);
    expect((r.parsed as { code: string }).code).toBe("invalid_input");
  }
});
