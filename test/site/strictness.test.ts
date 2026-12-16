import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

const NOT_STRICTNESS = new Set([
  "allowImportingTsExtensions",
  "resolveJsonModule",
  "esModuleInterop",
]);

function compilerOptions(...path: string[]): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(join(ROOT, ...path), "utf8")) as {
    compilerOptions: Record<string, unknown>;
  };
  return parsed.compilerOptions;
}

describe("site compiler strictness", () => {
  const root = compilerOptions("tsconfig.json");
  const site = compilerOptions("site", "tsconfig.json");
  const flags = Object.keys(root).filter(
    (key) => typeof root[key] === "boolean" && !NOT_STRICTNESS.has(key),
  );

  test("the root sets the strict flags the site must match", () => {
    expect(flags).toContain("strict");
    expect(flags).toContain("noUncheckedIndexedAccess");
    expect(flags).toContain("exactOptionalPropertyTypes");
  });

  test.each(flags)("site/tsconfig.json sets %s as the root does", (flag) => {
    expect(site[flag]).toBe(root[flag]);
  });
});

describe("site lint", () => {
  test("Biome checks the site's code: no ignore entry names site/", () => {
    const biome = JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8")) as {
      files: { includes: string[] };
    };
    const ignores = biome.files.includes.filter((p) => p.startsWith("!"));
    expect(ignores.filter((p) => p.includes("site"))).toEqual([]);
    expect(biome.files.includes).toContain("**/src/**");
    expect(biome.files.includes).toContain("site/vite.config.ts");
  });
});
