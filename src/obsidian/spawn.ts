export interface SpawnOpts {
  readonly env?: Record<string, string | undefined>;
}

export interface SpawnHandle {
  readonly pid: number | null;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(signal: NodeJS.Signals): void;
}

export interface Spawner {
  run(cmd: string, args: readonly string[], opts?: SpawnOpts): SpawnHandle;
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.close();
    },
  });
}

export function spawnFailedHandle(message: string): SpawnHandle {
  return {
    pid: null,
    stdout: emptyStream(),
    stderr: new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode(`spawn error: ${message}\n`));
        controller.close();
      },
    }),
    exited: Promise.resolve(127),
    kill(): void {},
  };
}

export type BunSpawnFn = (
  args: string[],
  opts: Parameters<typeof Bun.spawn>[1],
) => import("bun").Subprocess<"ignore", "pipe", "pipe">;

export interface RealSpawnerOptions {
  readonly spawn?: BunSpawnFn;
}

export const WITHHELD_FROM_CHILDREN: readonly string[] = ["VAULTS_JSON", "OPENAI_API_KEY"];

export function buildRealSpawner(opts: RealSpawnerOptions = {}): Spawner {
  const spawnImpl: BunSpawnFn = opts.spawn ?? (Bun.spawn as unknown as BunSpawnFn);
  return {
    run(cmd, args, runOpts) {
      const merged: Record<string, string | undefined> = {
        ...(process.env as Record<string, string | undefined>),
        ...(runOpts?.env ?? {}),
      };
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined && !WITHHELD_FROM_CHILDREN.includes(k)) env[k] = v;
      }
      let proc: import("bun").Subprocess<"ignore", "pipe", "pipe">;
      try {
        proc = spawnImpl([cmd, ...args], {
          env,
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return spawnFailedHandle(msg);
      }
      return {
        pid: proc.pid,
        stdout: proc.stdout as ReadableStream<Uint8Array>,
        stderr: proc.stderr as ReadableStream<Uint8Array>,
        exited: proc.exited,
        kill(signal: NodeJS.Signals): void {
          try {
            proc.kill(signal);
          } catch {}
        },
      };
    },
  };
}

export const realSpawner: Spawner = buildRealSpawner();
