import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callMcp, callRestJson, makeParityFixture, waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

test("patch_file single-edit parity", async () => {
  const fx = await makeParityFixture({ label: "p-pf-ok" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  writeFileSync(join(fx.vaultRoot, "m.md"), "foo\nbody\n");
  writeFileSync(join(fx.vaultRoot, "r.md"), "foo\nbody\n");
  const mcp = await callMcp(fx, "patch_file", {
    vault: "v",
    path: "m.md",
    edits: [{ old: "foo", new: "bar" }],
  });
  const rest = await callRestJson(fx, "PATCH", "/v1/vaults/v/files/r.md", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ edits: [{ old: "foo", new: "bar" }] }),
  });
  expect(mcp.isError).toBe(false);
  expect(rest.isError).toBe(false);
  expect((mcp.body as { edits: number }).edits).toBe(1);
  expect((rest.body as { edits: number }).edits).toBe(1);
  expect(readFileSync(join(fx.vaultRoot, "m.md"), "utf8")).toBe("bar\nbody\n");
  expect(readFileSync(join(fx.vaultRoot, "r.md"), "utf8")).toBe("bar\nbody\n");
});

test("patch_file ambiguous abort parity", async () => {
  const fx = await makeParityFixture({ label: "p-pf-amb" });
  cleanup.push(fx.stop);
  writeFileSync(join(fx.vaultRoot, "x.md"), "foo\nfoo\n");
  const mcp = await callMcp(fx, "patch_file", {
    vault: "v",
    path: "x.md",
    edits: [{ old: "foo", new: "bar" }],
  });
  const rest = await callRestJson(fx, "PATCH", "/v1/vaults/v/files/x.md", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ edits: [{ old: "foo", new: "bar" }] }),
  });
  expect(mcp.isError).toBe(true);
  expect(rest.isError).toBe(true);
  expect((mcp.body as { code: string }).code).toBe("patch_ambiguous");
  expect((rest.body as { code: string }).code).toBe("patch_ambiguous");
  expect((mcp.body as { details: { editIndex: number; occurrences: number } }).details).toEqual({
    editIndex: 0,
    occurrences: 2,
  });
  expect((rest.body as { details: { editIndex: number; occurrences: number } }).details).toEqual({
    editIndex: 0,
    occurrences: 2,
  });
});

test("patch_file binary rejection parity", async () => {
  const fx = await makeParityFixture({ label: "p-pf-bin" });
  cleanup.push(fx.stop);
  writeFileSync(join(fx.vaultRoot, "i.png"), new Uint8Array([0]));
  const mcp = await callMcp(fx, "patch_file", {
    vault: "v",
    path: "i.png",
    edits: [{ old: "x", new: "y" }],
  });
  const rest = await callRestJson(fx, "PATCH", "/v1/vaults/v/files/i.png", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ edits: [{ old: "x", new: "y" }] }),
  });
  expect((mcp.body as { code: string }).code).toBe((rest.body as { code: string }).code);
  expect((mcp.body as { code: string }).code).toBe("unsupported_media_type");
});

test("patch_file missing file parity", async () => {
  const fx = await makeParityFixture({ label: "p-pf-404" });
  cleanup.push(fx.stop);
  const mcp = await callMcp(fx, "patch_file", {
    vault: "v",
    path: "missing.md",
    edits: [{ old: "a", new: "b" }],
  });
  const rest = await callRestJson(fx, "PATCH", "/v1/vaults/v/files/missing.md", {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ edits: [{ old: "a", new: "b" }] }),
  });
  expect((mcp.body as { code: string }).code).toBe((rest.body as { code: string }).code);
  expect((mcp.body as { code: string }).code).toBe("not_found");
});

async function patchBoth(
  fx: Awaited<ReturnType<typeof makeParityFixture>>,
  edits: { old: string; new: string; replaceAll?: boolean }[],
  mcpPath: string,
  restPath: string,
) {
  const mcp = await callMcp(fx, "patch_file", { vault: "v", path: mcpPath, edits });
  const rest = await callRestJson(fx, "PATCH", `/v1/vaults/v/files/${restPath}`, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ edits }),
  });
  return { mcp, rest };
}

