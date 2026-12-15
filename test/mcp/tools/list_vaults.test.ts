import { afterEach, expect, test } from "bun:test";
import { makeMcpFixture } from "../helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const f = cleanup.pop();
    if (f !== undefined) await f();
  }
});

test("list_vaults returns the configured vault summaries (bare array)", async () => {
  const fx = await makeMcpFixture({ label: "tool-list-vaults" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("list_vaults", {});
  expect(r.isError).toBeUndefined();
  const parsed = r.parsed as { slug: string; name: string }[];
  expect(Array.isArray(parsed)).toBe(true);
  expect(parsed).toHaveLength(1);
  expect(parsed[0]?.slug).toBe("v");
  expect(parsed[0]?.name).toBe("v");
});

test("list_vaults rejects extra args", async () => {
  const fx = await makeMcpFixture({ label: "tool-list-vaults-bad" });
  cleanup.push(fx.stop);
  const r = await fx.callTool("list_vaults", { extra: 1 });
  expect(r.isError).toBe(true);
  expect((r.parsed as { code: string }).code).toBe("invalid_input");
});
