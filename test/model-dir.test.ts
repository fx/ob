import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";
import { checkModelDir, chosenModelDir, modelDirProblem, resolvedPath } from "./model-dir.ts";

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

  test("a dangling link is judged by where it would lead, however many links it takes", () => {
    const { repo, home, outside } = layout();
    const guard = { repo, home };
    const intoRepo = join(outside, "into-repo");
    symlinkSync(join(repo, "new"), intoRepo);
    expect(resolvedPath(intoRepo)).toBe(join(resolvedPath(repo), "new"));
    expect(modelDirProblem(intoRepo, guard)).toContain("is the repository or inside it");
    expect(modelDirProblem(join(intoRepo, "models"), guard)).toContain(
      "is the repository or inside it",
    );

    const first = join(outside, "first");
    const second = join(outside, "second");
    symlinkSync(second, first);
    symlinkSync(join(repo, "later"), second);
    expect(resolvedPath(first)).toBe(join(resolvedPath(repo), "later"));
    expect(modelDirProblem(first, guard)).toContain("is the repository or inside it");

    const relativeLink = join(outside, "relative");
    symlinkSync("../work/repo/rel", relativeLink);
    expect(modelDirProblem(relativeLink, guard)).toContain("is the repository or inside it");

    const toParent = join(outside, "to-parent");
    symlinkSync(join(dirname(repo), "missing", ".."), toParent);
    expect(modelDirProblem(toParent, guard)).toContain("contains the repository");

    const intoHome = join(outside, "into-home");
    symlinkSync(join(home, "new"), intoHome);
    expect(resolvedPath(intoHome)).toBe(join(resolvedPath(home), "new"));
    expect(modelDirProblem(intoHome, guard)).toBeNull();
    const throughLink = join(outside, "through-link");
    symlinkSync(join(repo, "src"), join(outside, "src-link"));
    symlinkSync(`${outside}/src-link/../fresh`, throughLink);
    expect(resolvedPath(throughLink)).toBe(join(resolvedPath(repo), "fresh"));
    expect(modelDirProblem(throughLink, guard)).toContain("is the repository or inside it");
    const aboveHome = join(outside, "above-home");
    symlinkSync(join(dirname(home), "gone", "..", ".."), aboveHome);
    expect(modelDirProblem(aboveHome, guard)).not.toBeNull();
  });

  test("a path through a directory that cannot be read is refused, not guessed", () => {
    const { repo, home, outside } = layout();
    const locked = join(outside, "locked");
    mkdirSync(locked);
    symlinkSync(join(repo, "src"), join(locked, "link"));
    chmodSync(locked, 0o000);
    try {
      const problem = modelDirProblem(join(locked, "link", "models"), { repo, home });
      if (process.getuid?.() === 0) expect(problem).toContain("is the repository or inside it");
      else expect(problem).toContain("cannot be resolved");
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("a missing directory or a file in the way continues by name", () => {
    const { repo, home, outside } = layout();
    writeFileSync(join(outside, "file"), "");
    expect(resolvedPath(join(outside, "file", "below"))).toBe(
      join(resolvedPath(outside), "file", "below"),
    );
    expect(modelDirProblem(join(outside, "file", "below"), { repo, home })).toBeNull();
    expect(modelDirProblem(join(outside, "none", "below"), { repo, home })).toBeNull();
  });

  test("a link followed by .. is resolved where the link leads, not collapsed by name", () => {
    const { repo, home, outside } = layout();
    symlinkSync(join(repo, "src"), join(outside, "link"));
    const raw = `${outside}/link/../models`;
    expect(resolvedPath(raw)).toBe(join(resolvedPath(repo), "models"));
    expect(checkModelDir(raw, { repo, home })).toEqual({
      path: null,
      problem: `${join(resolvedPath(repo), "models")} is the repository or inside it`,
    });
    symlinkSync(join(outside, "real"), join(outside, "fine"));
    mkdirSync(join(outside, "real", "sub"), { recursive: true });
    expect(checkModelDir(`${outside}/fine/sub/../models`, { repo, home })).toEqual({
      path: join(resolvedPath(outside), "real", "models"),
      problem: null,
    });
  });

  test("a link loop is refused", () => {
    const { repo, home, outside } = layout();
    const a = join(outside, "a");
    const b = join(outside, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    expect(modelDirProblem(a, { repo, home })).toContain("cannot be resolved");
    expect(modelDirProblem(join(a, "models"), { repo, home })).toContain("cannot be resolved");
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
  });

  test("a directory inside home, such as CI's $HOME/.cache/ob-models, is accepted", () => {
    const { repo, home } = layout();
    expect(modelDirProblem(join(home, ".cache", "ob-models"), { repo, home })).toBeNull();
    mkdirSync(join(home, ".cache", "ob-models"), { recursive: true });
    expect(modelDirProblem(join(home, ".cache", "ob-models"), { repo, home })).toBeNull();
    expect(modelDirProblem(join(home, ".cache"), { repo, home })).toBeNull();
  });

  test("the smoke test checks the directory before its first docker call", () => {
    const source = readFileSync(join(import.meta.dir, "docker.test.ts"), "utf8");
    const setup = source.slice(source.indexOf("beforeAll(async () => {"));
    const check = setup.indexOf("const dir = modelCache();");
    expect(check).toBeGreaterThan(-1);
    const firstCall = /\b(?:mustDocker|docker)\(/.exec(setup);
    expect(firstCall?.[0]).toBe("mustDocker(");
    expect(firstCall?.index).toBeGreaterThan(check);
    const cache = source.slice(source.indexOf("function modelCache(): string {"));
    const body = cache.slice(0, cache.indexOf("\n}\n"));
    expect(body).toContain(
      'const raw = chosenModelDir(process.env.OB_E2E_MODELS) ?? tempDir("models");',
    );
    expect(body).toContain("checkModelDir(raw, { repo: REPO_ROOT, home: homedir() })");
    expect(body).toContain("mkdirSync(check.path, { recursive: true });");
    expect(body).toContain("return check.path;");
    expect(body).not.toContain("resolve(");
    expect(source).toContain("models = dir;");
    expect(source).toContain("`${models}:/data/models`");
  });
});
