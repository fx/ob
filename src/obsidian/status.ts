import type { Spawner } from "./spawn.ts";

export type SetupStatus = "configured" | "not-configured";

export interface CheckStatusInput {
  readonly path: string;
  readonly obBin?: string;
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function checkSetupStatus(
  spawner: Spawner,
  input: CheckStatusInput,
): Promise<SetupStatus> {
  const obBin = input.obBin ?? "ob";
  const handle = spawner.run(obBin, ["sync-status", "--path", input.path]);
  const [, , code] = await Promise.all([drain(handle.stdout), drain(handle.stderr), handle.exited]);
  return code === 0 ? "configured" : "not-configured";
}
