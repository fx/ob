import { afterEach, expect, test } from "bun:test";
import { callMcp, callRestJson, makeParityFixture, waitFor } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

const ALIASES = ["a/x.md", "./a/x.md", "a//x.md"] as const;

const restUrl = (alias: string): string =>
  `/v1/vaults/v/files/${alias.startsWith("./") ? `.%2F${alias.slice(2)}` : alias}`;

const pathOf = (body: unknown): unknown => (body as { path?: unknown }).path;

test("every file operation on an alias answers with the canonical path and leaves one set of rows", async () => {
  const fx = await makeParityFixture({ label: "p-alias" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const json = { "content-type": "application/json" };
  for (const alias of ALIASES) {
    const answers = [
      await callRestJson(fx, "PUT", restUrl(alias), {
        headers: json,
        body: JSON.stringify({ content: `# ${alias}\n\nalpha` }),
      }),
      await callMcp(fx, "write_file", { vault: "v", path: alias, content: `# ${alias}\n\nalpha` }),
      await callRestJson(fx, "GET", restUrl(alias)),
      await callMcp(fx, "read_file", { vault: "v", path: alias }),
      await callRestJson(fx, "PATCH", restUrl(alias), {
        headers: json,
        body: JSON.stringify({ edits: [{ old: "alpha", new: "beta" }] }),
      }),
      await callMcp(fx, "patch_file", {
        vault: "v",
        path: alias,
        edits: [{ old: "beta", new: "alpha" }],
      }),
      await callRestJson(fx, "POST", `${restUrl(alias)}:append`, {
        headers: json,
        body: JSON.stringify({ content: "\ngamma" }),
      }),
      await callMcp(fx, "append_file", { vault: "v", path: alias, content: "\ndelta" }),
    ];
    for (const a of answers) {
      expect({ alias, isError: a.isError, path: pathOf(a.body) }).toEqual({
        alias,
        isError: false,
        path: "a/x.md",
      });
    }
    expect(await fx.indexer.indexedPaths("v", "")).toEqual(["a/x.md"]);
  }
  const hits = await callRestJson(fx, "POST", "/v1/vaults/v/search", {
    headers: json,
    body: JSON.stringify({ query: "alpha gamma delta", mode: "fts" }),
  });
  const paths = (hits.body as { hits: { path: string }[] }).hits.map((h) => h.path);
  expect([...new Set(paths)]).toEqual(["a/x.md"]);
  const del = await callRestJson(fx, "DELETE", "/v1/vaults/v/paths/a//x.md");
  expect(del.isError).toBe(false);
  expect(await fx.indexer.indexedPaths("v", "")).toEqual([]);
});

test("path operations and folder creation on aliases answer with the canonical path", async () => {
  const fx = await makeParityFixture({ label: "p-alias-ops" });
  cleanup.push(fx.stop);
  await waitFor(() => fx.indexer.status("v")?.state === "ready");
  const json = { "content-type": "application/json" };
  await callMcp(fx, "write_file", { vault: "v", path: "./a//x.md", content: "# x" });
  const copied = await callMcp(fx, "copy", {
    vault: "v",
    path: "a//x.md",
    destination: "./b//y.md",
  });
  expect(copied.body).toMatchObject({ path: "a/x.md", destination: "b/y.md" });
  const moved = await callRestJson(fx, "POST", "/v1/vaults/v/paths/b//y.md:move", {
    headers: json,
    body: JSON.stringify({ destination: "./c//z.md" }),
  });
  expect(moved.body).toMatchObject({ path: "b/y.md", destination: "c/z.md" });
  const folder = await callMcp(fx, "create_folder", { vault: "v", path: "./d//e/" });
  expect(pathOf(folder.body)).toBe("d/e");
  const restFolder = await callRestJson(fx, "PUT", "/v1/vaults/v/folders/f//g/");
  expect(pathOf(restFolder.body)).toBe("f/g");
  expect((await fx.indexer.indexedPaths("v", "")).sort()).toEqual(["a/x.md", "c/z.md"]);
});
