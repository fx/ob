import { extractText, getDocumentProxy } from "unpdf";
import { OBError } from "../errors.ts";

export interface PdfExtraction {
  readonly markdown: string;
  readonly pages: number;
  readonly hasTextLayer: boolean;
}

export class PdfExtractionError extends OBError {
  override readonly code = "extraction_failed" as const;
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

function normalizePage(text: string): string {
  return text.trim().replace(/\n{3,}/g, "\n\n");
}

export async function extractPdfMarkdown(bytes: Uint8Array): Promise<PdfExtraction> {
  let pageTexts: string[];
  let pages: number;
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    pdf = await getDocumentProxy(bytes);
    const result = await extractText(pdf, { mergePages: false });
    pages = result.totalPages;
    pageTexts = result.text;
  } catch (e) {
    const wrapped = new PdfExtractionError(`failed to parse PDF: ${String(e)}`);
    wrapped.cause = e;
    throw wrapped;
  } finally {
    try {
      await pdf?.destroy();
    } catch {}
  }
  const normalized = pageTexts.map(normalizePage);
  const hasTextLayer = normalized.some((page) => page.length > 0);
  if (!hasTextLayer) {
    return { markdown: "", pages, hasTextLayer: false };
  }
  const markdown = normalized
    .map((page, i) => ({ page, n: i + 1 }))
    .filter((p) => p.page.length > 0)
    .map((p) => (p.n === 1 ? p.page : `<!-- page ${p.n} -->\n\n${p.page}`))
    .join("\n\n");
  return { markdown, pages, hasTextLayer: true };
}
