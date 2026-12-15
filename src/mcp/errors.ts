import { EmbedderError } from "../embeddings/index.ts";
import { type ErrorCode, OBError } from "../errors.ts";

export type McpErrorResult = {
  readonly isError: true;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
};

function payload(code: ErrorCode, message: string, details?: Record<string, unknown>): string {
  const body: { code: ErrorCode; message: string; details?: Record<string, unknown> } = {
    code,
    message,
  };
  if (details !== undefined) body.details = details;
  return JSON.stringify(body);
}

export function mapErrorToMcpResult(error: unknown): McpErrorResult {
  if (error instanceof OBError) {
    return {
      isError: true,
      content: [{ type: "text", text: payload(error.code, error.message, error.details) }],
    };
  }
  if (error instanceof EmbedderError) {
    return {
      isError: true,
      content: [{ type: "text", text: payload("embedder_failed", error.message) }],
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: payload("internal", "internal server error") }],
  };
}
