import { describeJsonPosition, jsonSyntaxErrorAt } from "./jsonSyntax.ts";

export type EmbeddingProvider = "transformers" | "openai";
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";
export type SyncMode = "bidirectional" | "pull-only" | "mirror-remote";
export type SyncConflictStrategy = "merge" | "conflict";
export type SyncFileType = "image" | "audio" | "pdf" | "video" | "unsupported";
export type SyncConfigKey =
  | "app"
  | "appearance"
  | "appearance-data"
  | "hotkey"
  | "core-plugin"
  | "core-plugin-data"
  | "community-plugin"
  | "community-plugin-data";

export interface VaultConfig {
  readonly name: string;
  readonly slug: string;
  readonly e2eePassword?: string;
}

export interface SyncConfigEnv {
  readonly fileTypes?: string;
  readonly excludedFolders?: string;
  readonly mode?: string;
  readonly conflictStrategy?: string;
  readonly deviceName?: string;
  readonly configs?: string;
}

export interface SyncWatchdogConfig {
  readonly stallTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly logTail: boolean;
}

export interface SyncHealthConfig {
  readonly maxCrashes: number;
  readonly maxStallKills: number;
  readonly healthzFailureThreshold: number;
}

export interface Config {
  readonly obsidianAuthToken: string | undefined;
  readonly vaults: readonly VaultConfig[];
  readonly dataDir: string;
  readonly httpPort: number;
  readonly httpHost: string;
  readonly embeddingProvider: EmbeddingProvider;
  readonly embeddingModel: string;
  readonly openaiApiKey?: string;
  readonly openaiBaseUrl?: string;
  readonly logLevel: LogLevel;
  readonly syncConfigEnv: SyncConfigEnv;
  readonly syncWatchdog: SyncWatchdogConfig;
  readonly syncHealth: SyncHealthConfig;
}

