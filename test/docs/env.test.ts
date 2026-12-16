import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../src/config/index.ts";
import {
  codeSpans,
  column,
  own,
  plant,
  readRepoFile,
  section,
  tableWithHeader,
} from "./helpers.ts";

type Env = Readonly<Record<string, string>>;

interface Sources {
  readonly architecture: string;
  readonly readme: string;
  readonly envExample: string;
  readonly configSource: string;
}

interface Row {
  readonly where: string;
  readonly name: string;
  readonly required: string;
  readonly description: string;
}

interface Default {
  readonly value: string;
  readonly provider?: string;
}

const REQUIRED: Env = { VAULTS_JSON: '[{"name":"v"}]' };

const PROVIDERS: Readonly<Record<string, Env>> = {
  transformers: { EMBEDDING_PROVIDER: "transformers" },
  openai: { EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "sk-docs-check" },
};

const BASES: readonly Env[] = [{}, ...Object.values(PROVIDERS)];

const PROBE = "7";

function sources(): Sources {
  return {
    architecture: readRepoFile("docs/specs/architecture/index.md"),
    readme: readRepoFile("README.md"),
    envExample: readRepoFile(".env.example"),
    configSource: readRepoFile("src/config/index.ts"),
  };
}

function outcome(env: Env): unknown {
  try {
    return { config: loadConfig({ ...env }) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

function sameOutcome(a: Env, b: Env): boolean {
  return Bun.deepEquals(outcome(a), outcome(b), true);
}

function namesRead(configSource: string): string[] {
  const names = [...configSource.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1] ?? "");
  return [...new Set(names)].sort();
}

function rows(doc: string, heading: string, where: string): Row[] {
  const table = tableWithHeader(section(doc, heading), "Variable");
  if (table === undefined) return [];
  const required = column(table, "Required");
  const description = column(table, "Description");
  return table.rows.map((r) => ({
    where,
    name: codeSpans(r[0] ?? "")[0] ?? r[0] ?? "",
    required: r[required] ?? "",
    description: r[description] ?? "",
  }));
}

function documentedDefaults(description: string): Default[] {
  const marked = /`([^`]+)` \(default\)/.exec(description);
  if (marked?.[1] !== undefined) return [{ value: marked[1] }];
  const at = description.indexOf("Default `");
  if (at < 0) return [];
  const clause = description.slice(at).split(/[.;](?:\s|$)/)[0] ?? "";
  const perProvider = [...clause.matchAll(/`([^`]+)`[^`]*? for `([^`]+)`/g)].map((m) => ({
    value: m[1] ?? "",
    provider: m[2] ?? "",
  }));
  if (perProvider.length > 0) return perProvider;
  const first = codeSpans(clause)[0];
  return first === undefined ? [] : [{ value: first }];
}

function covered(name: string, documented: readonly string[]): boolean {
  return documented.some((d) => (d.endsWith("*") ? name.startsWith(d.slice(0, -1)) : d === name));
}

function compareNames(
  where: string,
  documented: readonly string[],
  read: readonly string[],
): string[] {
  const missing = read
    .filter((n) => !covered(n, documented))
    .map((n) => `${where}: ${n} is read but not documented`);
  const extra = documented
    .filter((d) => (d.endsWith("*") ? !read.some((n) => covered(n, [d])) : !read.includes(d)))
    .map((d) => `${where}: ${d} is documented but not read`);
  return [...missing, ...extra];
}

function withProvider(env: Env): string {
  return env.EMBEDDING_PROVIDER === undefined
    ? ""
    : ` with EMBEDDING_PROVIDER=${env.EMBEDDING_PROVIDER}`;
}

function firstChange(bases: readonly Env[], name: string, value: string): Env | undefined {
  return bases.find((providerEnv) => {
    if (Object.hasOwn(providerEnv, name)) return false;
    const base = { ...REQUIRED, ...providerEnv };
    return !sameOutcome(base, { ...base, [name]: value });
  });
}

function checkDefaults(row: Row): string[] {
  return documentedDefaults(row.description).flatMap((d) => {
    const providerEnv = d.provider === undefined ? undefined : own(PROVIDERS, d.provider);
    if (d.provider !== undefined && providerEnv === undefined)
      return [`${row.where}: ${row.name} names unknown provider ${d.provider}`];
    const bases = providerEnv === undefined ? BASES : [providerEnv];
    const changed = firstChange(bases, row.name, d.value);
    return changed === undefined
      ? []
      : [
          `${row.where}: ${row.name} documents default ${JSON.stringify(d.value)}${d.provider === undefined ? withProvider(changed) : ` for ${d.provider}`}, which is not what loadConfig uses`,
        ];
  });
}

interface ExampleLine {
  readonly name: string;
  readonly value: string;
  readonly commented: boolean;
}

function exampleLines(text: string): ExampleLine[] {
  return text.split("\n").flatMap((line) => {
    const m = /^(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m === null) return [];
    return [{ name: m[2] ?? "", value: m[3] ?? "", commented: m[1] !== undefined }];
  });
}

function checkExample(
  text: string,
  read: readonly string[],
  required: readonly string[],
): string[] {
  const lines = exampleLines(text);
  const problems = compareNames(
    ".env.example",
    lines.map((l) => l.name),
    read,
  );
  for (const line of lines) {
    if (line.value === "" || required.includes(line.name)) continue;
    const changed = firstChange(BASES, line.name, line.value);
    if (changed !== undefined) {
      problems.push(
        `.env.example: ${line.commented ? "# " : ""}${line.name}=${line.value} is not the default${withProvider(changed)}`,
      );
    }
  }
  return problems;
}

function envProblems(src: Sources): string[] {
  const read = namesRead(src.configSource);
  const architecture = rows(src.architecture, "### Configuration", "architecture spec");
  const readme = rows(src.readme, "## Configuration", "README");
  const problems: string[] = [];
  if (read.length === 0) problems.push("src/config/index.ts reads no variable");
  if (architecture.length === 0) problems.push("architecture spec: no Configuration table");
  if (readme.length === 0) problems.push("README: no Configuration table");
  problems.push(
    ...compareNames(
      "architecture spec",
      architecture.map((r) => r.name),
      read,
    ),
  );
  problems.push(
    ...compareNames(
      "README",
      readme.map((r) => r.name),
      read,
    ),
  );
  for (const row of readme.filter((r) => r.name.includes("*"))) {
    problems.push(`README: ${row.name} must be listed variable by variable`);
  }
  for (const row of [...architecture, ...readme]) problems.push(...checkDefaults(row));
  const required = architecture.filter((r) => r.required === "yes").map((r) => r.name);
  problems.push(...checkExample(src.envExample, read, required));
  return problems;
}

describe("environment variables in the documents", () => {
  test("every name src/config reads changes what loadConfig returns", () => {
    const read = namesRead(sources().configSource);
    expect(read.length).toBeGreaterThan(0);
    expect(read.filter((name) => firstChange(BASES, name, PROBE) === undefined)).toEqual([]);
  });

  test("the tables and .env.example name exactly those variables, with the defaults loadConfig uses", () => {
    expect(envProblems(sources())).toEqual([]);
  });

  test("a default changed in the architecture table fails", () => {
    const src = sources();
    const architecture = plant(
      src.architecture,
      "HTTP listener port. Default `3000`.",
      "HTTP listener port. Default `3001`.",
    );
    expect(envProblems({ ...src, architecture })).toEqual([
      'architecture spec: HTTP_PORT documents default "3001", which is not what loadConfig uses',
    ]);
  });

  test("a variable missing from the README table fails", () => {
    const src = sources();
    const row = src.readme.split("\n").find((line) => line.startsWith("| `LOG_LEVEL` |")) ?? "";
    const readme = plant(src.readme, `${row}\n`, "");
    expect(envProblems({ ...src, readme })).toEqual([
      "README: LOG_LEVEL is read but not documented",
    ]);
  });

  test("a model set in .env.example that is wrong for another provider fails", () => {
    const src = sources();
    const envExample = `${src.envExample}\nEMBEDDING_MODEL=Xenova/all-MiniLM-L6-v2\n`;
    expect(envProblems({ ...src, envExample })).toEqual([
      ".env.example: EMBEDDING_MODEL=Xenova/all-MiniLM-L6-v2 is not the default with EMBEDDING_PROVIDER=openai",
    ]);
  });

  test("a variable is never checked against a provider setting that sets it itself", () => {
    expect(firstChange(BASES, "EMBEDDING_PROVIDER", "transformers")).toBeUndefined();
    expect(firstChange(BASES, "EMBEDDING_PROVIDER", "openai")).toEqual({});
  });

  test("a commented-out model in .env.example that is wrong for another provider fails", () => {
    const src = sources();
    const envExample = plant(
      src.envExample,
      "# EMBEDDING_MODEL=\n",
      "# EMBEDDING_MODEL=Xenova/all-MiniLM-L6-v2\n",
    );
    expect(envProblems({ ...src, envExample })).toEqual([
      ".env.example: # EMBEDDING_MODEL=Xenova/all-MiniLM-L6-v2 is not the default with EMBEDDING_PROVIDER=openai",
    ]);
  });

  test("a default stated for no provider holds under every provider", () => {
    const src = sources();
    const architecture = plant(
      src.architecture,
      "| `EMBEDDING_MODEL` | no | Provider-specific model id. Default `Xenova/all-MiniLM-L6-v2` (384-dim) for `transformers`, `text-embedding-3-small` for `openai`. |",
      "| `EMBEDDING_MODEL` | no | Provider-specific model id. Default `Xenova/all-MiniLM-L6-v2`. |",
    );
    expect(envProblems({ ...src, architecture })).toEqual([
      'architecture spec: EMBEDDING_MODEL documents default "Xenova/all-MiniLM-L6-v2" with EMBEDDING_PROVIDER=openai, which is not what loadConfig uses',
    ]);
  });

  test("a default stated per provider is read for each provider", () => {
    expect(
      documentedDefaults(
        "Provider-specific model id. Default `a/b` (384-dim) for `transformers`, `c` for `openai`. Changing it re-embeds.",
      ),
    ).toEqual([
      { value: "a/b", provider: "transformers" },
      { value: "c", provider: "openai" },
    ]);
    expect(documentedDefaults("`true` (default) or `false`.")).toEqual([{ value: "true" }]);
    expect(documentedDefaults("Default `3`; `0` takes sync out.")).toEqual([{ value: "3" }]);
    expect(documentedDefaults("API key.")).toEqual([]);
  });
});
