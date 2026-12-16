import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type NativeVerdict, main, nativeVerdict, scanNatives } from "./check-natives.ts";

interface ElfOptions {
  readonly machine?: number;
  readonly elfClass?: number;
  readonly osAbi?: number;
  readonly needed?: readonly string[];
  readonly interp?: string;
  readonly dynamic?: boolean;
  readonly strtab?: boolean;
  readonly strtabOutsideLoad?: boolean;
}

function bytesOf(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function elf(opts: ElfOptions = {}): Uint8Array {
  const needed = opts.needed ?? ["libc.so.6"];
  const withDynamic = opts.dynamic ?? true;
  const withStrtab = opts.strtab ?? true;
  const phnum = 1 + (withDynamic ? 1 : 0) + (opts.interp === undefined ? 0 : 1);
  const phoff = 64;
  const strtabOff = phoff + phnum * 56;
  const strings = bytesOf(`\0${needed.map((n) => `${n}\0`).join("")}`);
  const interpOff = strtabOff + strings.length;
  const interp = bytesOf(opts.interp === undefined ? "" : `${opts.interp}\0`);
  const dynOff = interpOff + interp.length + ((8 - ((interpOff + interp.length) % 8)) % 8);
  const dynCount = needed.length + (withStrtab ? 1 : 0) + 1;
  const total = dynOff + dynCount * 16;
  const bytes = new Uint8Array(total);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0x7f454c46);
  dv.setUint8(4, opts.elfClass ?? 2);
  dv.setUint8(5, 1);
  dv.setUint8(6, 1);
  dv.setUint8(7, opts.osAbi ?? 0);
  dv.setUint16(16, 3, true);
  dv.setUint16(18, opts.machine ?? 62, true);
  dv.setUint32(20, 1, true);
  dv.setBigUint64(32, BigInt(phoff), true);
  dv.setUint16(52, 64, true);
  dv.setUint16(54, 56, true);
  dv.setUint16(56, phnum, true);
  const segment = (index: number, type: number, offset: number, size: number): void => {
    const at = phoff + index * 56;
    dv.setUint32(at, type, true);
    dv.setBigUint64(at + 8, BigInt(offset), true);
    dv.setBigUint64(at + 16, BigInt(offset), true);
    dv.setBigUint64(at + 32, BigInt(size), true);
  };
  segment(0, 1, 0, total);
  let next = 1;
  if (withDynamic) segment(next++, 2, dynOff, dynCount * 16);
  if (opts.interp !== undefined) segment(next, 3, interpOff, interp.length);
  bytes.set(strings, strtabOff);
  bytes.set(interp, interpOff);
  let at = dynOff;
  let nameOffset = 1;
  for (const name of needed) {
    dv.setBigInt64(at, 1n, true);
    dv.setBigUint64(at + 8, BigInt(nameOffset), true);
    nameOffset += name.length + 1;
    at += 16;
  }
  if (withStrtab) {
    dv.setBigInt64(at, 5n, true);
    dv.setBigUint64(at + 8, BigInt(opts.strtabOutsideLoad ? total + 4096 : strtabOff), true);
  }
  return bytes;
}

function header(magic: number, second = 0): Uint8Array {
  const bytes = new Uint8Array(64);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, magic);
  dv.setUint32(4, second);
  return bytes;
}

function machO(magic = 0xcffaedfe): Uint8Array {
  return header(magic);
}

function fat(count: number): Uint8Array {
  return header(0xcafebabe, count);
}

function pe(signature = "PE\0\0"): Uint8Array {
  const bytes = new Uint8Array(256);
  bytes.set(bytesOf("MZ"), 0);
  new DataView(bytes.buffer).setUint32(0x3c, 128, true);
  bytes.set(bytesOf(signature), 128);
  return bytes;
}

let root: string;

async function runCli(
  args: readonly string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "check-natives.ts"), ...args],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "check-natives-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function plant(rel: string, bytes: Uint8Array | string): Promise<string> {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return path;
}

async function verdictOf(bytes: Uint8Array | string): Promise<NativeVerdict> {
  return nativeVerdict(await plant("probe.bin", bytes));
}

