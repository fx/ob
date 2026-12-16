import { describe, expect, test } from "bun:test";
import {
  ConfigError,
  loadConfig,
  unknownSyncVariables,
  withoutEmptyValues,
} from "../../src/config/index.ts";

const BASE = { OBSIDIAN_AUTH_TOKEN: "tk", VAULTS_JSON: '[{"name":"v"}]' };

function configError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return e as ConfigError;
  }
  throw new Error("loadConfig did not throw");
}

describe("VAULTS_JSON strict schema", () => {
  test("an unknown key fails startup naming the key", () => {
    const err = configError({ ...BASE, VAULTS_JSON: '[{"name":"v","e2eePasword":"x"}]' });
    expect(err.exitCode).toBe(78);
    expect(err.message).toContain("VAULTS_JSON[0]");
    expect(err.message).toContain('"e2eePasword"');
  });

  test("an unknown key in a later vault names its position", () => {
    const err = configError({ ...BASE, VAULTS_JSON: '[{"name":"a"},{"name":"b","nmae":"c"}]' });
    expect(err.message).toContain("VAULTS_JSON[1]");
    expect(err.message).toContain('"nmae"');
  });

  test("every defined key is accepted", () => {
    const cfg = loadConfig({
      ...BASE,
      VAULTS_JSON: '[{"name":"V","slug":"s","e2eePassword":"p"}]',
    });
    expect(cfg.vaults).toEqual([{ name: "V", slug: "s", e2eePassword: "p" }]);
  });

  test("a syntax error gives the position", () => {
    const err = configError({ ...BASE, VAULTS_JSON: '[{"name":"v",}]' });
    expect(err.message).toBe("VAULTS_JSON is not valid JSON: syntax error at line 1, column 14");
  });

  test("deeply nested malformed input gives the normal error with a position", () => {
    const err = configError({ ...BASE, VAULTS_JSON: "[".repeat(50_000) });
    expect(err.exitCode).toBe(78);
    expect(err.message).toBe("VAULTS_JSON is not valid JSON: syntax error at line 1, column 50001");
  });

  test("a syntax error on a later line gives its line and column", () => {
    const err = configError({ ...BASE, VAULTS_JSON: '[\n  {"name": v}\n]' });
    expect(err.message).toBe("VAULTS_JSON is not valid JSON: syntax error at line 2, column 12");
  });
});

describe("no secret in a configuration message", () => {
  const MARKER = "hunter2secret";
  const broken: [string, string][] = [
    ["unquoted", `[{"name":"v","e2eePassword":${MARKER}}]`],
    ["unterminated", `[{"name":"v","e2eePassword":"${MARKER}}]`],
    ["bad escape", `[{"name":"v","e2eePassword":"${MARKER}\\q"}]`],
    ["bad unicode escape", `[{"name":"v","e2eePassword":"${MARKER}\\u12"}]`],
    ["raw control character", `[{"name":"v","e2eePassword":"${MARKER}\n"}]`],
    ["missing comma", `[{"name":"v" "e2eePassword":"${MARKER}"}]`],
    ["trailing text", `[{"name":"v","e2eePassword":"${MARKER}"}] ${MARKER}`],
    ["wrong type: array", `[{"name":"v","e2eePassword":["${MARKER}"]}]`],
    ["wrong type: object", `[{"name":"v","e2eePassword":{"p":"${MARKER}"}}]`],
    ["unknown key", `[{"name":"v","e2eePasword":"${MARKER}"}]`],
  ];
  for (const [label, raw] of broken) {
    test(`${label}: the marker is not in the message`, () => {
      const err = configError({ ...BASE, VAULTS_JSON: raw });
      expect(err.message).not.toContain(MARKER);
      expect(err.message).toContain("VAULTS_JSON");
    });
  }

  test("wrong type: number", () => {
    const err = configError({ ...BASE, VAULTS_JSON: '[{"name":"v","e2eePassword":8675309}]' });
    expect(err.message).not.toContain("8675309");
  });

  test("the unknown key's name is in the message", () => {
    const err = configError({ ...BASE, VAULTS_JSON: `[{"name":"v","e2eePasword":"${MARKER}"}]` });
    expect(err.message).toContain("e2eePasword");
  });
});

