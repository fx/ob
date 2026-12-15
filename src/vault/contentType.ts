const EXT_TO_MIME: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  csv: "text/csv; charset=utf-8",
  toml: "application/toml",
  html: "text/html; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  geojson: "application/geo+json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
};

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown"]);

function extOf(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return "";
  const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (dot < sep) return "";
  return path.slice(dot + 1).toLowerCase();
}

export function detectContentType(path: string): string {
  const ext = extOf(path);
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

export function isTextMimeType(mime: string): boolean {
  const base = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (base.startsWith("text/")) return true;
  if (base === "application/json") return true;
  if (base === "application/yaml") return true;
  if (base === "application/toml") return true;
  if (base === "application/xml") return true;
  const plus = base.lastIndexOf("+");
  if (plus < 0) return false;
  const suffix = base.slice(plus + 1);
  return suffix === "json" || suffix === "xml";
}

export function isTextPath(path: string): boolean {
  return isTextMimeType(detectContentType(path));
}

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extOf(path));
}

export function isPdfPath(path: string): boolean {
  return extOf(path) === "pdf";
}
