import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TITLE } from "./ci.ts";

const ROOT = join(import.meta.dir, "..");

interface Update {
  readonly "package-ecosystem": string;
  readonly directory: string;
  readonly registries?: readonly string[];
  readonly schedule?: { readonly interval?: string };
  readonly cooldown?: { readonly "default-days"?: number; readonly exclude?: readonly string[] };
  readonly "commit-message"?: { readonly prefix?: string; readonly include?: string };
  readonly groups?: Readonly<Record<string, unknown>>;
  readonly ignore?: readonly {
    readonly "dependency-name": string;
    readonly "update-types"?: readonly string[];
  }[];
}

interface Dependabot {
  readonly version: number;
  readonly registries?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly updates: readonly Update[];
}

const config = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8"),
) as Dependabot;

function entry(ecosystem: string, directory: string): Update {
  const found = config.updates.find(
    (u) => u["package-ecosystem"] === ecosystem && u.directory === directory,
  );
  if (found === undefined) throw new Error(`no ${ecosystem} entry for ${directory}`);
  return found;
}

function titles(update: Update): string[] {
  const prefix = update["commit-message"]?.prefix ?? "";
  const groups = Object.keys(update.groups ?? {});
  return ["deps", "deps-dev"].flatMap((scope) => [
    `${prefix}(${scope}): bump left-pad from 1.2.3 to 1.3.0`,
    `${prefix}(${scope}): bump @scope/pkg from 0.0.0-8f9d443 to 0.0.0-1a2b3c4 in /site`,
    ...groups.flatMap((group) => [
      `${prefix}(${scope}): bump the ${group} group across 1 directory with 3 updates`,
      `${prefix}(${scope}): bump the ${group} group in ${update.directory} with 2 updates`,
    ]),
  ]);
}

describe("Dependabot", () => {
  test("updates Bun at the root and in site/, the workflow actions, and the Dockerfile", () => {
    expect(config.version).toBe(2);
    expect(config.updates.map((u) => `${u["package-ecosystem"]} ${u.directory}`)).toEqual([
      "bun /",
      "bun /site",
      "github-actions /",
      "docker /",
    ]);
  });

  test("every entry runs weekly and waits as long as the install's release age", () => {
    for (const update of config.updates) {
      const name = `${update["package-ecosystem"]} ${update.directory}`;
      expect(update.schedule?.interval, name).toBe("weekly");
      expect(update.cooldown?.["default-days"], name).toBe(7);
    }
  });

  test("every pull request title it writes passes the title job", () => {
    for (const update of config.updates) {
      expect(update["commit-message"]?.include).toBe("scope");
      for (const title of titles(update)) expect(TITLE.test(title), title).toBe(true);
    }
    expect(entry("github-actions", "/")["commit-message"]?.prefix).toBe("ci");
    expect(entry("bun", "/")["commit-message"]?.prefix).toBe("build");
    expect(entry("bun", "/site")["commit-message"]?.prefix).toBe("build");
    expect(entry("docker", "/")["commit-message"]?.prefix).toBe("build");
  });

  test("site/ reaches the GitHub Packages registry its .npmrc names, through a Dependabot secret", () => {
    const npmrc = readFileSync(join(ROOT, "site", ".npmrc"), "utf8");
    expect(npmrc).toContain("@fx:registry=https://npm.pkg.github.com");
    expect(config.registries).toEqual({
      "github-packages": {
        type: "npm-registry",
        url: "https://npm.pkg.github.com",
        token: "${{secrets.PACKAGES_READ_TOKEN}}",
      },
    });
    expect(entry("bun", "/site").registries).toEqual(["github-packages"]);
    expect(entry("bun", "/site").cooldown?.exclude).toEqual(["@fx/ui"]);
    expect(entry("bun", "/").registries).toBeUndefined();
  });

  test("the base images move only by digest, because their versions move with mise.toml", () => {
    const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
    const froms = dockerfile.split("\n").filter((line) => line.startsWith("FROM "));
    expect(froms.length).toBeGreaterThan(0);
    const images = froms.map((line) => {
      const m = /^FROM ([a-z0-9/._-]+):([\w.-]+)@sha256:[0-9a-f]{64} AS [\w-]+$/.exec(line);
      expect(m, line).not.toBeNull();
      return m?.[1] ?? "";
    });
    const ignored = entry("docker", "/").ignore ?? [];
    expect(ignored.map((i) => i["dependency-name"]).sort()).toEqual([...new Set(images)].sort());
    for (const rule of ignored) {
      expect([...(rule["update-types"] ?? [])].sort()).toEqual([
        "version-update:semver-major",
        "version-update:semver-minor",
        "version-update:semver-patch",
      ]);
    }
  });
});