describe("empty values", () => {
  const ordinary = [
    "OBSIDIAN_AUTH_TOKEN",
    "DATA_DIR",
    "HTTP_PORT",
    "HTTP_HOST",
    "EMBEDDING_PROVIDER",
    "EMBEDDING_MODEL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "LOG_LEVEL",
    "OB_HEALTHZ_SYNC_FAILURE_THRESHOLD",
    "OB_SYNC_STALL_TIMEOUT_SECONDS",
    "OB_SYNC_STALL_POLL_SECONDS",
    "OB_SYNC_LOG_TAIL",
    "OB_SYNC_MAX_CRASHES",
    "OB_SYNC_MAX_STALL_KILLS",
  ];
  for (const name of ordinary) {
    test(`${name}= gives the same configuration as leaving it out`, () => {
      const { [name]: _dropped, ...unset } = BASE as Record<string, string>;
      expect(loadConfig({ ...BASE, [name]: "" })).toEqual(loadConfig(unset));
    });
  }

  test("VAULTS_JSON= fails exactly like an unset VAULTS_JSON", () => {
    const empty = configError({ OBSIDIAN_AUTH_TOKEN: "tk", VAULTS_JSON: "" });
    const unset = configError({ OBSIDIAN_AUTH_TOKEN: "tk" });
    expect(empty.message).toBe(unset.message);
  });

  test("OPENAI_API_KEY= with the openai provider fails like an unset key", () => {
    const env = { ...BASE, EMBEDDING_PROVIDER: "openai" };
    expect(configError({ ...env, OPENAI_API_KEY: "" }).message).toBe(configError(env).message);
  });

  test("DATA_DIR= keeps the default data directory", () => {
    expect(loadConfig({ ...BASE, DATA_DIR: "" }).dataDir).toBe("/data");
  });

  test("EMBEDDING_MODEL= keeps the provider's default model", () => {
    expect(loadConfig({ ...BASE, EMBEDDING_MODEL: "" }).embeddingModel).toBe(
      "Xenova/all-MiniLM-L6-v2",
    );
  });

  const syncConfig: [string, string][] = [
    ["OB_SYNC_FILE_TYPES", "fileTypes"],
    ["OB_SYNC_EXCLUDED_FOLDERS", "excludedFolders"],
    ["OB_SYNC_MODE", "mode"],
    ["OB_SYNC_CONFLICT_STRATEGY", "conflictStrategy"],
    ["OB_SYNC_DEVICE_NAME", "deviceName"],
    ["OB_SYNC_CONFIGS", "configs"],
  ];
  for (const [name, field] of syncConfig) {
    test(`${name}= is passed on empty`, () => {
      expect(loadConfig({ ...BASE, [name]: "" }).syncConfigEnv).toEqual({ [field]: "" });
    });
  }

  test("withoutEmptyValues keeps non-empty and undefined entries and drops other empties", () => {
    expect(withoutEmptyValues({ A: "x", B: "", C: undefined, OB_SYNC_MODE: "", D: " " })).toEqual({
      A: "x",
      C: undefined,
      OB_SYNC_MODE: "",
      D: " ",
    });
  });
});

describe("unknownSyncVariables", () => {
  test("lists OB_SYNC_ variables ob does not know, sorted", () => {
    expect(
      unknownSyncVariables({
        OB_SYNC_MODE: "pull-only",
        OB_SYNC_STALL_TIMEOUT_SECOND: "5",
        OB_SYNC_CONFLICT: "merge",
        OB_SYNC_MAX_CRASHES: "1",
        OB_HEALTHZ_SYNC_FAILURE_THRESHOLD: "3",
        OTHER: "x",
      }),
    ).toEqual(["OB_SYNC_CONFLICT", "OB_SYNC_STALL_TIMEOUT_SECOND"]);
  });

  test("every documented OB_SYNC_ variable is known", () => {
    expect(
      unknownSyncVariables({
        OB_SYNC_FILE_TYPES: "",
        OB_SYNC_EXCLUDED_FOLDERS: "",
        OB_SYNC_MODE: "",
        OB_SYNC_CONFLICT_STRATEGY: "",
        OB_SYNC_DEVICE_NAME: "",
        OB_SYNC_CONFIGS: "",
        OB_SYNC_STALL_TIMEOUT_SECONDS: "",
        OB_SYNC_STALL_POLL_SECONDS: "",
        OB_SYNC_LOG_TAIL: "",
        OB_SYNC_MAX_CRASHES: "",
        OB_SYNC_MAX_STALL_KILLS: "",
      }),
    ).toEqual([]);
  });

  test("an unknown variable that is empty or undefined is not reported", () => {
    expect(
      unknownSyncVariables({ OB_SYNC_TYPO: "", OB_SYNC_OTHER: undefined, OB_SYNC_SET: "1" }),
    ).toEqual(["OB_SYNC_SET"]);
  });

  test("an unknown variable does not fail loadConfig", () => {
    expect(() => loadConfig({ ...BASE, OB_SYNC_MODDE: "pull-only" })).not.toThrow();
  });
});