describe("check-natives", () => {
  it("fails a tree with a planted macOS library", async () => {
    await plant("pkg-linux/lib/libok.so", elf());
    const dylib = await plant("pkg/bin/darwin/arm64/libplanted.dylib", machO());
    const scan = await scanNatives(root);
    expect(scan.natives).toBe(2);
    expect(scan.foreign).toEqual([{ path: dylib, reason: "macOS Mach-O binary" }]);
    expect(await main([root])).toBe(1);
  });

  it("fails a tree with a planted musl library", async () => {
    await plant("pkg-linux/lib/libok.so", elf());
    const musl = await plant(
      "pkg-musl/lib/libplanted.so",
      elf({ needed: ["libstdc++.so.6", "libc.musl-x86_64.so.1"] }),
    );
    const scan = await scanNatives(root);
    expect(scan.foreign).toEqual([
      { path: musl, reason: "ELF linked against musl (libc.musl-x86_64.so.1)" },
    ]);
    expect(await main([root])).toBe(1);
  });

  it("passes a tree of linux x86-64 glibc natives and ignores everything else", async () => {
    await plant("a/lib/liba.so.1", elf({ needed: ["libm.so.6", "libc.so.6"] }));
    await plant("b/b.node", elf({ interp: "/lib64/ld-linux-x86-64.so.2" }));
    await plant("c/index.js", "module.exports = 1;\n".repeat(8));
    await plant("c/tiny", "MZ");
    await plant(
      "c/dist/ort.wasm",
      Uint8Array.from([0, 0x61, 0x73, 0x6d, ...new Array<number>(64).fill(0)]),
    );
    const scan = await scanNatives(root);
    expect(scan).toEqual({ natives: 2, foreign: [] });
    expect(await main([root])).toBe(0);
  });

  it("does not follow symlinks", async () => {
    const outside = await mkdtemp(join(tmpdir(), "check-natives-outside-"));
    try {
      await writeFile(join(outside, "lib.dylib"), machO());
      await plant("pkg/lib.so", elf());
      await symlink(outside, join(root, "pkg", "linked-dir"));
      await symlink(join(outside, "lib.dylib"), join(root, "pkg", "linked.dylib"));
      expect(await scanNatives(root)).toEqual({ natives: 1, foreign: [] });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("fails a tree with no native file at all", async () => {
    await plant("pkg/index.js", "export {};\n");
    expect(await main([root])).toBe(1);
  });

  it("reads node_modules in the working directory when no root is given", async () => {
    await plant("node_modules/pkg/lib.so", elf());
    const result = await runCli([], root);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 native files under");
  });

  it.each([
    ["musl libc.so", elf({ needed: ["libc.so"] }), "ELF linked against musl (libc.so)"],
    [
      "musl interpreter",
      elf({ needed: [], interp: "/lib/ld-musl-x86_64.so.1" }),
      "ELF linked against musl (/lib/ld-musl-x86_64.so.1)",
    ],
    ["aarch64", elf({ machine: 183 }), "ELF for machine 183, not x86-64"],
    ["32-bit", elf({ elfClass: 1 }), "ELF that is not 64-bit little-endian"],
    ["FreeBSD", elf({ osAbi: 9 }), "ELF for OS ABI 9, not Linux"],
    ["Windows", pe(), "Windows PE binary"],
    ["big-endian Mach-O", machO(0xfeedfacf), "macOS Mach-O binary"],
    ["universal Mach-O", fat(2), "macOS universal Mach-O binary"],
  ])("rejects a %s binary", async (_name, bytes, reason) => {
    expect(await verdictOf(bytes)).toEqual({ native: true, reason });
  });

  it.each([
    ["GNU OS ABI", elf({ osAbi: 3 })],
    ["static", elf({ dynamic: false })],
    ["dynamic without a string table", elf({ strtab: false })],
    ["string table outside every load segment", elf({ strtabOutsideLoad: true })],
  ])("accepts a %s linux x86-64 ELF", async (_name, bytes) => {
    expect(await verdictOf(bytes)).toEqual({ native: true, reason: null });
  });

  it.each([
    ["Java class", fat(52)],
    ["MZ text without a PE header", pe("NOPE")],
    ["short file", "\x7fELF"],
  ])("does not count a %s as native", async (_name, bytes) => {
    expect(await verdictOf(bytes)).toEqual({ native: false, reason: null });
  });

  it("exits non-zero from the command line and names the foreign file", async () => {
    const dylib = await plant("pkg/libplanted.dylib", machO());
    const result = await runCli([root], root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${dylib}: macOS Mach-O binary`);
  });
});
