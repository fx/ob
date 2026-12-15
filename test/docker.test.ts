import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const E2E_ENABLED = process.env.DOCKER_E2E === "1";
const PREBUILT = process.env.OB_IMAGE_PREBUILT === "1";
const DOCKER = process.env.OB_DOCKER ?? "docker";
const IMAGE_TAG = "ob:test";

const SUDO_PREFIX: readonly string[] = (() => {
  const raw = process.env.OB_DOCKER_SUDO;
  if (raw === undefined) return ["sudo"];
  const trimmed = raw.trim();
  return trimmed === "" ? [] : [trimmed];
})();

function dockerCmd(...args: readonly string[]): readonly string[] {
  return [...SUDO_PREFIX, DOCKER, ...args];
}

const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 60 * 1000;

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(cmd: readonly string[], timeoutMs: number): Promise<RunResult> {
  const proc = Bun.spawn(cmd as string[], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timeout);
  }
}

describe("docker image (DOCKER_E2E=1)", () => {
  it.skipIf(!E2E_ENABLED || PREBUILT)(
    "builds the production image",
    async () => {
      const r = await run(dockerCmd("build", "-t", IMAGE_TAG, "."), BUILD_TIMEOUT_MS);
      expect(r.exitCode, `build failed:\n${r.stderr}`).toBe(0);
    },
    BUILD_TIMEOUT_MS + 30_000,
  );

  it.skipIf(!E2E_ENABLED)(
    "exposes the `ob` binary on PATH (acceptance: built image runs `ob`)",
    async () => {
      const r = await run(dockerCmd("run", "--rm", IMAGE_TAG, "ob", "--help"), RUN_TIMEOUT_MS);
      expect(r.exitCode, `ob --help failed:\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("Usage: ob");
      expect(r.stdout).toMatch(/^\s+sync\b/m);
    },
    RUN_TIMEOUT_MS + 5_000,
  );

  it.skipIf(!E2E_ENABLED)(
    "runs as uid 1000 (acceptance: image is rootless)",
    async () => {
      const r = await run(dockerCmd("run", "--rm", IMAGE_TAG, "id", "-u"), RUN_TIMEOUT_MS);
      expect(r.exitCode, `id -u failed:\n${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe("1000");
    },
    RUN_TIMEOUT_MS + 5_000,
  );
});
