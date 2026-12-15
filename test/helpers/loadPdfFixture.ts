import { readFileSync } from "node:fs";
import { join } from "node:path";

const PDF_FIXTURES = join(import.meta.dir, "../fixtures/pdf");

export function loadPdfFixture(name: string): Uint8Array {
  const buf = readFileSync(join(PDF_FIXTURES, name));
  const view = new Uint8Array(buf.byteLength);
  view.set(buf);
  return view;
}
