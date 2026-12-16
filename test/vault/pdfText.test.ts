import { describe, expect, test } from "bun:test";
import { PdfExtractionError } from "../../src/errors.ts";
import { extractPdfMarkdown } from "../../src/vault/pdfText.ts";
import { loadPdfFixture } from "../helpers/loadPdfFixture.ts";

describe("extractPdfMarkdown", () => {
  test("extracts a two-page text layer with a page marker between pages", async () => {
    const out = await extractPdfMarkdown(loadPdfFixture("text.pdf"));
    expect(out.pages).toBe(2);
    expect(out.hasTextLayer).toBe(true);
    expect(out.markdown).toBe("alpha\n\n<!-- page 2 -->\n\nbeta");
  });

  test("drops an image-only page between two text pages, keeping physical page numbers", async () => {
    const out = await extractPdfMarkdown(loadPdfFixture("mixed.pdf"));
    expect(out.pages).toBe(3);
    expect(out.hasTextLayer).toBe(true);
    expect(out.markdown).toBe("alpha\n\n<!-- page 3 -->\n\ngamma");
  });

  test("a leading image-only page still emits its follower's marker without a blank prefix", async () => {
    const out = await extractPdfMarkdown(loadPdfFixture("mixed-leading.pdf"));
    expect(out.pages).toBe(2);
    expect(out.hasTextLayer).toBe(true);
    expect(out.markdown).toBe("<!-- page 2 -->\n\nbeta");
  });

  test("scanned PDF with no text objects succeeds with hasTextLayer false", async () => {
    const out = await extractPdfMarkdown(loadPdfFixture("scanned.pdf"));
    expect(out.hasTextLayer).toBe(false);
    expect(out.markdown).toBe("");
    expect(out.pages).toBeGreaterThanOrEqual(1);
  });

  test("corrupt PDF throws a typed PdfExtractionError with the shared code", async () => {
    const promise = extractPdfMarkdown(loadPdfFixture("broken.pdf"));
    await expect(promise).rejects.toBeInstanceOf(PdfExtractionError);
    await expect(promise).rejects.toMatchObject({
      code: "extraction_failed",
      message: expect.stringContaining("failed to parse PDF"),
    });
  });
});
