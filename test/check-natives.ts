import { open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface ForeignNative {
  readonly path: string;
  readonly reason: string;
}

export interface NativeScan {
  readonly natives: number;
  readonly foreign: readonly ForeignNative[];
}

export interface NativeVerdict {
  readonly native: boolean;
  readonly reason: string | null;
}

const EM_X86_64 = 62;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const DT_NULL = 0n;
const DT_NEEDED = 1n;
const DT_STRTAB = 5n;
const ELF_MAGIC = 0x7f454c46;
const LINUX_OS_ABIS = new Set([0, 3]);
const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const FAT_MACHO_MAGICS = new Set([0xcafebabe, 0xcafebabf]);
const JAVA_CLASS_MIN_VERSION = 45;
const MUSL_MARKERS = ["ld-musl-", "libc.musl-"];
const MUSL_LIBC = "libc.so";
const LATIN1 = new TextDecoder("latin1");

interface Segment {
  readonly type: number;
  readonly offset: number;
  readonly vaddr: number;
  readonly filesz: number;
}

type Reader = (offset: number, length: number) => Promise<Uint8Array>;

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return LATIN1.decode(bytes.subarray(0, end === -1 ? bytes.length : end));
}

function isMusl(name: string): boolean {
  return name === MUSL_LIBC || MUSL_MARKERS.some((m) => name.includes(m));
}

async function elfSegments(read: Reader, header: DataView): Promise<Segment[]> {
  const phoff = Number(header.getBigUint64(32, true));
  const phentsize = header.getUint16(54, true);
  const phnum = header.getUint16(56, true);
  const table = view(await read(phoff, phentsize * phnum));
  const segments: Segment[] = [];
  for (let i = 0; i < phnum && (i + 1) * phentsize <= table.byteLength; i++) {
    const at = i * phentsize;
    segments.push({
      type: table.getUint32(at, true),
      offset: Number(table.getBigUint64(at + 8, true)),
      vaddr: Number(table.getBigUint64(at + 16, true)),
      filesz: Number(table.getBigUint64(at + 32, true)),
    });
  }
  return segments;
}

function fileOffset(segments: readonly Segment[], vaddr: number): number | null {
  const load = segments.find(
    (s) => s.type === PT_LOAD && vaddr >= s.vaddr && vaddr < s.vaddr + s.filesz,
  );
  return load === undefined ? null : vaddr - load.vaddr + load.offset;
}

async function elfLinkNames(read: Reader, header: DataView): Promise<string[]> {
  const segments = await elfSegments(read, header);
  const names: string[] = [];
  for (const s of segments.filter((x) => x.type === PT_INTERP)) {
    names.push(cString(await read(s.offset, s.filesz)));
  }
  const dynamic = segments.find((s) => s.type === PT_DYNAMIC);
  if (dynamic === undefined) return names;
  const table = view(await read(dynamic.offset, dynamic.filesz));
  const needed: number[] = [];
  let strtab: number | null = null;
  for (let at = 0; at + 16 <= table.byteLength; at += 16) {
    const tag = table.getBigInt64(at, true);
    if (tag === DT_NULL) break;
    const value = Number(table.getBigUint64(at + 8, true));
    if (tag === DT_NEEDED) needed.push(value);
    if (tag === DT_STRTAB) strtab = fileOffset(segments, value);
  }
  if (strtab === null) return names;
  for (const offset of needed) {
    names.push(cString(await read(strtab + offset, 256)));
  }
  return names;
}

async function elfReason(read: Reader, header: DataView): Promise<string | null> {
  if (header.getUint8(4) !== 2 || header.getUint8(5) !== 1) {
    return "ELF that is not 64-bit little-endian";
  }
  const osAbi = header.getUint8(7);
  if (!LINUX_OS_ABIS.has(osAbi)) return `ELF for OS ABI ${osAbi}, not Linux`;
  const machine = header.getUint16(18, true);
  if (machine !== EM_X86_64) return `ELF for machine ${machine}, not x86-64`;
  const musl = (await elfLinkNames(read, header)).find(isMusl);
  return musl === undefined ? null : `ELF linked against musl (${musl})`;
}

async function isPortableExecutable(read: Reader, header: DataView): Promise<boolean> {
  const signature = await read(header.getUint32(0x3c, true), 4);
  return LATIN1.decode(signature) === "PE\0\0";
}

export async function nativeVerdict(path: string): Promise<NativeVerdict> {
  const handle = await open(path, "r");
  try {
    const read: Reader = async (offset, length) => {
      const bytes = new Uint8Array(length);
      const { bytesRead } = await handle.read(bytes, 0, length, offset);
      return bytes.subarray(0, bytesRead);
    };
    const first = await read(0, 64);
    if (first.length < 64) return { native: false, reason: null };
    const header = view(first);
    const magic = header.getUint32(0);
    if (magic === ELF_MAGIC) return { native: true, reason: await elfReason(read, header) };
    if (MACHO_MAGICS.has(magic)) return { native: true, reason: "macOS Mach-O binary" };
    if (FAT_MACHO_MAGICS.has(magic) && header.getUint32(4) < JAVA_CLASS_MIN_VERSION) {
      return { native: true, reason: "macOS universal Mach-O binary" };
    }
    if (
      LATIN1.decode(first.subarray(0, 2)) === "MZ" &&
      (await isPortableExecutable(read, header))
    ) {
      return { native: true, reason: "Windows PE binary" };
    }
    return { native: false, reason: null };
  } finally {
    await handle.close();
  }
}

async function* regularFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* regularFiles(path);
    else if (entry.isFile()) yield path;
  }
}

export async function scanNatives(root: string): Promise<NativeScan> {
  let natives = 0;
  const foreign: ForeignNative[] = [];
  for await (const path of regularFiles(root)) {
    const verdict = await nativeVerdict(path);
    if (!verdict.native) continue;
    natives++;
    if (verdict.reason !== null) foreign.push({ path, reason: verdict.reason });
  }
  return { natives, foreign };
}

export async function main(argv: readonly string[]): Promise<number> {
  const root = resolve(argv[0] ?? "node_modules");
  const scan = await scanNatives(root);
  if (scan.natives === 0) {
    console.error(`[check-natives] no native files under ${root}`);
    return 1;
  }
  for (const f of scan.foreign) console.error(`[check-natives] ${f.path}: ${f.reason}`);
  if (scan.foreign.length > 0) return 1;
  console.log(`[check-natives] ${scan.natives} native files under ${root}, all linux x86-64 glibc`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
