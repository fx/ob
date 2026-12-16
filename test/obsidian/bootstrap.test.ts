import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthMissingError,
  type BootstrapFs,
  ensureAuthToken,
  resolveAuthTokenPath,
} from "../../src/obsidian/bootstrap.ts";

function makeTmp(): string {
  return mkdtempSync(join(tmpdir(), "ob-bootstrap-"));
}

describe("resolveAuthTokenPath", () => {
  test("xdgConfigHome wins when set", () => {
    expect(resolveAuthTokenPath({ xdgConfigHome: "/x", homeDir: "/h" })).toBe(
      "/x/obsidian-headless/auth_token",
    );
  });
  test("falls back to homeDir/.config when xdg unset", () => {
    expect(resolveAuthTokenPath({ homeDir: "/h" })).toBe("/h/.config/obsidian-headless/auth_token");
  });
  test("treats empty-string xdgConfigHome as unset and falls through to homeDir", () => {
    expect(resolveAuthTokenPath({ xdgConfigHome: "", homeDir: "/h" })).toBe(
      "/h/.config/obsidian-headless/auth_token",
    );
  });
  test("treats whitespace-only xdgConfigHome as unset", () => {
    expect(resolveAuthTokenPath({ xdgConfigHome: "  \t", homeDir: "/h" })).toBe(
      "/h/.config/obsidian-headless/auth_token",
    );
  });
  test("trims surrounding whitespace from xdgConfigHome", () => {
    expect(resolveAuthTokenPath({ xdgConfigHome: "  /x  " })).toBe(
      "/x/obsidian-headless/auth_token",
    );
  });
  test("throws AuthMissingError when both xdgConfigHome and homeDir are empty", () => {
    expect(() => resolveAuthTokenPath({ xdgConfigHome: "", homeDir: "" })).toThrow(
      /XDG_CONFIG_HOME nor HOME/,
    );
  });
  test("throws AuthMissingError when both are undefined", () => {
    expect(() => resolveAuthTokenPath({})).toThrow(/XDG_CONFIG_HOME nor HOME/);
  });
});

