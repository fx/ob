import type { SpawnHandle, SpawnOpts, Spawner } from "../../src/obsidian/spawn.ts";

export interface RecordedCall {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly opts?: SpawnOpts;
}

export interface ScriptedHandle {
  readonly stdout?: readonly string[];
  readonly stderr?: readonly string[];
  readonly exitCode?: number;
  readonly pid?: number;
  readonly exitWhen?: Promise<number>;
  readonly onKill?: (signal: NodeJS.Signals) => void;
  readonly pidOverride?: number | null;
}

type Script = ScriptedHandle | ((call: RecordedCall) => ScriptedHandle);

export interface FakeSpawnerOptions {
  readonly defaultHandle?: ScriptedHandle;
}

export interface FakeSpawner extends Spawner {
  readonly calls: readonly RecordedCall[];
  enqueue(script: Script): void;
}

function streamFromLines(lines: readonly string[] | undefined): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      if (lines !== undefined) {
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${line}\n`));
        }
      }
      controller.close();
    },
  });
}

let pidCounter = 1_000;

export function createFakeSpawner(opts: FakeSpawnerOptions = {}): FakeSpawner {
  const calls: RecordedCall[] = [];
  const scripts: Script[] = [];
  const defaultHandle: ScriptedHandle = opts.defaultHandle ?? { exitCode: 0 };

  const spawner: FakeSpawner = {
    calls,
    enqueue(script: Script): void {
      scripts.push(script);
    },
    run(cmd, args, runOpts): SpawnHandle {
      const optsObj = runOpts;
      const call: RecordedCall =
        optsObj === undefined ? { cmd, args } : { cmd, args, opts: optsObj };
      calls.push(call);
      const next = scripts.shift();
      const scripted =
        next === undefined ? defaultHandle : typeof next === "function" ? next(call) : next;

      let killed = false;
      let killSignal: NodeJS.Signals | null = null;
      let resolveExit!: (code: number) => void;
      const exitedPromise: Promise<number> =
        scripted.exitWhen !== undefined
          ? scripted.exitWhen
          : new Promise<number>((resolve) => {
              resolveExit = resolve;
            });

      if (scripted.exitWhen === undefined) {
        queueMicrotask(() => {
          if (!killed) {
            resolveExit(scripted.exitCode ?? 0);
          }
        });
      }

      const pid =
        scripted.pidOverride !== undefined ? scripted.pidOverride : (scripted.pid ?? pidCounter++);

      const handle: SpawnHandle = {
        pid,
        stdout: streamFromLines(scripted.stdout),
        stderr: streamFromLines(scripted.stderr),
        exited: exitedPromise,
        kill(signal: NodeJS.Signals): void {
          killSignal = signal;
          scripted.onKill?.(signal);
          if (!killed && scripted.exitWhen === undefined) {
            killed = true;
            resolveExit(signal === "SIGTERM" ? 0 : 137);
          }
          void killSignal;
        },
      };
      return handle;
    },
  };
  return spawner;
}
