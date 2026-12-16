import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";
import { chosenModelDir, modelDirProblem } from "./model-dir.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

function layout(): { readonly repo: string; readonly home: string; readonly outside: string } {
  const base = tempDir("model-dir");
  const repo = join(base, "work", "repo");
  const home = join(base, "users", "me");
  const outside = join(base, "cache");
  for (const dir of [join(repo, "src"), home, outside]) mkdirSync(dir, { recursive: true });
  return { repo, home, outside };
}

describe("OB_E2E_MODELS", () => {
  test("an empty or blank value counts as unset", () => {
    expect(chosenModelDir(undefined)).toBeUndefined();
    expect(chosenModelDir("")).toBeUndefined();
    expect(chosenModelDir("   ")).toBeUndefined();
    expect(chosenModelDir("\t\n")).toBeUndefined();
    expect(chosenModelDir(" /srv/models ")).toBe("/srv/models");
  });

  test("the repository, anything inside it, and anything containing it are refused", () => {
    const { repo, home } = layout();
    const guard = { repo, home };
    expect(modelDirProblem(repo, guard)).toContain("is the repository or inside it");
    expect(modelDirProblem(join(repo, "src"), guard)).toContain("is the repository or inside it");
    expect(modelDirProblem(join(repo, "not", "yet"), guard)).toContain(
      "is the repository or inside it",
    );
    expect(modelDirProblem(dirname(repo), guard)).toContain("contains the repository");
    expect(modelDirProblem(dirname(dirname(repo)), guard)).toContain("contains the repository");
  });

  test("the filesystem root and the home directory, or anything containing it, are refused", () => {
    const { repo, home } = layout();
    const guard = { repo, home };
    expect(modelDirProblem("/", guard)).toContain("is the filesystem root");
    expect(modelDirProblem(home, guard)).toContain("is your home directory or contains it");
    expect(modelDirProblem(dirname(home), guard)).toContain(
      "is your home directory or contains it",
    );
  });

  test("a link is judged by where it leads", () => {
    const { repo, home, outside } = layout();
    const link = join(outside, "link");
    symlinkSync(join(repo, "src"), link);
    expect(modelDirProblem(link, { repo, home })).toContain("is the repository or inside it");
    expect(modelDirProblem(join(link, "deeper"), { repo, home })).toContain(
      "is the repository or inside it",
    );
  });

  test("the working directory, which an empty value used to resolve to, is refused here", () => {
    expect(process.cwd()).toBe(REPO_ROOT);
    expect(modelDirProblem(resolve(""), { repo: REPO_ROOT, home: layout().home })).toContain(
      "is the repository or inside it",
    );
  });

  test("a dedicated directory outside both is accepted, whether or not it exists yet", () => {
    const { repo, home, outside } = layout();
    expect(modelDirProblem(outside, { repo, home })).toBeNull();
    expect(modelDirProblem(join(outside, "ob-models"), { repo, home })).toBeNull();
    expect(modelDirProblem(join(home, ".cache", "ob-models"), { repo, home })).toBeNull();
  });

  test("the smoke test checks the directory before its first docker call", () => {
    const source = readFileSync(join(import.meta.dir, "docker.test.ts"), "utf8");
    const setup = source.slice(source.indexOf("beforeAll(async () => {"));
    const check = setup.indexOf("const dir = modelCache();");
    expect(check).toBeGreaterThan(-1);
    expect(setup.indexOf("Docker(")).toBeGreaterThan(check);
    expect(source).toContain("resolve(chosenModelDir(process.env.OB_E2E_MODELS) ?? tempDir(");
  });
});