export class ConfigError extends Error {
  readonly exitCode = 78;
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const VALID_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error"];
const VALID_PROVIDERS: readonly EmbeddingProvider[] = ["transformers", "openai"];

const DEFAULT_TRANSFORMERS_MODEL = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_OPENAI_MODEL = "text-embedding-3-small";

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const VAULT_KEYS: readonly string[] = ["name", "slug", "e2eePassword"];

function parseVaults(raw: string): VaultConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const at = jsonSyntaxErrorAt(raw) ?? raw.length;
    throw new ConfigError(
      `VAULTS_JSON is not valid JSON: syntax error at ${describeJsonPosition(raw, at)}`,
    );
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new ConfigError("VAULTS_JSON must be a non-empty JSON array of vault objects");
  }

  const vaults: VaultConfig[] = [];
  const seenSlugs = new Map<string, string>();

  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (!isPlainObject(entry)) {
      throw new ConfigError(`VAULTS_JSON[${i}] must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (!VAULT_KEYS.includes(key)) {
        throw new ConfigError(
          `VAULTS_JSON[${i}] has unknown key ${JSON.stringify(key)}; allowed keys are ${VAULT_KEYS.join(", ")}`,
        );
      }
    }
    const name = entry.name;
    if (typeof name !== "string" || name.trim() === "") {
      throw new ConfigError(`VAULTS_JSON[${i}].name must be a non-empty string`);
    }

    const slugRaw = entry.slug;
    let slug: string;
    if (slugRaw === undefined) {
      slug = slugify(name);
    } else if (typeof slugRaw === "string" && slugRaw.trim() !== "") {
      slug = slugify(slugRaw);
    } else {
      throw new ConfigError(`VAULTS_JSON[${i}].slug must be a non-empty string when provided`);
    }
    if (slug === "") {
      throw new ConfigError(`VAULTS_JSON[${i}] produced an empty slug from name="${name}"`);
    }

    const e2eeRaw = entry.e2eePassword;
    let e2eePassword: string | undefined;
    if (e2eeRaw !== undefined) {
      if (typeof e2eeRaw !== "string") {
        throw new ConfigError(`VAULTS_JSON[${i}].e2eePassword must be a string when provided`);
      }
      e2eePassword = e2eeRaw;
    }

    const prior = seenSlugs.get(slug);
    if (prior !== undefined) {
      throw new ConfigError(
        `VAULTS_JSON contains duplicate slug "${slug}" produced by names "${prior}" and "${name}"`,
      );
    }
    seenSlugs.set(slug, name);

    const vault: VaultConfig =
      e2eePassword === undefined ? { name, slug } : { name, slug, e2eePassword };
    vaults.push(vault);
  }

  return vaults;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`HTTP_PORT must be a non-negative integer, got "${raw}"`);
  }
  const n = Number.parseInt(raw, 10);
  if (n < 0 || n > 65535) {
    throw new ConfigError(`HTTP_PORT must be between 0 and 65535, got ${n}`);
  }
  return n;
}

function parseLevel(raw: string): LogLevel {
  if ((VALID_LEVELS as readonly string[]).includes(raw)) {
    return raw as LogLevel;
  }
  throw new ConfigError(`LOG_LEVEL must be one of ${VALID_LEVELS.join("|")}, got "${raw}"`);
}

function parseProvider(raw: string): EmbeddingProvider {
  if ((VALID_PROVIDERS as readonly string[]).includes(raw)) {
    return raw as EmbeddingProvider;
  }
  throw new ConfigError(
    `EMBEDDING_PROVIDER must be one of ${VALID_PROVIDERS.join("|")}, got "${raw}"`,
  );
}

const VALID_SYNC_FILE_TYPES: readonly SyncFileType[] = [
  "image",
  "audio",
  "pdf",
  "video",
  "unsupported",
];
const VALID_SYNC_MODES: readonly SyncMode[] = ["bidirectional", "pull-only", "mirror-remote"];
const VALID_SYNC_CONFLICT_STRATEGIES: readonly SyncConflictStrategy[] = ["merge", "conflict"];
const VALID_SYNC_CONFIGS: readonly SyncConfigKey[] = [
  "app",
  "appearance",
  "appearance-data",
  "hotkey",
  "core-plugin",
  "core-plugin-data",
  "community-plugin",
  "community-plugin-data",
];

function parseSyncMode(raw: string): string {
  if (raw === "") return raw;
  if ((VALID_SYNC_MODES as readonly string[]).includes(raw)) return raw;
  throw new ConfigError(
    `OB_SYNC_MODE must be one of ${VALID_SYNC_MODES.join("|")} (or empty), got "${raw}"`,
  );
}

function parseSyncConflictStrategy(raw: string): string {
  if (raw === "") return raw;
  if ((VALID_SYNC_CONFLICT_STRATEGIES as readonly string[]).includes(raw)) return raw;
  throw new ConfigError(
    `OB_SYNC_CONFLICT_STRATEGY must be one of ${VALID_SYNC_CONFLICT_STRATEGIES.join("|")} (or empty), got "${raw}"`,
  );
}

function parseCsvSubset(varName: string, raw: string, allowed: readonly string[]): string {
  if (raw === "") return raw;
  const tokens = raw.split(",").map((t) => t.trim());
  for (const tok of tokens) {
    if (tok === "" || !allowed.includes(tok)) {
      throw new ConfigError(
        `${varName} must be a comma-separated subset of ${allowed.join("|")} (or empty), got token "${tok}"`,
      );
    }
  }
  return tokens.join(",");
}

function parseSyncFileTypes(raw: string): string {
  return parseCsvSubset("OB_SYNC_FILE_TYPES", raw, VALID_SYNC_FILE_TYPES);
}

function parseSyncConfigs(raw: string): string {
  return parseCsvSubset("OB_SYNC_CONFIGS", raw, VALID_SYNC_CONFIGS);
}

export function loadSyncConfigEnv(env: Record<string, string | undefined>): SyncConfigEnv {
  const fileTypes =
    env.OB_SYNC_FILE_TYPES !== undefined ? parseSyncFileTypes(env.OB_SYNC_FILE_TYPES) : undefined;
  const mode = env.OB_SYNC_MODE !== undefined ? parseSyncMode(env.OB_SYNC_MODE) : undefined;
  const conflictStrategy =
    env.OB_SYNC_CONFLICT_STRATEGY !== undefined
      ? parseSyncConflictStrategy(env.OB_SYNC_CONFLICT_STRATEGY)
      : undefined;
  const configs =
    env.OB_SYNC_CONFIGS !== undefined ? parseSyncConfigs(env.OB_SYNC_CONFIGS) : undefined;
  const excludedFolders = env.OB_SYNC_EXCLUDED_FOLDERS;
  const deviceName = env.OB_SYNC_DEVICE_NAME;

  return {
    ...(fileTypes !== undefined ? { fileTypes } : {}),
    ...(excludedFolders !== undefined ? { excludedFolders } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(conflictStrategy !== undefined ? { conflictStrategy } : {}),
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(configs !== undefined ? { configs } : {}),
  };
}

const MAX_SYNC_WATCHDOG_SECONDS = 86_400;
const DEFAULT_STALL_TIMEOUT_SECONDS = 300;
const DEFAULT_STALL_POLL_SECONDS = 30;

function parseWatchdogSeconds(varName: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(
      `${varName} must be a non-negative integer number of seconds, got "${raw}"`,
    );
  }
  const n = Number.parseInt(raw, 10);
  if (n > MAX_SYNC_WATCHDOG_SECONDS) {
    throw new ConfigError(
      `${varName} must be at most ${MAX_SYNC_WATCHDOG_SECONDS} (24 hours), got ${n}`,
    );
  }
  return n;
}

export function loadSyncWatchdogConfig(
  env: Record<string, string | undefined>,
): SyncWatchdogConfig {
  const timeoutRaw = env.OB_SYNC_STALL_TIMEOUT_SECONDS;
  const timeoutSeconds =
    timeoutRaw !== undefined
      ? parseWatchdogSeconds("OB_SYNC_STALL_TIMEOUT_SECONDS", timeoutRaw)
      : DEFAULT_STALL_TIMEOUT_SECONDS;

  const pollRaw = env.OB_SYNC_STALL_POLL_SECONDS;
  const pollSeconds =
    pollRaw !== undefined
      ? parseWatchdogSeconds("OB_SYNC_STALL_POLL_SECONDS", pollRaw)
      : DEFAULT_STALL_POLL_SECONDS;

  if (pollSeconds < 1) {
    throw new ConfigError(`OB_SYNC_STALL_POLL_SECONDS must be at least 1, got ${pollSeconds}`);
  }
  if (timeoutSeconds > 0 && pollSeconds > timeoutSeconds) {
    throw new ConfigError(
      `OB_SYNC_STALL_POLL_SECONDS (${pollSeconds}) must be less than or equal to OB_SYNC_STALL_TIMEOUT_SECONDS (${timeoutSeconds})`,
    );
  }

  const tailRaw = env.OB_SYNC_LOG_TAIL;
  if (tailRaw !== undefined && tailRaw !== "true" && tailRaw !== "false") {
    throw new ConfigError(`OB_SYNC_LOG_TAIL must be exactly "true" or "false", got "${tailRaw}"`);
  }

  return {
    stallTimeoutMs: timeoutSeconds * 1_000,
    pollIntervalMs: pollSeconds * 1_000,
    logTail: tailRaw !== "false",
  };
}

export const DEFAULT_SYNC_HEALTH: SyncHealthConfig = {
  maxCrashes: 0,
  maxStallKills: 0,
  healthzFailureThreshold: 3,
};

const MAX_SYNC_COUNT = 10_000;

function parseCount(varName: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`${varName} must be a non-negative integer, got "${raw}"`);
  }
  const n = Number.parseInt(raw, 10);
  if (n > MAX_SYNC_COUNT) {
    throw new ConfigError(`${varName} must be at most ${MAX_SYNC_COUNT}, got ${n}`);
  }
  return n;
}

export function loadSyncHealthConfig(env: Record<string, string | undefined>): SyncHealthConfig {
  const crashesRaw = env.OB_SYNC_MAX_CRASHES;
  const stallsRaw = env.OB_SYNC_MAX_STALL_KILLS;
  const thresholdRaw = env.OB_HEALTHZ_SYNC_FAILURE_THRESHOLD;
  return {
    maxCrashes:
      crashesRaw !== undefined
        ? parseCount("OB_SYNC_MAX_CRASHES", crashesRaw)
        : DEFAULT_SYNC_HEALTH.maxCrashes,
    maxStallKills:
      stallsRaw !== undefined
        ? parseCount("OB_SYNC_MAX_STALL_KILLS", stallsRaw)
        : DEFAULT_SYNC_HEALTH.maxStallKills,
    healthzFailureThreshold:
      thresholdRaw !== undefined
        ? parseCount("OB_HEALTHZ_SYNC_FAILURE_THRESHOLD", thresholdRaw)
        : DEFAULT_SYNC_HEALTH.healthzFailureThreshold,
  };
}

const SYNC_CONFIG_VARIABLES: readonly string[] = [
  "OB_SYNC_FILE_TYPES",
  "OB_SYNC_EXCLUDED_FOLDERS",
  "OB_SYNC_MODE",
  "OB_SYNC_CONFLICT_STRATEGY",
  "OB_SYNC_DEVICE_NAME",
  "OB_SYNC_CONFIGS",
];

const KNOWN_SYNC_VARIABLES: readonly string[] = [
  ...SYNC_CONFIG_VARIABLES,
  "OB_SYNC_STALL_TIMEOUT_SECONDS",
  "OB_SYNC_STALL_POLL_SECONDS",
  "OB_SYNC_LOG_TAIL",
  "OB_SYNC_MAX_CRASHES",
  "OB_SYNC_MAX_STALL_KILLS",
];

export function withoutEmptyValues(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === "" && !SYNC_CONFIG_VARIABLES.includes(name)) continue;
    out[name] = value;
  }
  return out;
}

export function unknownSyncVariables(env: Record<string, string | undefined>): string[] {
  return Object.entries(withoutEmptyValues(env))
    .filter(([name, value]) => value !== undefined && name.startsWith("OB_SYNC_"))
    .map(([name]) => name)
    .filter((name) => !KNOWN_SYNC_VARIABLES.includes(name))
    .sort();
}

export function loadConfig(rawEnv: Record<string, string | undefined>): Config {
  const env = withoutEmptyValues(rawEnv);
  const tokenRaw = env.OBSIDIAN_AUTH_TOKEN;
  const token =
    typeof tokenRaw === "string" && tokenRaw.trim() !== "" ? tokenRaw.trim() : undefined;

  const vaultsRaw = env.VAULTS_JSON;
  if (typeof vaultsRaw !== "string" || vaultsRaw.trim() === "") {
    throw new ConfigError("VAULTS_JSON is required and must be non-empty");
  }
  const vaults = parseVaults(vaultsRaw);

  const dataDir = env.DATA_DIR ?? "/data";
  const httpPort = env.HTTP_PORT !== undefined ? parsePort(env.HTTP_PORT) : 3000;
  const httpHost = env.HTTP_HOST ?? "0.0.0.0";

  const embeddingProvider: EmbeddingProvider =
    env.EMBEDDING_PROVIDER !== undefined ? parseProvider(env.EMBEDDING_PROVIDER) : "transformers";

  const embeddingModel =
    env.EMBEDDING_MODEL ??
    (embeddingProvider === "openai" ? DEFAULT_OPENAI_MODEL : DEFAULT_TRANSFORMERS_MODEL);

  let openaiApiKey: string | undefined;
  let openaiBaseUrl: string | undefined;
  const openaiKeyRaw = env.OPENAI_API_KEY;
  if (openaiKeyRaw !== undefined) {
    const trimmed = openaiKeyRaw.trim();
    if (trimmed !== "") openaiApiKey = trimmed;
  }
  const openaiBaseRaw = env.OPENAI_BASE_URL;
  if (openaiBaseRaw !== undefined) {
    const trimmed = openaiBaseRaw.trim();
    if (trimmed !== "") openaiBaseUrl = trimmed;
  }

  if (embeddingProvider === "openai" && openaiApiKey === undefined) {
    throw new ConfigError("OPENAI_API_KEY is required when EMBEDDING_PROVIDER=openai");
  }

  const logLevel: LogLevel = env.LOG_LEVEL !== undefined ? parseLevel(env.LOG_LEVEL) : "info";

  const syncConfigEnv = loadSyncConfigEnv(env);
  const syncWatchdog = loadSyncWatchdogConfig(env);
  const syncHealth = loadSyncHealthConfig(env);

  const cfg: Config = {
    obsidianAuthToken: token,
    vaults,
    dataDir,
    httpPort,
    httpHost,
    embeddingProvider,
    embeddingModel,
    ...(openaiApiKey !== undefined ? { openaiApiKey } : {}),
    ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
    logLevel,
    syncConfigEnv,
    syncWatchdog,
    syncHealth,
  };
  return cfg;
}
