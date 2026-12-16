import { type OneShotDeps, runOneShot } from "./oneshot.ts";

export type SetupStatus = "configured" | "not-configured";

export interface CheckStatusInput {
  readonly vault: string;
  readonly path: string;
}

export async function checkSetupStatus(
  input: CheckStatusInput,
  deps: OneShotDeps,
): Promise<SetupStatus> {
  const code = await runOneShot(
    { vault: input.vault, args: ["sync-status", "--path", input.path] },
    deps,
  );
  return code === 0 ? "configured" : "not-configured";
}
