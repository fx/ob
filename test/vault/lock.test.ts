import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { nextWaiter, pathLockKey, withPathLock } from "../../src/vault/lock.ts";
import { vaultPath } from "../../src/vault/path.ts";
import { nextMacrotask } from "../helpers/wait.ts";

describe("withPathLock", () => {
  test("nextWaiter resolves when a caller queues behind a held lock, not when one takes it free", async () => {
    const key = "nextWaiter-k";
    let fired = false;
    const waiting = nextWaiter(key).then(() => {
      fired = true;
    });
    let release!: () => void;
    const held = withPathLock(
      key,
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    await Promise.resolve();
    expect(fired).toBe(false);
    let ran = false;
    const queued = withPathLock(key, async () => {
      ran = true;
    });
    await waiting;
    expect({ fired, ran }).toEqual({ fired: true, ran: false });
    release();
    await Promise.all([held, queued]);
    expect(ran).toBe(true);
  });

  test("serialises calls on the same key", async () => {
    const order: number[] = [];
    const tasks = Array.from({ length: 5 }, (_v, i) =>
      withPathLock("k", async () => {
        order.push(i);
        await nextMacrotask();
        order.push(i + 100);
      }),
    );
    await Promise.all(tasks);
    for (let i = 0; i < 5; i++) {
      expect(order[2 * i]).toBe(i);
      expect(order[2 * i + 1]).toBe(i + 100);
    }
  });

  test("calls on different keys run in parallel", async () => {
    const inFlight: Set<string> = new Set();
    let observedConcurrent = false;
    const tasks = ["a", "b", "c"].map((k) =>
      withPathLock(k, async () => {
        inFlight.add(k);
        if (inFlight.size > 1) observedConcurrent = true;
        await nextMacrotask();
        inFlight.delete(k);
      }),
    );
    await Promise.all(tasks);
    expect(observedConcurrent).toBe(true);
  });

  test("two sequential cycles on one key complete", async () => {
    await withPathLock("once", async () => undefined);
    await withPathLock("once", async () => undefined);
    expect(true).toBe(true);
  });

  test("propagates errors from the body", async () => {
    await expect(
      withPathLock("err", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const result = await withPathLock("err", async () => 42);
    expect(result).toBe(42);
  });
});

describe("pathLockKey", () => {
  test("aliases of one vault path share one key; different files do not", () => {
    const key = pathLockKey("/data/vaults/v", vaultPath("notes/x.md"));
    for (const alias of ["notes//x.md", "./notes/x.md", "notes/x.md/", "notes/./x.md"]) {
      expect(pathLockKey("/data/vaults/v", vaultPath(alias))).toBe(key);
    }
    expect(pathLockKey("/data/vaults/v", vaultPath("notes/y.md"))).not.toBe(key);
    expect(pathLockKey("/data/vaults/w", vaultPath("notes/x.md"))).not.toBe(key);
  });

  test("a scope-relative path keys the same as its vault-relative path", () => {
    expect(pathLockKey("/data/vaults/v/agents/a", vaultPath("x.md"))).toBe(
      pathLockKey("/data/vaults/v", vaultPath("agents/a/x.md")),
    );
  });
});

describe("withPathLocks", () => {
  test("acquires every key in one sorted, de-duplicated order", async () => {
    const { withPathLocks } = await import("../../src/vault/lock.ts");
    const order: string[] = [];
    let release!: () => void;
    const holdB = withPathLock(
      "b",
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const bothQueued = nextWaiter("b");
    const both = withPathLocks(["c", "b", "a", "a"], async () => {
      order.push("in");
    });
    const aQueued = nextWaiter("a");
    const onA = withPathLock("a", async () => {
      order.push("a");
    });
    await Promise.all([bothQueued, aQueued]);
    expect(order).toEqual([]);
    release();
    await Promise.all([holdB, both, onA]);
    expect(order).toEqual(["in", "a"]);
  });

  test("opposite-order pairs never deadlock", async () => {
    const { withPathLocks } = await import("../../src/vault/lock.ts");
    const runs = Array.from({ length: 10 }, (_v, i) =>
      withPathLocks(i % 2 === 0 ? ["x", "y"] : ["y", "x"], async () => {
        await nextMacrotask();
        return i;
      }),
    );
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe("withMoveMutex", () => {
  test("serializes per slug, never against path locks or other vaults", async () => {
    const { withMoveMutex } = await import("../../src/vault/lock.ts");
    const order: string[] = [];
    let release!: () => void;
    const first = withMoveMutex(
      "v",
      () =>
        new Promise<void>((r) => {
          order.push("v1");
          release = r;
        }),
    );
    const second = withMoveMutex("v", async () => {
      order.push("v2");
    });
    const other = withMoveMutex("w", async () => {
      order.push("w");
    });
    const path = withPathLock(pathLockKey("/r", vaultPath("v")), async () => {
      order.push("path");
    });
    await Promise.all([other, path]);
    expect(order).toEqual(["v1", "w", "path"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["v1", "w", "path", "v2"]);
  });
});

describe("withPathLock under random schedules", () => {
  type Op = { readonly kind: "arrive" | "release"; readonly key: "a" | "b" };

  function flush(): Promise<void> {
    return new Promise<void>((r) => setImmediate(r));
  }

  let run = 0;

  async function replay(ops: readonly Op[]): Promise<{
    overlapped: boolean;
    arrived: Record<string, number[]>;
    acquired: Record<string, number[]>;
  }> {
    const prefix = `fc-${run++}`;
    const arrived: Record<string, number[]> = { a: [], b: [] };
    const acquired: Record<string, number[]> = { a: [], b: [] };
    const holding = new Map<string, number>();
    const gates = new Map<number, () => void>();
    const holders: Record<string, number[]> = { a: [], b: [] };
    const tasks: Promise<void>[] = [];
    let overlapped = false;
    let next = 0;
    const release = (key: string): void => {
      const id = (holders[key] as number[]).shift();
      if (id === undefined) return;
      gates.get(id)?.();
      gates.delete(id);
    };
    for (const op of ops) {
      if (op.kind === "arrive") {
        const id = next++;
        const key = op.key;
        (arrived[key] as number[]).push(id);
        tasks.push(
          withPathLock(`${prefix}:${key}`, async () => {
            const held = (holding.get(key) ?? 0) + 1;
            holding.set(key, held);
            if (held > 1) overlapped = true;
            (acquired[key] as number[]).push(id);
            (holders[key] as number[]).push(id);
            await new Promise<void>((r) => gates.set(id, r));
            holding.set(key, (holding.get(key) ?? 1) - 1);
          }),
        );
      } else {
        release(op.key);
      }
      await flush();
    }
    let settled = false;
    void Promise.all(tasks).then(() => {
      settled = true;
    });
    while (!settled) {
      release("a");
      release("b");
      await flush();
    }
    return { overlapped, arrived, acquired };
  }

  test("one holder per key at a time, in arrival order, for any interleaving", async () => {
    const op = fc.record({
      kind: fc.constantFrom<"arrive" | "release">("arrive", "release"),
      key: fc.constantFrom<"a" | "b">("a", "b"),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 24 }), async (ops) => {
        const out = await replay(ops);
        expect(out.overlapped).toBe(false);
        expect(out.acquired).toEqual(out.arrived);
      }),
      { numRuns: 500 },
    );
  });

  test("a third waiter that arrives after the first released still waits for the second", async () => {
    const out = await replay([
      { kind: "arrive", key: "a" },
      { kind: "arrive", key: "a" },
      { kind: "release", key: "a" },
      { kind: "arrive", key: "a" },
    ]);
    expect(out.overlapped).toBe(false);
    expect(out.acquired.a).toEqual([0, 1, 2]);
  });
});
