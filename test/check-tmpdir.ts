import { readdirSync } from "node:fs";
import { resolve } from "node:path";

const dir = process.argv[2];
if (dir === undefined) {
  console.error("[check-tmpdir] usage: bun --no-env-file test/check-tmpdir.ts <dir>");
  process.exit(1);
}

const left = readdirSync(resolve(dir)).sort();
if (left.length > 0) {
  for (const entry of left) console.error(`[check-tmpdir] left behind: ${entry}`);
  process.exit(1);
}

console.log("[check-tmpdir] the run left its temporary directory empty");
