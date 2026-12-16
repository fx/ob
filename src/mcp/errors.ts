import { ErrorCode as JsonRpcCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { type ErrorCode, isClientError, reportFailure } from "../errors.ts";
import type { Logger } from "../log.ts";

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

export function mapErrorToMcpResult(
  error: unknown,
  logger?: Pick<Logger, "error">,
  fields: Record<string, unknown> = {},
): McpErrorResult {
  if (isClientError(error)) {
    return {
      isError: true,
      content: [{ type: "text", text: payload(error.code, error.message, error.details) }],
    };
  }
  const failure = reportFailure(error, logger, fields);
  return {
    isError: true,
    content: [{ type: "text", text: payload(failure.code, failure.message) }],
  };
}

export function resourceFailure(
  error: unknown,
  logger?: Pick<Logger, "error">,
  fields: Record<string, unknown> = {},
): McpError {
  const failure = reportFailure(error, logger, fields);
  return new McpError(JsonRpcCode.InternalError, failure.message);
}
