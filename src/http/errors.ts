import { EmbedderError } from "../embeddings/index.ts";
import {
  AlreadyExistsError,
  DocNotFoundError,
  type ErrorCode,
  FolderNotEmptyError,
  InvalidBodyError,
  InvalidInputError,
  InvalidPathError,
  InvalidQueryError,
  type OBError,
  PatchAmbiguousError,
  PatchNoMatchError,
  UnsupportedMediaTypeError,
  VaultNotFoundError,
} from "../errors.ts";
import { PdfExtractionError } from "../vault/pdfText.ts";

export interface HttpErrorEnvelope {
  readonly status: number;
  readonly body: {
    readonly error: {
      readonly code: ErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };
  };
}

export function mapErrorToHttp(error: unknown, requestId?: string): HttpErrorEnvelope {
  if (error instanceof VaultNotFoundError) return envelope(404, error);
  if (error instanceof DocNotFoundError) return envelope(404, error);
  if (error instanceof InvalidPathError) return envelope(400, error);
  if (error instanceof InvalidInputError) return envelope(400, error);
  if (error instanceof InvalidBodyError) return envelope(400, error);
  if (error instanceof InvalidQueryError) return envelope(400, error);
  if (error instanceof UnsupportedMediaTypeError) return envelope(415, error);
  if (error instanceof PatchNoMatchError) return envelope(409, error);
  if (error instanceof PatchAmbiguousError) return envelope(409, error);
  if (error instanceof FolderNotEmptyError) return envelope(409, error);
  if (error instanceof AlreadyExistsError) return envelope(409, error);
  if (error instanceof PdfExtractionError) return envelope(422, error);
  if (error instanceof EmbedderError) {
    return {
      status: 502,
      body: { error: { code: "embedder_failed", message: error.message } },
    };
  }
  const details: Record<string, unknown> = {};
  if (requestId !== undefined) details.requestId = requestId;
  return {
    status: 500,
    body: {
      error: {
        code: "internal",
        message: "internal server error",
        ...(Object.keys(details).length > 0 ? { details } : {}),
      },
    },
  };
}

function envelope(status: number, error: OBError): HttpErrorEnvelope {
  const body: HttpErrorEnvelope["body"] = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
  return { status, body };
}
