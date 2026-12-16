import { PdfExtractionError } from "../../errors.ts";
import { parseNote } from "../../frontmatter.ts";
import { ReadFileInput } from "../../schemas/index.ts";
import {
  detectContentType,
  isMarkdownPath,
  isPdfPath,
  isTextMimeType,
} from "../../vault/contentType.ts";
import { readFile } from "../../vault/files.ts";
import { extractPdfMarkdown } from "../../vault/pdfText.ts";
import type { VaultServiceDeps } from "../../vault/service.ts";
import { type ToolDefinition, tool } from "../tool.ts";

export function readFileTool(deps: VaultServiceDeps): ToolDefinition {
  return tool(
    "read_file",
    "Read any file from a vault. Returns `{ encoding: 'utf-8' | 'base64', content, contentType, mtimeMs, size, sha256 }`; Markdown additionally returns the parsed `frontmatter` object. PDFs return extracted text by default (`encoding: 'utf-8'`, plus a `pdf: { pages, hasTextLayer }` object); pass `format: 'binary'` for the verbatim base64 bytes of any file. Mirrors REST GET /v1/vaults/:slug/files/*path.",
    ReadFileInput,
    async (args) => {
      const result = await readFile(deps, args.vault, args.path);
      const contentType = detectContentType(args.path);
      const wantsText = args.format === "text";
      if (wantsText && isPdfPath(args.path)) {
        try {
          const extraction = await extractPdfMarkdown(result.bytes);
          return {
            path: result.path,
            contentType,
            encoding: "utf-8" as const,
            content: extraction.markdown,
            pdf: { pages: extraction.pages, hasTextLayer: extraction.hasTextLayer },
            mtimeMs: result.mtimeMs,
            size: result.size,
            sha256: result.sha256,
          };
        } catch (err) {
          if (!(err instanceof PdfExtractionError)) throw err;
          const remapped = new PdfExtractionError(
            `${err.message}; retry with format:"binary" to fetch the raw bytes`,
          );
          remapped.cause = err;
          throw remapped;
        }
      }
      if (wantsText && isTextMimeType(contentType)) {
        const text = new TextDecoder().decode(result.bytes);
        if (isMarkdownPath(args.path)) {
          const parsed = parseNote(text);
          return {
            path: result.path,
            contentType,
            encoding: "utf-8" as const,
            content: parsed.content,
            frontmatter: parsed.frontmatter,
            mtimeMs: result.mtimeMs,
            size: result.size,
            sha256: result.sha256,
          };
        }
        return {
          path: result.path,
          contentType,
          encoding: "utf-8" as const,
          content: text,
          mtimeMs: result.mtimeMs,
          size: result.size,
          sha256: result.sha256,
        };
      }
      return {
        path: result.path,
        contentType,
        encoding: "base64" as const,
        content: Buffer.from(result.bytes).toString("base64"),
        mtimeMs: result.mtimeMs,
        size: result.size,
        sha256: result.sha256,
      };
    },
    { readOnlyHint: true },
  );
}
