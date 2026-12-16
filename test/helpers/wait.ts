const POLL_MS = 5;

function elapse(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  pollMs = POLL_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await elapse(pollMs);
  }
}

export function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export function simulatedLatency(ms: number): Promise<void> {
  return elapse(ms);
}

export function quietPeriod(ms: number): Promise<void> {
  return elapse(ms);
}

export interface Heartbeat {
  readonly beats: () => number;
  stop(): void;
}

export function heartbeat(ms: number): Heartbeat {
  let beats = 0;
  const timer = setInterval(() => {
    beats++;
  }, ms);
  return {
    beats: () => beats,
    stop: () => clearInterval(timer),
  };
}

export async function withImmediateTimers<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  Object.assign(globalThis, {
    setTimeout: (cb: () => void): unknown => real(cb, 0),
  });
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = real;
  }
}
