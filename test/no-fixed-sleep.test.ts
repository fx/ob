import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { astGrep } from "./helpers/astGrep.ts";
import { tempDir } from "./helpers/tmp.ts";

const ROOT = join(import.meta.dir, "..");
const RULE = join(ROOT, "rules", "no-fixed-sleep.yml");

interface Finding {
  readonly range: { readonly start: { readonly line: number } };
}

function scan(source: string, file = "test/sample.test.ts"): { code: number; lines: number[] } {
  const dir = tempDir("no-fixed-sleep");
  mkdirSync(join(dir, "test", "helpers"), { recursive: true });
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, file), source);
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", "test", "src"], dir);
  const findings = JSON.parse(r.stdout.toString()) as Finding[];
  return {
    code: r.exitCode,
    lines: [...new Set(findings.map((f) => f.range.start.line + 1))].sort((a, b) => a - b),
  };
}

type Cell = readonly [cell: string, code: string];

const BUN_SLEEP_REJECTED: readonly Cell[] = [
  ["member call", "await Bun.sleep(5);"],
  ["member call, sync", "Bun.sleepSync(5);"],
  ["member read", "const nap = Bun.sleep;"],
  ["optional object", "await Bun?.sleep(5);"],
  ["optional call", "await Bun.sleep?.(5);"],
  ["optional object, sync", "Bun?.sleepSync(1);"],
  ["subscript, double-quoted", 'await Bun["sleep"](5);'],
  ["subscript, single-quoted", "Bun['sleepSync'](5);"],
  ["subscript, template", "await Bun[`sleep`](5);"],
  ["subscript, template, sync", "Bun[`sleepSync`](5);"],
  ["subscript, optional", 'await Bun?.["sleep"](5);'],
  ["subscript, read", 'const napAt = Bun["sleep"];'],
  ["subscript, unknown key", "await Bun[key](5);"],
  ["subscript, substituted template", 'await Bun[`sl${"eep"}`](5);'],
  ["subscript, escaped", 'await Bun["sl\\u0065ep"](5);'],
  ["destructure, shorthand", "const { sleep } = Bun;"],
  ["destructure, shorthand, sync", "const { sleepSync } = Bun;"],
  ["destructure, shorthand with default", "const { sleep = () => undefined } = Bun;"],
  ["destructure, shorthand with default, sync", "const { sleepSync = () => undefined } = Bun;"],
  ["destructure, alias", "const { sleep: doze } = Bun;"],
  ["destructure, alias with default", "const { sleepSync: still = () => undefined } = Bun;"],
  ["destructure, quoted key", 'const { "sleep": quoted } = Bun;'],
  ["destructure, computed string", 'const { ["sleep"]: computed } = Bun;'],
  ["destructure, computed template", "const { [`sleepSync`]: templated } = Bun;"],
  [
    "destructure, computed with spaces and default",
    'let { [ "sleep" ]: spaced = () => undefined } = Bun;',
  ],
  ["destructure, unknown key", "const { [key]: unknown } = Bun;"],
  ["destructure, substituted template", 'const { [`sl${"eep"}`]: substituted } = Bun;'],
  ["destructure, escaped computed", 'const { ["sl\\u0065ep"]: escapedComputed } = Bun;'],
  ["destructure, escaped quoted", 'const { "sl\\u0065ep": escapedQuoted } = Bun;'],
  ["destructure, beside rest", "const { file, sleep: napToo, ...others } = Bun;"],
  ["destructure, rest alone", "const { ...everything } = Bun;"],
  ["destructure, assignment", "({ sleep: assigned } = Bun);"],
];

const BUN_SLEEP_ALLOWED: readonly Cell[] = [
  ["zero delay, member", "await Bun.sleep(0);"],
  ["zero delay, sync", "Bun.sleepSync(0);"],
  ["zero delay, optional", "await Bun?.sleep(0);"],
  ["zero delay, subscript", 'await Bun["sleep"](0);'],
  ["zero delay, template subscript", "await Bun[`sleepSync`](0);"],
  ["other API, member", 'Bun.file("x");'],
  ["other API, subscript", 'Bun["file"]("x");'],
  ["other API, template subscript", 'Bun[`write`]("x", "y");'],
  ["other API, destructure", "const { file: bunFile } = Bun;"],
  ["other API, destructure alias", "const { write: put, spawn } = Bun;"],
  ["other API, computed string", 'const { ["file"]: quotedFile } = Bun;'],
  ["other API, computed template", "const { [`write`]: templatedWrite } = Bun;"],
  ["other API, alias with default", "const { file: defaultedFile = null } = Bun;"],
  ["plain string", 'expect(name).toBe("sleep");'],
  ["plain string, sync", 'const label = "sleepSync";'],
  ["other object, member", "await other.sleep(5);"],
  ["other object, subscript", 'await other["sleep"](5);'],
];