test("patch_file replacement text is literal on both adapters", async () => {
  const fx = await makeParityFixture({ label: "p-pf-dollar" });
  cleanup.push(fx.stop);
  const forms = ["$$", "$&", "$`", "$'", "$1", "$<name>", "$$5 [$&] $`"];
  for (const replaceAll of [false, true]) {
    for (const [i, form] of forms.entries()) {
      const m = `m-${replaceAll}-${i}.md`;
      const r = `r-${replaceAll}-${i}.md`;
      writeFileSync(join(fx.vaultRoot, m), "price OLD end");
      writeFileSync(join(fx.vaultRoot, r), "price OLD end");
      const { mcp, rest } = await patchBoth(fx, [{ old: "OLD", new: form, replaceAll }], m, r);
      expect(mcp.isError).toBe(false);
      expect(rest.isError).toBe(false);
      expect(readFileSync(join(fx.vaultRoot, m), "utf8")).toBe(`price ${form} end`);
      expect(readFileSync(join(fx.vaultRoot, r), "utf8")).toBe(`price ${form} end`);
    }
  }
});

test("patch_file matches $ in old literally on both adapters", async () => {
  const fx = await makeParityFixture({ label: "p-pf-dollar-old" });
  cleanup.push(fx.stop);
  for (const replaceAll of [false, true]) {
    const m = `m-${replaceAll}.md`;
    const r = `r-${replaceAll}.md`;
    writeFileSync(join(fx.vaultRoot, m), "a $& b $$ c");
    writeFileSync(join(fx.vaultRoot, r), "a $& b $$ c");
    const edits = [
      { old: "$&", new: "$'", replaceAll },
      { old: "$$", new: "$`", replaceAll },
    ];
    const { mcp, rest } = await patchBoth(fx, edits, m, r);
    expect(mcp.isError).toBe(false);
    expect(rest.isError).toBe(false);
    expect(readFileSync(join(fx.vaultRoot, m), "utf8")).toBe("a $' b $` c");
    expect(readFileSync(join(fx.vaultRoot, r), "utf8")).toBe("a $' b $` c");
  }
});

test("patch_file refuses text that is not UTF-8 on both adapters, leaving it unchanged", async () => {
  const fx = await makeParityFixture({ label: "p-pf-latin1" });
  cleanup.push(fx.stop);
  const latin1 = Uint8Array.from("name,city\nRen\xe9,Paris\nAnna,Wien\n", (c) => c.charCodeAt(0));
  writeFileSync(join(fx.vaultRoot, "m.csv"), latin1);
  writeFileSync(join(fx.vaultRoot, "r.csv"), latin1);
  const { mcp, rest } = await patchBoth(fx, [{ old: "Wien", new: "Graz" }], "m.csv", "r.csv");
  expect(rest.status).toBe(415);
  expect((mcp.body as { code: string }).code).toBe("unsupported_media_type");
  expect((rest.body as { code: string }).code).toBe("unsupported_media_type");
  expect(new Uint8Array(readFileSync(join(fx.vaultRoot, "m.csv")))).toEqual(latin1);
  expect(new Uint8Array(readFileSync(join(fx.vaultRoot, "r.csv")))).toEqual(latin1);
});

test("patch_file keeps a BOM, CRLF and NUL outside the edit on both adapters", async () => {
  const fx = await makeParityFixture({ label: "p-pf-bytes" });
  cleanup.push(fx.stop);
  const before = new TextEncoder().encode("\uFEFFa\r\nb\u0000c\r\nOLD\r\n");
  const expected = new TextEncoder().encode("\uFEFFa\r\nb\u0000c\r\nNEW\r\n");
  writeFileSync(join(fx.vaultRoot, "m.txt"), before);
  writeFileSync(join(fx.vaultRoot, "r.txt"), before);
  const { mcp, rest } = await patchBoth(fx, [{ old: "OLD", new: "NEW" }], "m.txt", "r.txt");
  expect(mcp.isError).toBe(false);
  expect(rest.isError).toBe(false);
  expect(Array.from(readFileSync(join(fx.vaultRoot, "m.txt")))).toEqual(Array.from(expected));
  expect(Array.from(readFileSync(join(fx.vaultRoot, "r.txt")))).toEqual(Array.from(expected));
});
