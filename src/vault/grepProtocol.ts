import type { GuardContext } from "./hooks.ts";

export type ScanReason = "limit" | "bytes" | null;

export interface ScanParams {
  readonly boundary: GuardContext;
  readonly prefix: string;
  readonly source: string;
  readonly flags: string;
  readonly limit: number;
  readonly context: number;
  readonly byteBudget: number;
  readonly maxFileBytes: number;
}

export interface GrepMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
  readonly textStart: number;
  readonly before?: string[];
  readonly after?: string[];
}

export interface Checkpoint {
  readonly type: "checkpoint";
  readonly matches: GrepMatch[];
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly unreadable?: string[];
  readonly done?: { readonly reason: ScanReason };
}

export interface ScanFailure {
  readonly type: "error";
  readonly message: string;
}

export type WorkerMessage = Checkpoint | ScanFailure;

export interface GrepWorkerHandle {
  start(params: ScanParams): void;
  onMessage(cb: (message: WorkerMessage) => void): void;
  onError(cb: (error: Error) => void): void;
  terminate(): void;
  readonly exited: Promise<void>;
}
