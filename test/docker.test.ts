import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";
import { waitFor } from "./helpers/wait.ts";
import { checkModelDir, chosenModelDir } from "./model-dir.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const E2E_ENABLED = process.env.DOCKER_E2E === "1";
const PREBUILT = process.env.OB_IMAGE_PREBUILT === "1";
const DOCKER = process.env.OB_DOCKER ?? "docker";
const IMAGE_TAG = "ob:test";
const IMAGE_OWNER = "1000:1000";
const SLUG = "e2e";
const NOTE = "lighthouse.md";
const NOTE_TEXT =
  "# Lighthouse\n\nThe keeper polishes the brass lamp of the lighthouse every evening before the fog rolls in.\n";

const SUDO_PREFIX: readonly string[] = (() => {
  const raw = process.env.OB_DOCKER_SUDO;
  if (raw === undefined) return ["sudo"];
  const trimmed = raw.trim();
  return trimmed === "" ? [] : [trimmed];
})();

const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 60 * 1000;
const SERVE_TIMEOUT_MS = 5 * 60 * 1000;

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function docker(args: readonly string[], timeoutMs = RUN_TIMEOUT_MS): Promise<RunResult> {
  const proc = Bun.spawn([...SUDO_PREFIX, DOCKER, ...args], {
    cwd: REPO_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

async function mustDocker(args: readonly string[], timeoutMs = RUN_TIMEOUT_MS): Promise<string> {
  const r = await docker(args, timeoutMs);
  if (r.exitCode !== 0) {
    throw new Error(`docker ${args[0]} exited ${r.exitCode}:\n${r.stderr}`);
  }
  return r.stdout;
}

function stubOb(): string {
  const dir = tempDir("ob-stub");
  writeFileSync(
    join(dir, "ob"),
    '#!/bin/sh\nif [ "$1" = sync ]; then exec sleep infinity; fi\nexit 0\n',
  );
  chmodSync(join(dir, "ob"), 0o755);
  chmodSync(dir, 0o755);
  return dir;
}

function modelCache(): string {
  const raw = chosenModelDir(process.env.OB_E2E_MODELS) ?? tempDir("models");
  const check = checkModelDir(raw, { repo: REPO_ROOT, home: homedir() });
  if (check.problem !== null) {
    throw new Error(
      `OB_E2E_MODELS: ${check.problem}; the smoke test changes the owner of everything in it, so name a directory used for nothing else`,
    );
  }
  mkdirSync(check.path, { recursive: true });
  return check.path;
}

function hostOwner(): string {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) {
    throw new Error("the docker smoke test needs a POSIX host");
  }
  return `${uid}:${gid}`;
}

async function returnOwner(): Promise<string> {
  const raw = await mustDocker(["info", "--format", "{{json .SecurityOptions}}"]);
  const options = JSON.parse(raw) as unknown;
  const names = Array.isArray(options)
    ? options.map((option) => /(?:^|,)name=([^,]+)/.exec(String(option))?.[1])
    : [];
  if (names.includes("rootless")) return "0:0";
  if (names.includes("userns")) {
    throw new Error(
      "the docker daemon remaps user namespaces (userns-remap); the smoke test cannot hand the model directory back to you there, so run it against a rootful or rootless daemon",
    );
  }
  return hostOwner();
}

async function chownModels(dir: string, owner: string): Promise<void> {
  await mustDocker([
    "run",
    "--rm",
    "--user",
    "0",
    "--entrypoint",
    "chown",
    "--volume",
    `${dir}:/data/models`,
    IMAGE_TAG,
    "-R",
    owner,
    "/data/models",
  ]);
}

async function imagePath(): Promise<string> {
  const env = await mustDocker([
    "image",
    "inspect",
    IMAGE_TAG,
    "--format",
    "{{range .Config.Env}}{{println .}}{{end}}",
  ]);
  const line = env.split("\n").find((l) => l.startsWith("PATH="));
  return line === undefined
    ? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    : line.slice(5);
}

async function status(url: string): Promise<number> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

describe("docker image (DOCKER_E2E=1)", () => {
  let container = "";
  let base = "";
  let models = "";
  let owner = "";

  beforeAll(async () => {
    if (!E2E_ENABLED) return;
    const dir = modelCache();
    if (!PREBUILT) await mustDocker(["build", "-t", IMAGE_TAG, "."], BUILD_TIMEOUT_MS);
    const stub = stubOb();
    const path = await imagePath();
    owner = await returnOwner();
    models = dir;
    await chownModels(models, IMAGE_OWNER);
    const id = await mustDocker([
      "run",
      "--detach",
      "--publish",
      "127.0.0.1::3000",
      "--env",
      "OBSIDIAN_AUTH_TOKEN=e2e-token",
      "--env",
      `VAULTS_JSON=[{"name":"${SLUG}","slug":"${SLUG}"}]`,
      "--env",
      `PATH=/opt/ob-stub:${path}`,
      "--volume",
      `${stub}:/opt/ob-stub:ro`,
      "--volume",
      `${models}:/data/models`,
      IMAGE_TAG,
    ]);
    container = id.trim();
    const port = (await mustDocker(["port", container, "3000/tcp"])).split("\n")[0]?.trim() ?? "";
    base = `http://${port}`;
  }, BUILD_TIMEOUT_MS + RUN_TIMEOUT_MS);

  afterAll(async () => {
    if (container !== "") {
      const logs = await docker(["logs", container]);
      process.stderr.write(logs.stdout + logs.stderr);
      await docker(["rm", "--force", "--volumes", container]);
    }
    if (models !== "") await chownModels(models, owner);
  }, 2 * RUN_TIMEOUT_MS);

  it.skipIf(!E2E_ENABLED)(
    "exposes the `ob` binary on PATH",
    async () => {
      const r = await docker(["run", "--rm", IMAGE_TAG, "ob", "--help"]);
      expect(r.exitCode, `ob --help failed:\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("Usage: ob");
      expect(r.stdout).toMatch(/^\s+sync\b/m);
    },
    RUN_TIMEOUT_MS,
  );

  it.skipIf(!E2E_ENABLED)(
    "runs as uid 1000",
    async () => {
      const r = await docker(["run", "--rm", IMAGE_TAG, "id", "-u"]);
      expect(r.exitCode, `id -u failed:\n${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe("1000");
    },
    RUN_TIMEOUT_MS,
  );

  it.skipIf(!E2E_ENABLED)(
    "starts, answers /healthz, accepts a note over REST and finds it through search",
    async () => {
      await waitFor(async () => (await status(`${base}/healthz`)) === 200, SERVE_TIMEOUT_MS, 500);
      await waitFor(async () => (await status(`${base}/readyz`)) === 200, SERVE_TIMEOUT_MS, 500);

      const put = await fetch(`${base}/v1/vaults/${SLUG}/files/${NOTE}`, {
        method: "PUT",
        headers: { "content-type": "text/markdown" },
        body: NOTE_TEXT,
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      expect(put.status, await put.clone().text()).toBe(200);

      const search = await fetch(`${base}/v1/vaults/${SLUG}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "lighthouse keeper brass lamp", limit: 5 }),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      const body = await search.text();
      expect(search.status, body).toBe(200);
      const hits = (JSON.parse(body) as { hits: { path: string }[] }).hits;
      expect(hits.map((h) => h.path)).toContain(NOTE);
    },
    2 * SERVE_TIMEOUT_MS + 2 * RUN_TIMEOUT_MS,
  );
});
