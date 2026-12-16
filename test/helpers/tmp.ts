import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

export function tempDir(label: string, parent: string = tmpdir()): string {
  const dir = mkdtempSync(join(parent, `ob-${label}-`));
  made.push(dir);
  return dir;
}

function unlock(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) unlock(join(dir, entry.name));
    }
  } catch {}
}

export function removeTempDirs(): void {
  for (const dir of made.splice(0).reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      unlock(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

export function lanceScratchSweeper(): () => void {
  const before = new Set(readdirSync(tmpdir()));
  return (): void => {
    for (const entry of readdirSync(tmpdir())) {
      if (before.has(entry) || !entry.startsWith(".tmp")) continue;
      const dir = join(tmpdir(), entry);
      if (entriesOf(dir).some((f) => f.startsWith("shuffle_"))) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}