const TIMERS_REJECTED: readonly Cell[] = [
  ["bare call", "setTimeout(() => undefined, 20);"],
  ["bare call, interval", "setInterval(() => undefined, 10);"],
  ["bare call with arguments", "setTimeout(() => undefined, 5, 1);"],
  ["bare call with arguments, interval", "setInterval(() => undefined, 5, 1, 2);"],
  ["promise wrapper", "await new Promise((r) => setTimeout(r, 20));"],
  ["read", "const st = setTimeout;"],
  ["member call", "globalThis.setTimeout(() => undefined, 20);"],
  ["member call, interval", "globalThis.setInterval(() => undefined, 20);"],
  ["member call, other object", "timers.setTimeout(() => undefined, 20);"],
  ["member call with arguments", "globalThis.setTimeout(() => undefined, 1, 0);"],
  ["optional call", "setTimeout?.(() => undefined, 20);"],
  ["optional object", "globalThis?.setTimeout(() => undefined, 20);"],
  ["optional member call", "globalThis.setInterval?.(() => undefined, 20);"],
  ["subscript, double-quoted", 'globalThis["setTimeout"](() => undefined, 20);'],
  ["subscript, single-quoted", "self['setInterval'](() => undefined, 20);"],
  ["subscript, template", "globalThis[`setTimeout`](() => undefined, 20);"],
  ["subscript, optional", 'globalThis?.["setTimeout"](() => undefined, 20);'],
  ["subscript, read", 'const later = window["setTimeout"];'],
  ["subscript, unknown key", "globalThis[key](() => undefined, 20);"],
  ["subscript, substituted template", 'globalThis[`set${"Timeout"}`](() => undefined, 20);'],
  ["subscript, escaped", 'globalThis["setT\\u0069meout"](() => undefined, 20);'],
  ["destructure, shorthand", "const { setInterval } = globalThis;"],
  ["destructure, shorthand with default", "const { setTimeout = () => undefined } = globalThis;"],
  ["destructure, alias", "const { setTimeout: delay } = globalThis;"],
  [
    "destructure, alias with default",
    "const { setTimeout: delayed = () => undefined } = globalThis;",
  ],
  ["destructure, quoted key", 'const { "setTimeout": quotedTimer } = globalThis;'],
  ["destructure, computed string", 'const { ["setInterval"]: computedTimer } = globalThis;'],
  ["destructure, computed template", "const { [`setTimeout`]: templatedTimer } = globalThis;"],
  ["destructure, unknown key", "const { [key]: unknownGlobal } = globalThis;"],
  ["destructure, escaped", 'const { ["setT\\u0069meout"]: escapedGlobal } = globalThis;'],
  ["destructure, beside rest", "const { setTimeout: wait, ...restOfWindow } = window;"],
  ["destructure, assignment", "({ setInterval: every } = globalThis);"],
  ["import, named", 'import { setInterval } from "node:timers";'],
  ["import, alias", 'import { setTimeout as sleepFor } from "node:timers/promises";'],
  ["import, quoted name", 'import { "setTimeout" as quotedSleep } from "timers/promises";'],
  ["import, namespace", 'import * as timerNs from "timers/promises";'],
  ["import, default", 'import timersDefault from "timers";'],
  ["import, scheduler (scheduler.wait)", 'import { scheduler } from "node:timers/promises";'],
  [
    "import, quoted scheduler",
    'import { "scheduler" as quotedScheduler } from "node:timers/promises";',
  ],
  [
    "import, escaped scheduler",
    'import { "sch\\u0065duler" as escapedScheduler } from "node:timers/promises";',
  ],
  ["import, promises", 'import { promises as timed } from "node:timers";'],
  ["re-export, all", 'export * from "node:timers";'],
  ["re-export, namespace", 'export * as timerExports from "timers/promises";'],
  ["re-export, named", 'export { setTimeout } from "timers";'],
  ["re-export, quoted", 'export { "setInterval" as everyExport } from "timers";'],
  ["re-export, scheduler", 'export { scheduler as sched } from "node:timers/promises";'],
  ["require", 'const t = require("timers");'],
  ["require, destructured scheduler", 'const { scheduler: sc } = require("node:timers/promises");'],
  ["require, template", "const tp = require(`timers/promises`);"],
  ["dynamic import", 'await import("node:timers/promises");'],
  ["dynamic import, scheduler.wait", 'await (await import("timers/promises")).scheduler.wait(5);'],
  ["dynamic import, template", "await import(`node:timers`);"],
];

