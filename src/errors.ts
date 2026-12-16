import type { Logger } from "./log.ts";

export type ErrorCode =
  | "vault_not_found"
  | "not_found"
  | "invalid_input"
  | "invalid_path"
  | "invalid_body"
  | "invalid_query"
  | "unsupported_media_type"
  | "patch_no_match"
  | "patch_ambiguous"
  | "folder_not_empty"
  | "already_exists"
  | "payload_too_large"
  | "embedder_failed"
  | "extraction_failed"
  | "internal";

export const ERROR_CODES: readonly ErrorCode[] = Object.freeze([
  "vault_not_found",
  "not_found",
  "invalid_input",
  "invalid_path",
  "invalid_body",
  "invalid_query",
  "unsupported_media_type",
  "patch_no_match",
  "patch_ambiguous",
  "folder_not_empty",
  "already_exists",
  "payload_too_large",
  "embedder_failed",
  "extraction_failed",
  "internal",
] as const);

export class OBError extends Error {
  readonly code: ErrorCode = "internal";
  readonly details?: Record<string, unknown>;
  constructor(message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    if (details !== undefined) this.details = details;
  }
}

export class InvalidPathError extends OBError {
  override readonly code = "invalid_path" as const;
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(`invalid path "${path}": ${reason}`, { path, reason });
    this.path = path;
    this.reason = reason;
  }
}

export class VaultNotFoundError extends OBError {
  override readonly code = "vault_not_found" as const;
  readonly slug: string;
  constructor(slug: string) {
    super(`vault "${slug}" not found`, { slug });
    this.slug = slug;
  }
}

export class DocNotFoundError extends OBError {
  override readonly code = "not_found" as const;
  readonly path: string;
  constructor(path: string) {
    super(`file "${path}" not found`, { path });
    this.path = path;
  }
}

export class InvalidInputError extends OBError {
  override readonly code = "invalid_input" as const;
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class InvalidBodyError extends OBError {
  override readonly code = "invalid_body" as const;
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class InvalidQueryError extends OBError {
  override readonly code = "invalid_query" as const;
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class UnsupportedMediaTypeError extends OBError {
  override readonly code = "unsupported_media_type" as const;
  readonly path: string | undefined;
  constructor(message: string, path?: string) {
    super(message, path !== undefined ? { path } : undefined);
    this.path = path;
  }
}

export class PatchNoMatchError extends OBError {
  override readonly code = "patch_no_match" as const;
  readonly editIndex: number;
  constructor(editIndex: number) {
    super(`patch edit ${editIndex} found no occurrences of "old"`, { editIndex });
    this.editIndex = editIndex;
  }
}

export class PatchAmbiguousError extends OBError {
  override readonly code = "patch_ambiguous" as const;
  readonly editIndex: number;
  readonly occurrences: number;
  constructor(editIndex: number, occurrences: number) {
    super(`patch edit ${editIndex} matched ${occurrences} occurrences (need exactly 1)`, {
      editIndex,
      occurrences,
    });
    this.editIndex = editIndex;
    this.occurrences = occurrences;
  }
}

export class FolderNotEmptyError extends OBError {
  override readonly code = "folder_not_empty" as const;
  readonly path: string;
  constructor(path: string) {
    super(`folder "${path}" is not empty; pass recursive to delete its contents`, { path });
    this.path = path;
  }
}

export class AlreadyExistsError extends OBError {
  override readonly code = "already_exists" as const;
  readonly path: string;
  constructor(path: string, reason = "destination already exists") {
    super(`"${path}": ${reason}`, { path });
    this.path = path;
  }
}

export class PayloadTooLargeError extends OBError {
  override readonly code = "payload_too_large" as const;
  readonly limit: number;
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`, { limit });
    this.limit = limit;
  }
}

export class PdfExtractionError extends OBError {
  override readonly code = "extraction_failed" as const;
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class EmbedderError extends OBError {
  override readonly code = "embedder_failed" as const;
  constructor(message: string) {
    super(message);
  }
}

export type FailureCode = "internal" | "embedder_failed";

export const FAILURE_MESSAGES: Readonly<Record<FailureCode, string>> = Object.freeze({
  internal: "internal server error",
  embedder_failed: "the embedding provider failed",
});

export const FAILURE_LOG_MESSAGE = "request failed";

export interface Failure {
  readonly code: FailureCode;
  readonly message: string;
}

export type ClientError = OBError & { readonly code: Exclude<ErrorCode, FailureCode> };

export function isClientError(error: unknown): error is ClientError {
  return error instanceof OBError && !(error.code in FAILURE_MESSAGES);
}

export function reportFailure(
  error: unknown,
  logger: Pick<Logger, "error"> | undefined,
  fields: Record<string, unknown> = {},
): Failure {
  const code: FailureCode =
    error instanceof OBError && error.code === "embedder_failed" ? "embedder_failed" : "internal";
  logger?.error(FAILURE_LOG_MESSAGE, {
    ...fields,
    code,
    error: error instanceof Error ? error.message : String(error),
  });
  return { code, message: FAILURE_MESSAGES[code] };
}

export const MAX_PATH_BYTES = 1024;

export const MAX_SEGMENT_BYTES = 255;

export function assertSafeRelativePath(path: string): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new InvalidPathError(String(path), "must be a non-empty string");
  }
  const byteLen = path.length > MAX_PATH_BYTES ? path.length : Buffer.byteLength(path, "utf8");
  if (byteLen > MAX_PATH_BYTES) {
    throw new InvalidPathError(path, `exceeds ${MAX_PATH_BYTES} bytes`);
  }
  if (path.includes("\0")) {
    throw new InvalidPathError(path, "contains NUL byte");
  }
  if (path.startsWith("/") || path.startsWith("\\")) {
    throw new InvalidPathError(path, "must not start with a path separator");
  }
  if (/^[A-Za-z]:[\\/]/.test(path)) {
    throw new InvalidPathError(path, "must not contain a drive prefix");
  }
  const segments = path.split(/[/\\]/);
  for (const seg of segments) {
    if (seg === "..") {
      throw new InvalidPathError(path, "contains parent-directory segment");
    }
    if (seg.startsWith(".") && seg !== ".") {
      throw new InvalidPathError(path, `hidden segment "${seg}" not allowed`);
    }
  }
  for (const name of path.split("/")) {
    if (Buffer.byteLength(name, "utf8") > MAX_SEGMENT_BYTES) {
      throw new InvalidPathError(path, `a segment exceeds ${MAX_SEGMENT_BYTES} bytes`);
    }
  }
  return path;
}
