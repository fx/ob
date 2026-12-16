import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Embedder } from "../../src/embeddings/index.ts";
import { VaultNotFoundError } from "../../src/errors.ts";
import { search } from "../../src/vault/search.ts";
import type { VaultServiceDeps } from "../../src/vault/service.ts";
import { makeHttpFixture, waitFor } from "../http/helpers.ts";
import { makeVaultFixture } from "./helpers.ts";

describe("search", () => {
  test("forwards query + opts to indexer.search", async () => {
    const fx = makeVaultFixture();
    fx.setHits([
      {
        path: "x.md",
        chunkIndex: 0,
        headingPath: ["#"],
        text: "x",
        score: 0.9,
        frontmatter: {},
        links: [],
        tags: [],
      },
    ]);
    const result = await search(fx.deps, fx.slug, {
      query: "coffee",
      limit: 5,
      filter: { tag: "todo" },
    });
    expect(result.hits.length).toBe(1);
    expect(fx.calls.search).toEqual([
      { slug: fx.slug, query: "coffee", opts: { limit: 5, filter: { tag: "todo" } } },
    ]);
  });

  test("forwards every search option unchanged", async () => {
    const fx = makeVaultFixture();
    fx.setHits([]);
    const opts = {
      limit: 3,
      filter: { tag: "brew", pathPrefix: "projects/" },
      mode: "fts" as const,
      threshold: 0.2,
      mmrLambda: 0.5,
      maxPerPath: 2,
    };
    await search(fx.deps, fx.slug, { query: "coffee", ...opts });
    expect(fx.calls.search).toEqual([{ slug: fx.slug, query: "coffee", opts }]);
  });

  test("works without optional opts", async () => {
    const fx = makeVaultFixture();
    fx.setHits([]);
    const result = await search(fx.deps, fx.slug, { query: "x" });
    expect(result.hits).toEqual([]);
  });

  test("VaultNotFoundError on unknown slug", async () => {
    const fx = makeVaultFixture();
    await expect(search(fx.deps, "missing", { query: "x" })).rejects.toBeInstanceOf(
      VaultNotFoundError,
    );
  });

  test("forwards limit alone", async () => {
    const fx = makeVaultFixture();
    fx.setHits([]);
    await search(fx.deps, fx.slug, { query: "x", limit: 7 });
    expect(fx.calls.search).toEqual([{ slug: fx.slug, query: "x", opts: { limit: 7 } }]);
  });
});

describe("search against a real index", () => {
  const NOTES: Record<string, string> = {
    "projects/espresso.md": "# Espresso\n\ncoffee coffee coffee espresso #brew",
    "projects/filter.md": "# Filter\n\ncoffee pour over #brew",
    "projects/tea.md": "# Tea\n\ntea tea leaves #brew",
    "archive/coffee.md": "# Old\n\ncoffee coffee coffee coffee archive",
    "archive/walk.md": "# Walk\n\nunrelated text about walking",
  };

  function count(text: string, word: string): number {
    return text.split(word).length - 1;
  }

  const keywordEmbedder: Embedder = {
    dim: 3,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t) => {
        const v = [count(t, "coffee"), count(t, "tea"), t === "coffee" ? 0 : 1];
        const norm = Math.hypot(...v);
        return Float32Array.from(v.map((x) => x / norm));
      });
    },
  };

  async function indexed(): Promise<{ deps: VaultServiceDeps; stop: () => Promise<void> }> {
    const fx = await makeHttpFixture(
      "search-real",
      {},
      {
        embedder: keywordEmbedder,
        seed: (root) => {
          for (const [rel, text] of Object.entries(NOTES)) {
            mkdirSync(join(root, rel, ".."), { recursive: true });
            writeFileSync(join(root, rel), text);
          }
        },
      },
    );
    await waitFor(() => fx.indexer.status("v")?.state === "ready");
    const deps: VaultServiceDeps = {
      vault: (s) => (s === "v" ? { slug: "v", name: "v", root: fx.vaultRoot } : null),
      indexer: fx.indexer,
    };
    return { deps, stop: fx.stop };
  }

  const paths = (r: { hits: { path: string }[] }): string[] => r.hits.map((h) => h.path);

  test("filter, limit and order", async () => {
    const { deps, stop } = await indexed();
    try {
      const scores = (r: { hits: { score: number }[] }): number[] => r.hits.map((h) => h.score);
      const descending = (xs: number[]): boolean =>
        xs.every((x, i) => i === 0 || x <= (xs[i - 1] as number));

      const all = await search(deps, "v", { query: "coffee", mode: "vector" });
      expect(paths(all).slice(0, 3)).toEqual([
        "archive/coffee.md",
        "projects/espresso.md",
        "projects/filter.md",
      ]);
      expect(all.hits).toHaveLength(5);
      expect(descending(scores(all))).toBe(true);

      const limited = await search(deps, "v", { query: "coffee", mode: "vector", limit: 2 });
      expect(paths(limited)).toEqual(["archive/coffee.md", "projects/espresso.md"]);

      const prefixed = await search(deps, "v", {
        query: "coffee",
        mode: "vector",
        filter: { pathPrefix: "projects/" },
      });
      expect(paths(prefixed)).toEqual([
        "projects/espresso.md",
        "projects/filter.md",
        "projects/tea.md",
      ]);

      const tagged = await search(deps, "v", {
        query: "coffee",
        mode: "vector",
        filter: { tag: "brew" },
        limit: 2,
      });
      expect(paths(tagged)).toEqual(["projects/espresso.md", "projects/filter.md"]);

      const hybrid = await search(deps, "v", { query: "coffee" });
      expect(paths(hybrid).slice(0, 3)).toEqual([
        "archive/coffee.md",
        "projects/espresso.md",
        "projects/filter.md",
      ]);
      expect(descending(scores(hybrid))).toBe(true);
    } finally {
      await stop();
    }
  });
});