describe("ensureAuthToken", () => {
  test("writes token, parent 0700, file 0600 when env present and config dir empty", async () => {
    const xdg = makeTmp();
    const result = await ensureAuthToken({
      authToken: "abc",
      xdgConfigHome: xdg,
      homeDir: "/dev/null",
    });
    expect(result.action).toBe("wrote");
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    expect(result.path).toBe(tokenPath);
    expect(readFileSync(tokenPath, "utf8")).toBe("abc");
    const fileStat = statSync(tokenPath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const parentStat = statSync(join(xdg, "obsidian-headless"));
    expect(parentStat.mode & 0o777).toBe(0o700);
  });

  test("idempotent — second call with matching env is no-op", async () => {
    const xdg = makeTmp();
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    mkdirSync(join(xdg, "obsidian-headless"), { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "abc", { mode: 0o600 });
    const before = statSync(tokenPath).mtimeMs;
    const result = await ensureAuthToken({
      authToken: "abc",
      xdgConfigHome: xdg,
      homeDir: "/dev/null",
    });
    expect(result.action).toBe("unchanged");
    const after = statSync(tokenPath).mtimeMs;
    expect(after).toBe(before);
  });

  test("re-hardens looser modes on the unchanged path (file 0644 → 0600)", async () => {
    const xdg = makeTmp();
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    mkdirSync(join(xdg, "obsidian-headless"), { recursive: true, mode: 0o755 });
    writeFileSync(tokenPath, "abc", { mode: 0o644 });
    chmodSync(tokenPath, 0o644);
    const result = await ensureAuthToken({
      authToken: "abc",
      xdgConfigHome: xdg,
      homeDir: "/dev/null",
    });
    expect(result.action).toBe("unchanged");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(xdg, "obsidian-headless")).mode & 0o777).toBe(0o700);
  });

  test("clears setgid and sticky bits on a writable mount", async () => {
    const xdg = makeTmp();
    const parent = join(xdg, "obsidian-headless");
    const tokenPath = join(parent, "auth_token");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o3700);
    writeFileSync(tokenPath, "abc", { mode: 0o600 });
    chmodSync(tokenPath, 0o2600);
    const result = await ensureAuthToken({
      authToken: "abc",
      xdgConfigHome: xdg,
      homeDir: "/dev/null",
    });
    expect(result.unhardened).toEqual([]);
    expect(statSync(tokenPath).mode & 0o7777).toBe(0o600);
    expect(statSync(parent).mode & 0o7777).toBe(0o700);
  });

  test("re-hardens looser modes on the env-unset / file-present (mounted volume) path", async () => {
    const xdg = makeTmp();
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    mkdirSync(join(xdg, "obsidian-headless"), { recursive: true, mode: 0o755 });
    writeFileSync(tokenPath, "mounted", { mode: 0o644 });
    chmodSync(tokenPath, 0o644);
    await ensureAuthToken({ authToken: undefined, xdgConfigHome: xdg, homeDir: "/dev/null" });
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(xdg, "obsidian-headless")).mode & 0o777).toBe(0o700);
  });

  test("overwrites file when env value differs", async () => {
    const xdg = makeTmp();
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    mkdirSync(join(xdg, "obsidian-headless"), { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "old", { mode: 0o600 });
    const result = await ensureAuthToken({
      authToken: "new",
      xdgConfigHome: xdg,
      homeDir: "/dev/null",
    });
    expect(result.action).toBe("wrote");
    expect(readFileSync(tokenPath, "utf8")).toBe("new");
  });

  test("throws AuthMissingError when env unset and file missing", async () => {
    const xdg = makeTmp();
    let err: unknown;
    try {
      await ensureAuthToken({ authToken: undefined, xdgConfigHome: xdg, homeDir: "/dev/null" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AuthMissingError);
    expect((err as AuthMissingError).exitCode).toBe(78);
    expect((err as AuthMissingError).message).toContain("OBSIDIAN_AUTH_TOKEN is required");
  });

  test("throws AuthMissingError when env is empty string and file missing", async () => {
    const xdg = makeTmp();
    let err: unknown;
    try {
      await ensureAuthToken({ authToken: "", xdgConfigHome: xdg, homeDir: "/dev/null" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AuthMissingError);
  });

  test("env unset but mounted file exists — leaves file untouched", async () => {
    const xdg = makeTmp();
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    mkdirSync(join(xdg, "obsidian-headless"), { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "mounted", { mode: 0o600 });
    const result = await ensureAuthToken({
      authToken: undefined,
      xdgConfigHome: xdg,
      homeDir: "/dev/null",
    });
    expect(result.action).toBe("unchanged");
    expect(readFileSync(tokenPath, "utf8")).toBe("mounted");
  });

  test("uses homeDir when xdgConfigHome is unset", async () => {
    const home = makeTmp();
    const result = await ensureAuthToken({ authToken: "abc", homeDir: home });
    const expected = join(home, ".config", "obsidian-headless", "auth_token");
    expect(result.path).toBe(expected);
    expect(readFileSync(expected, "utf8")).toBe("abc");
  });

  test("propagates non-ENOENT errors from readFile", async () => {
    const xdg = makeTmp();
    const fakeFs: BootstrapFs = {
      mkdir: async () => undefined,
      readFile: async () => {
        const e = Object.assign(new Error("eacces"), { code: "EACCES" });
        throw e;
      },
      writeFile: async () => undefined,
      chmod: async () => undefined,
      stat: async () => ({ mode: 0o100600 }),
    };
    let err: unknown;
    try {
      await ensureAuthToken({ authToken: "abc", xdgConfigHome: xdg, homeDir: "/dev/null" }, fakeFs);
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toContain("eacces");
  });

  test("propagates non-Error throws from readFile", async () => {
    const xdg = makeTmp();
    const fakeFs: BootstrapFs = {
      mkdir: async () => undefined,
      readFile: async () => {
        throw "raw fs failure";
      },
      writeFile: async () => undefined,
      chmod: async () => undefined,
      stat: async () => ({ mode: 0o100600 }),
    };
    let err: unknown;
    try {
      await ensureAuthToken({ authToken: "abc", xdgConfigHome: xdg, homeDir: "/dev/null" }, fakeFs);
    } catch (e) {
      err = e;
    }
    expect(err).toBe("raw fs failure");
  });

  test("leaves correct modes alone: no chmod when parent is 0700 and file 0600", async () => {
    const xdg = makeTmp();
    const tokenPath = join(xdg, "obsidian-headless", "auth_token");
    mkdirSync(join(xdg, "obsidian-headless"), { recursive: true, mode: 0o700 });
    writeFileSync(tokenPath, "abc", { mode: 0o600 });
    const chmodded: string[] = [];
    const realFs = await import("node:fs/promises");
    const fs: BootstrapFs = {
      mkdir: async (p, o) => {
        await realFs.mkdir(p, o);
      },
      readFile: (p, e) => realFs.readFile(p, e),
      writeFile: (p, d, o) => realFs.writeFile(p, d, o),
      chmod: async (p, m) => {
        chmodded.push(p);
        await realFs.chmod(p, m);
      },
      stat: (p) => realFs.stat(p),
    };
    const result = await ensureAuthToken(
      { authToken: "abc", xdgConfigHome: xdg, homeDir: "/dev/null" },
      fs,
    );
    expect(chmodded).toEqual([]);
    expect(result.unhardened).toEqual([]);
  });
});

describe("ensureAuthToken — read-only mount", () => {
  function readOnlyFs(
    fileMode: number,
    dirMode = 0o700,
    contents = "abc",
  ): {
    fs: BootstrapFs;
    chmodded: string[];
  } {
    const chmodded: string[] = [];
    const fs: BootstrapFs = {
      mkdir: async () => undefined,
      readFile: async () => contents,
      writeFile: async () => {
        throw Object.assign(new Error("EROFS"), { code: "EROFS" });
      },
      chmod: async (p) => {
        chmodded.push(p);
        throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
      },
      stat: async (p) => ({
        mode: p.endsWith("auth_token") ? 0o100000 | fileMode : 0o40000 | dirMode,
      }),
    };
    return { fs, chmodded };
  }

  const input = { xdgConfigHome: "/ro", homeDir: "/dev/null" };
  const tokenPath = "/ro/obsidian-headless/auth_token";

  test("mode 0600 with the env value: silent, nothing to change", async () => {
    const { fs, chmodded } = readOnlyFs(0o600);
    const result = await ensureAuthToken({ ...input, authToken: "abc" }, fs);
    expect(result).toEqual({ path: tokenPath, action: "unchanged", unhardened: [] });
    expect(chmodded).toEqual([]);
  });

  test("mode 0600 with the env var unset: silent", async () => {
    const { fs } = readOnlyFs(0o600);
    const result = await ensureAuthToken({ ...input, authToken: undefined }, fs);
    expect(result.unhardened).toEqual([]);
  });

  test("mode 0644: startup goes on and reports the path and its mode once", async () => {
    const { fs, chmodded } = readOnlyFs(0o644);
    const result = await ensureAuthToken({ ...input, authToken: "abc" }, fs);
    expect(result.action).toBe("unchanged");
    expect(result.unhardened).toEqual([{ path: tokenPath, mode: "0644" }]);
    expect(chmodded).toEqual([tokenPath]);
  });

  test("a read-only parent directory at 0755 is reported too", async () => {
    const { fs } = readOnlyFs(0o600, 0o755);
    const result = await ensureAuthToken({ ...input, authToken: undefined }, fs);
    expect(result.unhardened).toEqual([{ path: "/ro/obsidian-headless", mode: "0755" }]);
  });

  const specialBits: [string, number, number, string, string][] = [
    ["setuid token", 0o4600, 0o700, "auth_token", "04600"],
    ["setgid token", 0o2600, 0o700, "auth_token", "02600"],
    ["sticky token", 0o1600, 0o700, "auth_token", "01600"],
    ["setgid parent", 0o600, 0o2700, "obsidian-headless", "02700"],
    ["sticky parent", 0o600, 0o1700, "obsidian-headless", "01700"],
    ["setuid parent", 0o600, 0o4700, "obsidian-headless", "04700"],
  ];
  for (const [label, fileMode, dirMode, leaf, shown] of specialBits) {
    test(`${label}: counts as wrong and is reported with every bit`, async () => {
      const { fs, chmodded } = readOnlyFs(fileMode, dirMode);
      const result = await ensureAuthToken({ ...input, authToken: "abc" }, fs);
      const path = leaf === "auth_token" ? tokenPath : "/ro/obsidian-headless";
      expect(chmodded).toEqual([path]);
      expect(result.unhardened).toEqual([{ path, mode: shown }]);
    });
  }

  test("a different env value still fails on a read-only mount", async () => {
    const { fs } = readOnlyFs(0o600, 0o700, "old");
    await expect(ensureAuthToken({ ...input, authToken: "new" }, fs)).rejects.toThrow("EROFS");
  });
});
