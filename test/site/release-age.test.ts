import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const WEEK_SECONDS = 7 * 24 * 60 * 60;

interface Bunfig {
  readonly install?: {
    readonly minimumReleaseAge?: unknown;
    readonly minimumReleaseAgeExcludes?: unknown;
  };
}

function bunfig(...path: string[]): Bunfig {
  return Bun.TOML.parse(readFileSync(join(ROOT, ...path), "utf8")) as Bunfig;
}

describe("release age", () => {
  test("the root install takes no package published less than 7 days ago, with no exception", () => {
    const { install } = bunfig("bunfig.toml");
    expect(install?.minimumReleaseAge).toBe(WEEK_SECONDS);
    expect(install?.minimumReleaseAgeExcludes).toBeUndefined();
  });

  test("site/ has its own bunfig.toml with the same age, since Bun reads only the one beside the package.json it installs", () => {
    const { install } = bunfig("site", "bunfig.toml");
    expect(install?.minimumReleaseAge).toBe(WEEK_SECONDS);
    expect(install?.minimumReleaseAgeExcludes).toEqual(["@fx/ui"]);
  });

  test("Dependabot waits the same 7 days before it proposes a version", () => {
    const text = readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8");
    const days = [...text.matchAll(/default-days: (\d+)/g)].map((m) => Number(m[1]));
    expect(days.length).toBeGreaterThan(0);
    for (const d of days) expect(d * 24 * 60 * 60).toBe(WEEK_SECONDS);
  });
});
