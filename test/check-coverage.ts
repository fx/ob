import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

interface FileStats {
  readonly file: string;
  readonly linesFound: number;
  readonly linesHit: number;
  readonly fnFound: number;
  readonly fnHit: number;
  readonly uncoveredLines: readonly number[];
}

function parseLcov(text: string): FileStats[] {
  const stats: FileStats[] = [];
  let cur: {
    file: string;
    lf: number;
    lh: number;
    fnf: number;
    fnh: number;
    uncovered: number[];
  } | null = null;

  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) {
      cur = { file: line.slice(3), lf: 0, lh: 0, fnf: 0, fnh: 0, uncovered: [] };
    } else if (cur === null) {
    } else if (line.startsWith("DA:")) {
      const [lnRaw, hitsRaw] = line.slice(3).split(",");
      const ln = Number(lnRaw);
      const hits = Number(hitsRaw);
      if (Number.isFinite(ln) && Number.isFinite(hits) && hits === 0) {
        cur.uncovered.push(ln);
      }
    } else if (line.startsWith("LF:")) {
      cur.lf = Number(line.slice(3));
    } else if (line.startsWith("LH:")) {
      cur.lh = Number(line.slice(3));
    } else if (line.startsWith("FNF:")) {
      cur.fnf = Number(line.slice(4));
    } else if (line.startsWith("FNH:")) {
      cur.fnh = Number(line.slice(4));
    } else if (line === "end_of_record") {
      stats.push({
        file: cur.file,
        linesFound: cur.lf,
        linesHit: cur.lh,
        fnFound: cur.fnf,
        fnHit: cur.fnh,
        uncoveredLines: cur.uncovered,
      });
      cur = null;
    }
  }
  return stats;
}

function sourceFiles(root: string): string[] {
  const dir = join(root, "src");
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((p) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(p) && !/\.d\.[mc]?ts$/.test(p))
    .map((p) => relative(root, join(dir, p)).split("\\").join("/"))
    .sort();
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

function transpilesToNothing(abs: string): boolean {
  return transpiler.transformSync(readFileSync(abs, "utf8")).trim() === "";
}

function fail(msg: string): never {
  console.error(`[check-coverage] ${msg}`);
  process.exit(1);
}

const lcovPath = resolve(process.argv[2] ?? "coverage/lcov.info");
const root = resolve(process.argv[3] ?? ".");
if (!existsSync(lcovPath)) {
  fail(`lcov report not found at ${lcovPath}; run \`bun test --coverage\` first`);
}

const stats = parseLcov(readFileSync(lcovPath, "utf8"));
const srcStats = stats.filter((s) => s.file.startsWith("src/"));
if (srcStats.length === 0) {
  fail("no src/ files found in lcov report — coverage data missing");
}

const failures: string[] = [];
const reported = new Set(srcStats.map((s) => s.file));
for (const file of sourceFiles(root)) {
  if (!reported.has(file) && !transpilesToNothing(join(root, file))) {
    failures.push(`${file}: not loaded by any test`);
  }
}
for (const s of srcStats) {
  if (s.linesFound === 0) {
    failures.push(`${s.file}: no executable lines reported (file empty or not loaded by tests)`);
    continue;
  }
  if (s.linesHit !== s.linesFound) {
    failures.push(
      `${s.file}: line coverage ${s.linesHit}/${s.linesFound} (uncovered: ${s.uncoveredLines.join(", ")})`,
    );
  }
  if (s.fnFound > 0 && s.fnHit !== s.fnFound) {
    failures.push(`${s.file}: function coverage ${s.fnHit}/${s.fnFound}`);
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`[check-coverage] ${f}`);
  process.exit(1);
}

console.log(`[check-coverage] ${srcStats.length} src/ files at 100% line + function coverage`);
