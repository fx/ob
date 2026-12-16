import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type ErrorCode, isClientError, reportFailure } from "../errors.ts";
import type { Logger } from "../log.ts";

export const HTTP_STATUS: Readonly<Record<ErrorCode, ContentfulStatusCode>> = Object.freeze({
  invalid_input: 400,
  invalid_path: 400,
  invalid_body: 400,
  invalid_query: 400,
  vault_not_found: 404,
  not_found: 404,
  patch_no_match: 409,
  patch_ambiguous: 409,
  folder_not_empty: 409,
  already_exists: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  extraction_failed: 422,
  internal: 500,
  embedder_failed: 502,
});

export interface HttpErrorEnvelope {
  readonly status: ContentfulStatusCode;
  readonly body: {
    readonly error: {
      readonly code: ErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };
  };
}

export function mapErrorToHttp(
  error: unknown,
  requestId?: string,
  logger?: Pick<Logger, "error">,
  fields: Record<string, unknown> = {},
): HttpErrorEnvelope {
  if (isClientError(error)) {
    return {
      status: HTTP_STATUS[error.code],
      body: {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      },
    };
  }
  const failure = reportFailure(error, logger, { requestId, ...fields });
  return {
    status: HTTP_STATUS[failure.code],
    body: {
      error: {
        code: failure.code,
        message: failure.message,
        ...(requestId !== undefined ? { details: { requestId } } : {}),
      },
    },
  };
}
