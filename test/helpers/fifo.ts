import { FFIType, dlopen, ptr } from "bun:ffi";

const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  mkfifo: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
});

export function makeFifo(path: string): void {
  const cpath = new TextEncoder().encode(`${path}\0`);
  if (libc.symbols.mkfifo(ptr(cpath), 0o644) !== 0) {
    throw new Error(`mkfifo failed for ${path}`);
  }
}
