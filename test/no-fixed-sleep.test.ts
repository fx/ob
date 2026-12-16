import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { astGrep } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const RULE = join(ROOT, "no-fixed-sleep.yml");

interface Finding {
  readonly range: { readonly start: { readonly line: number } };
}

function scan(source: string): { code: number; lines: number[] } {
  const dir = tempDir("no-fixed-sleep");
  writeFileSync(join(dir, "sample.test.ts"), source);
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", dir], dir);
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    lines: [...new Set(findings.map((f) => f.range.start.line + 1))].sort((a, b) => a - b),
  };
}

const SLEEPS = [
  'import { setTimeout as sleep } from "node:timers/promises";',
  'import * as timers from "timers/promises";',
  'import { setInterval as every } from "node:timers";',
  'import timers from "timers";',
  'import { scheduler } from "node:timers/promises";',
  'import { promises as timed } from "node:timers";',
  'const t = require("timers");',
  'await import("node:timers/promises");',
  "await new Promise((r) => setTimeout(r, 20));",
  "setTimeout(() => undefined, 5, 1);",
  "setInterval(() => undefined, 5, 1, 2);",
  "globalThis.setTimeout(() => undefined, 1, 0);",
  "setInterval(() => undefined, 10);",
  "globalThis.setTimeout(() => undefined, 20);",
  "globalThis.setInterval(() => undefined, 20);",
  "timers.setTimeout(() => undefined, 20);",
  'globalThis["setTimeout"](() => undefined, 20);',
  "const st = setTimeout;",
  "const { setTimeout: later } = globalThis;",
  "const { setInterval } = globalThis;",
  "await Bun.sleep(5);",
  "Bun.sleepSync(1);",
  "const nap = Bun.sleep;",
  "const { sleep: doze } = Bun;",
  "const { sleepSync } = Bun;",
  "const { file, sleep } = Bun;",
  'const { "sleep": quoted } = Bun;',
  "let { sleepSync: still, ...others } = Bun;",
  "const { sleep = () => undefined } = Bun;",
  "const { sleepSync = () => undefined } = Bun;",
  "const { sleep: defaulted = () => undefined } = Bun;",
  'const { ["sleep"]: computed } = Bun;',
  "const { [`sleepSync`]: templated } = Bun;",
  'let { [ "sleep" ]: spaced = () => undefined } = Bun;',
  "const { [key]: unknown } = Bun;",
  'const { [`sl${"eep"}`]: substituted } = Bun;',
  'const { ["sl\\u0065ep"]: escapedComputed } = Bun;',
  'const { "sl\\u0065ep": escapedQuoted } = Bun;',
  "const { ...everything } = Bun;",
  "({ sleep: assigned } = Bun);",
  "const { [key]: unknownGlobal } = globalThis;",
  'const { ["setT\\u0069meout"]: escapedGlobal } = globalThis;',
  'import { "scheduler" as quotedScheduler } from "node:timers/promises";',
  'import { "sch\\u0065duler" as escapedScheduler } from "node:timers/promises";',
  'export * from "node:timers";',
  'export { setImmediate } from "timers";',
];

const ALLOWED = [
  "setTimeout(() => undefined, 0);",
  "setTimeout(() => undefined);",
  "setInterval(() => undefined, 0);",
  "globalThis.setTimeout(() => undefined, 0);",
  "globalThis.setInterval(() => undefined);",
  "setTimeout(() => undefined, 0, 1);",
  "setInterval(() => undefined, 0, 1, 2);",
  "globalThis.setTimeout(() => undefined, 0, 1);",
  "globalThis.setInterval(() => undefined, 0, 1);",
  "const { file } = Bun;",
  "const { write: put, spawn } = Bun;",
  'const { ["file"]: quotedFile } = Bun;',
  "const { [`write`]: templatedWrite } = Bun;",
  "const { file: defaultedFile = null } = Bun;",
  "const { setImmediate: turn } = globalThis;",
  'const { ["queueMicrotask"]: micro } = globalThis;',
  'import { "setImmediate" as quotedImmediate } from "node:timers";',
  'import { setImmediate } from "node:timers";',
  'import { clearTimeout as clear } from "timers";',
  'import { setImmediate as yieldTurn } from "node:timers/promises";',
  "await Bun.sleep(0);",
  "setImmediate(() => undefined);",
  "queueMicrotask(() => undefined);",
  "let h: ReturnType<typeof setTimeout> | undefined;",
  "clearTimeout(h);",
  "await waitFor(() => true);",
  "await quietPeriod(50);",
  "",
];

test("reports every timed wait, however the timer is reached, and accepts zero delays and the wait helpers", () => {
  const result = scan([...SLEEPS, ...ALLOWED].join("\n"));
  expect(result.lines).toEqual(SLEEPS.map((_s, i) => i + 1));
  expect(result.code).not.toBe(0);
});

test("a file that only waits on conditions passes", () => {
  const result = scan(ALLOWED.join("\n"));
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});

test("the test tree outside the wait helpers has no fixed sleep", () => {
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", "test"], ROOT);
  const findings = JSON.parse(r.stdout.toString()) as { file: string }[];
  expect([...new Set(findings.map((f) => f.file))]).toEqual(["test/helpers/wait.ts"]);
});
