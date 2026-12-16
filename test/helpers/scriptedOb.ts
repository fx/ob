import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { tempDir } from "./tmp.ts";

const SCRIPT = resolve(import.meta.dir, "scripted-ob.sh");

export interface ScriptedInvocation {
  readonly pid: number;
  readonly command: string;
  readonly slug: string;
}

export interface ScriptedOb {
  readonly bin: string;
  readonly dir: string;
  plan(command: string, slug: string | null, steps: readonly string[]): void;
  invocations(): ScriptedInvocation[];
  ready(): ScriptedInvocation[];
  pids(): number[];
  cleanup(): void;
}

export function processAlive(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return false;
  }
  const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  return state !== "Z" && state !== "X";
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", () => "'\\''")}'`;
}

export function obWrapper(planDir: string, script: string): string {
  return `#!/bin/sh\nPATH=/usr/bin:/bin OB_SCRIPT_PLAN=${shellQuote(planDir)} exec /bin/bash ${shellQuote(script)} "$@"\n`;
}

export function createScriptedOb(parent: string = tmpdir()): ScriptedOb {
  const dir = tempDir("scripted", parent);
  const bin = join(dir, "ob");
  writeFileSync(bin, obWrapper(dir, SCRIPT));
  chmodSync(bin, 0o755);
  const pidDir = join(dir, "pids");

  const pids = (): number[] =>
    existsSync(pidDir) ? readdirSync(pidDir).map((name) => Number(name)) : [];

  return {
    bin,
    dir,
    plan(command, slug, steps): void {
      const name = slug === null ? `plan.${command}` : `plan.${command}.${slug}`;
      writeFileSync(join(dir, name), `${steps.join("\n")}\n`);
    },
    invocations(): ScriptedInvocation[] {
      const out: ScriptedInvocation[] = [];
      for (const pid of pids()) {
        const [command = "", slug = ""] = readFileSync(join(pidDir, String(pid)), "utf8")
          .trim()
          .split(" ");
        out.push({ pid, command, slug });
      }
      return out;
    },
    ready(): ScriptedInvocation[] {
      return this.invocations().filter((i) => existsSync(join(dir, "ready", String(i.pid))));
    },
    pids,
    cleanup(): void {
      for (const pid of pids()) {
        if (!processAlive(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