const TIMERS_ALLOWED: readonly Cell[] = [
  ["zero delay, bare", "setTimeout(() => undefined, 0);"],
  ["zero delay, no delay", "setTimeout(() => undefined);"],
  ["zero delay, interval", "setInterval(() => undefined, 0);"],
  ["zero delay with arguments", "setTimeout(() => undefined, 0, 1);"],
  ["zero delay with arguments, interval", "setInterval(() => undefined, 0, 1, 2);"],
  ["zero delay, member", "globalThis.setTimeout(() => undefined, 0);"],
  ["zero delay, member, no delay", "globalThis.setInterval(() => undefined);"],
  ["zero delay, member with arguments", "globalThis.setTimeout(() => undefined, 0, 1);"],
  ["zero delay, member with arguments, interval", "globalThis.setInterval(() => undefined, 0, 1);"],
  ["zero delay, optional call", "setTimeout?.(() => undefined, 0);"],
  ["zero delay, optional object", "globalThis?.setInterval(() => undefined, 0);"],
  ["zero delay, subscript", 'globalThis["setTimeout"](() => undefined, 0);'],
  [
    "zero delay, template subscript with arguments",
    "globalThis[`setInterval`](() => undefined, 0, 1);",
  ],
  ["plain string", 'expect(name).toBe("setTimeout");'],
  ["plain string, list", 'const names = ["setInterval", "setTimeout"];'],
  ["plain string, spy target", 'spyOn(globalThis, "setTimeout");'],
  ["type query", "let h: ReturnType<typeof setTimeout> | undefined;"],
  ["setImmediate", "setImmediate(() => undefined);"],
  ["setImmediate, member", "globalThis.setImmediate(() => undefined);"],
  ["setImmediate, destructure", "const { setImmediate: turn } = globalThis;"],
  ["setImmediate, import", 'import { setImmediate } from "node:timers";'],
  [
    "setImmediate, import alias",
    'import { setImmediate as yieldTurn } from "node:timers/promises";',
  ],
  [
    "setImmediate, quoted import",
    'import { "setImmediate" as quotedImmediate } from "node:timers";',
  ],
  ["setImmediate, re-export", 'export { setImmediate as nextTurn } from "timers";'],
  ["clear", "clearTimeout(h);"],
  ["clear, interval", "clearInterval(h);"],
  ["clear, import", 'import { clearTimeout as clear } from "timers";'],
  ["side-effect import", 'import "node:timers";'],
  ["other global, computed string", 'const { ["queueMicrotask"]: micro } = globalThis;'],
  ["other global, subscript", 'globalThis["fetch"]("u");'],
  ["queueMicrotask", "queueMicrotask(() => undefined);"],
  ["wait helper", "await waitFor(() => true);"],
  ["wait helper, quiet period", "await quietPeriod(50);"],
];

const REJECTED = [...BUN_SLEEP_REJECTED, ...TIMERS_REJECTED];
const ALLOWED = [...BUN_SLEEP_ALLOWED, ...TIMERS_ALLOWED];

function verdicts(cells: readonly Cell[]): Record<string, boolean> {
  const result = scan([...cells.map(([, code]) => code), ""].join("\n"));
  const reported = new Set(result.lines);
  return Object.fromEntries(cells.map(([cell], i) => [cell, reported.has(i + 1)]));
}

function every(cells: readonly Cell[], value: boolean): Record<string, boolean> {
  return Object.fromEntries(cells.map(([cell]) => [cell, value]));
}

test("every way of reaching Bun's sleep is reported, and its zero delay and other APIs are not", () => {
  expect(verdicts(BUN_SLEEP_REJECTED)).toEqual(every(BUN_SLEEP_REJECTED, true));
  expect(verdicts(BUN_SLEEP_ALLOWED)).toEqual(every(BUN_SLEEP_ALLOWED, false));
});

test("every way of reaching a timed timer is reported, and zero delays, strings and the other timers are not", () => {
  expect(verdicts(TIMERS_REJECTED)).toEqual(every(TIMERS_REJECTED, true));
  expect(verdicts(TIMERS_ALLOWED)).toEqual(every(TIMERS_ALLOWED, false));
});

test("each cell is judged the same alone as beside the others", () => {
  const mixed = [...REJECTED, ...ALLOWED];
  expect(verdicts(mixed)).toEqual({ ...every(REJECTED, true), ...every(ALLOWED, false) });
  const result = scan(ALLOWED.map(([, code]) => code).join("\n"));
  expect(result.lines).toEqual([]);
  expect(result.code).toBe(0);
});

test("the test tree outside the wait helpers has no fixed sleep", () => {
  const r = astGrep(["scan", "--rule", RULE, "--json=compact", "test"], ROOT);
  expect(JSON.parse(r.stdout.toString())).toEqual([]);
  expect(r.exitCode).toBe(0);
});

test("the helper itself and code outside test/ are not its concern", () => {
  expect(scan("await Bun.sleep(5);", "test/helpers/wait.ts")).toEqual({ code: 0, lines: [] });
  expect(scan("await Bun.sleep(5);", "src/sample.ts")).toEqual({ code: 0, lines: [] });
  expect(scan("await Bun.sleep(5);", "test/helpers/other.ts")).toEqual({ code: 1, lines: [1] });
});
