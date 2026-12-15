import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export class AuthMissingError extends Error {
  readonly exitCode = 78;
  constructor(message: string) {
    super(message);
    this.name = "AuthMissingError";
  }
}

export interface BootstrapInput {
  readonly authToken: string | undefined;
  readonly xdgConfigHome?: string;
  readonly homeDir?: string;
}

export interface BootstrapResult {
  readonly path: string;
  readonly action: "wrote" | "unchanged";
}

export interface BootstrapFs {
  mkdir(path: string, opts: { recursive: true; mode: number }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, opts: { mode: number }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
}

const defaultFs: BootstrapFs = {
  mkdir: (p, opts) => mkdir(p, opts).then(() => undefined),
  readFile: (p, enc) => readFile(p, enc),
  writeFile: (p, data, opts) => writeFile(p, data, opts),
  chmod: (p, mode) => chmod(p, mode),
};

function trimToUndefined(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

export function resolveXdgConfigBase(
  input: Pick<BootstrapInput, "xdgConfigHome" | "homeDir">,
): string | null {
  const xdg = trimToUndefined(input.xdgConfigHome);
  if (xdg !== undefined) return xdg;
  const home = trimToUndefined(input.homeDir);
  return home === undefined ? null : join(home, ".config");
}

export function resolveAuthTokenPath(
  input: Pick<BootstrapInput, "xdgConfigHome" | "homeDir">,
): string {
  const root = resolveXdgConfigBase(input);
  if (root === null) {
    throw new AuthMissingError(
      "neither XDG_CONFIG_HOME nor HOME resolves to a non-empty path; cannot locate auth_token",
    );
  }
  return join(root, "obsidian-headless", "auth_token");
}

function isNodeErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return typeof e === "object" && e !== null && "code" in e;
}

export async function ensureAuthToken(
  input: BootstrapInput,
  fs: BootstrapFs = defaultFs,
): Promise<BootstrapResult> {
  const tokenPath = resolveAuthTokenPath(input);
  const parent = dirname(tokenPath);

  let existing: string | undefined;
  try {
    existing = await fs.readFile(tokenPath, "utf8");
  } catch (e) {
    if (!isNodeErrnoException(e) || e.code !== "ENOENT") throw e;
    existing = undefined;
  }

  const env = input.authToken;

  const reHarden = async (): Promise<void> => {
    await fs.chmod(parent, 0o700);
    await fs.chmod(tokenPath, 0o600);
  };

  if (env === undefined || env === "") {
    if (existing !== undefined) {
      await reHarden();
      return { path: tokenPath, action: "unchanged" };
    }
    throw new AuthMissingError(`OBSIDIAN_AUTH_TOKEN is required (or mount ${tokenPath})`);
  }

  if (existing === env) {
    await reHarden();
    return { path: tokenPath, action: "unchanged" };
  }

  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  await fs.writeFile(tokenPath, env, { mode: 0o600 });
  await fs.chmod(tokenPath, 0o600);
  await fs.chmod(parent, 0o700);
  return { path: tokenPath, action: "wrote" };
}
