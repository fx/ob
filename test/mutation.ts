import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { removeTempDir, tempDir } from "./helpers/tmp.ts";

export interface MutationModule {
  readonly mutate: readonly string[];
  readonly tests: readonly string[];
  readonly floor: number;
}

interface ReportMutant {
  readonly status: string;
}

interface Report {
  readonly files: Readonly<Record<string, { readonly mutants: readonly ReportMutant[] }>>;
}

export interface ModuleScore {
  readonly detected: number;
  readonly valid: number;
  readonly score: number;
}

const DETECTED = new Set(["Killed", "Timeout"]);
const UNDETECTED = new Set(["Survived", "NoCoverage"]);

export function readModules(configPath: string): Record<string, MutationModule> {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    modules?: Record<string, MutationModule>;
  };
  if (config.modules === undefined) throw new Error(`${configPath}: no "modules" entry`);
  return config.modules;
}

function inModule(file: string, mod: MutationModule): boolean {
  return mod.mutate.some((glob) => new Bun.Glob(glob).match(file));
}

export function unassignedFiles(root: string, modules: Record<string, MutationModule>): string[] {
  const problems: string[] = [];
  const files = (readdirSync(join(root, "src"), { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `src/${f.split("\\").join("/")}`)
    .sort();
  for (const file of files) {
    const owners = Object.keys(modules).filter((name) => {
      const mod = modules[name];
      return mod !== undefined && inModule(file, mod);
    });
    if (owners.length !== 1) {
      problems.push(`${file}: in ${owners.length === 0 ? "no module" : owners.join(", ")}`);
    }
  }
  for (const [name, mod] of Object.entries(modules)) {
    if (!(mod.floor >= 0 && mod.floor <= 100)) problems.push(`${name}: floor ${mod.floor}`);
  }
  return problems;
}

export function unmatchedTests(root: string, modules: Record<string, MutationModule>): string[] {
  const tests = (readdirSync(join(root, "test"), { recursive: true }) as string[])
    .map((f) => `test/${f.split("\\").join("/")}`)
    .filter((f) => f.endsWith(".test.ts"));
  const problems: string[] = [];
  for (const [name, mod] of Object.entries(modules)) {
    if (mod.tests.length === 0) problems.push(`${name}: no test paths`);
    for (const filter of mod.tests) {
      if (!tests.some((f) => f.includes(filter))) {
        problems.push(`${name}: test path ${filter} selects no test file`);
      }
    }
  }
  return problems;
}

export function moduleScore(report: Report, mod: MutationModule): ModuleScore {
  let detected = 0;
  let valid = 0;
  for (const [file, entry] of Object.entries(report.files)) {
    if (!inModule(file, mod)) continue;
    for (const m of entry.mutants) {
      if (DETECTED.has(m.status)) {
        detected++;
        valid++;
      } else if (UNDETECTED.has(m.status)) {
        valid++;
      }
    }
  }
  const score = valid === 0 ? 100 : Math.floor((detected / valid) * 10000) / 100;
  return { detected, valid, score };
}

export function checkModule(
  name: string,
  mod: MutationModule,
  report: Report,
): { ok: boolean; message: string } {
  const s = moduleScore(report, mod);
  const summary = `${name}: score ${s.score}% (${s.detected}/${s.valid} detected), floor ${mod.floor}%`;
  if (s.valid === 0) return { ok: false, message: `${name}: the report has no mutant in it` };
  if (s.score < mod.floor) return { ok: false, message: `${summary}: below its floor` };
  if (Math.floor(s.score) > mod.floor) {
    return { ok: true, message: `${summary}: raise the floor to ${Math.floor(s.score)}` };
  }
  return { ok: true, message: summary };
}

export function runWithScratch(
  cmd: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
): number {
  const scratch = tempDir("mutation");
  try {
    const proc = Bun.spawnSync([...cmd], {
      cwd,
      env: { ...env, OB_MUTATION_SCRATCH: scratch },
      stdout: "inherit",
      stderr: "inherit",
    });
    return proc.exitCode ?? 1;
  } finally {
    removeTempDir(scratch);
  }
}

function moduleNamed(modules: Record<string, MutationModule>, name: string | undefined) {
  const mod = name === undefined ? undefined : modules[name];
  if (name === undefined || mod === undefined) {
    console.error(`[mutation] unknown module ${name}; known: ${Object.keys(modules).join(", ")}`);
    process.exit(2);
  }
  return { name, mod };
}

function main(argv: readonly string[]): void {
  const root = resolve(import.meta.dir, "..");
  const configPath = join(root, "stryker.config.json");
  const modules = readModules(configPath);
  const [command, arg, ...rest] = argv;

  if (command === "modules") {
    const problems = [...unassignedFiles(root, modules), ...unmatchedTests(root, modules)];
    if (problems.length > 0) {
      for (const p of problems) console.error(`[mutation] ${p}`);
      process.exit(1);
    }
    console.log(JSON.stringify(Object.keys(modules)));
    return;
  }

  if (command === "run" || command === "check") {
    const { name, mod } = moduleNamed(modules, arg);
    if (command === "run") {
      const code = runWithScratch(
        [join(root, "node_modules/.bin/stryker"), "run", "--mutate", mod.mutate.join(","), ...rest],
        root,
        { ...process.env, OB_MUTATION_TESTS: mod.tests.join(" ") },
      );
      if (code !== 0) process.exit(code);
    }
    const reportPath =
      command === "check" && rest[0] !== undefined
        ? resolve(rest[0])
        : join(root, "reports/mutation/mutation.json");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as Report;
    const result = checkModule(name, mod, report);
    (result.ok ? console.log : console.error)(`[mutation] ${result.message}`);
    if (!result.ok) process.exit(1);
    return;
  }

  console.error(
    "usage: bun --no-env-file test/mutation.ts modules | run <module> [stryker args] | check <module> [report]",
  );
  process.exit(2);
}

if (import.meta.main) main(process.argv.slice(2));
