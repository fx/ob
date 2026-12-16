import { CString, FFIType, dlopen, ptr } from "bun:ffi";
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

export function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function removeTempDirs(): void {
  for (const dir of made.splice(0).reverse()) removeTempDir(dir);
}

const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  setenv: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  getenv: { args: [FFIType.ptr], returns: FFIType.ptr },
});

function cstring(value: string): Uint8Array {
  return new TextEncoder().encode(`${value}\0`);
}

function setTmpdir(dir: string): void {
  if (libc.symbols.setenv(ptr(cstring("TMPDIR")), ptr(cstring(dir)), 1) !== 0) {
    throw new Error(`setenv TMPDIR=${dir} failed`);
  }
  process.env.TMPDIR = dir;
}

export function nativeTmpdir(): string | null {
  const value = libc.symbols.getenv(ptr(cstring("TMPDIR")));
  return value === null ? null : new CString(value).toString();
}

export interface IsolatedTmpdir {
  readonly dir: string;
  readonly parent: string;
  release(): void;
}

export function isolateTmpdir(): IsolatedTmpdir {
  const parent = tmpdir();
  const dir = mkdtempSync(join(parent, "ob-test-"));
  setTmpdir(dir);
  return {
    dir,
    parent,
    release(): void {
      setTmpdir(parent);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
