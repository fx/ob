import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { type ZodType, z } from "zod";
import { InvalidInputError } from "../errors.ts";
import type { Logger } from "../log.ts";
import { mapErrorToMcpResult } from "./errors.ts";

export type McpSuccessResult = {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
};

export interface ToolCallExtra {
  readonly signal?: AbortSignal;
  readonly arrivedAt?: number;
  readonly logger?: Logger | undefined;
}

export type McpToolResult = McpSuccessResult | ReturnType<typeof mapErrorToMcpResult>;

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: ToolAnnotations;
  readonly call: (raw: unknown, extra?: ToolCallExtra) => Promise<McpToolResult>;
}

export function tool<S extends ZodType, O>(
  name: string,
  description: string,
  schema: S,
  handler: (args: z.infer<S>, extra: ToolCallExtra) => Promise<O>,
  annotations?: ToolAnnotations,
): ToolDefinition {
  const raw = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  const { $schema: _$schema, $defs: _$defs, definitions: _definitions, ...json } = raw;
  return {
    name,
    description,
    inputSchema: json,
    ...(annotations && { annotations }),
    call: async (raw: unknown, extra: ToolCallExtra = {}): Promise<McpToolResult> => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return mapErrorToMcpResult(
          new InvalidInputError("schema validation failed", {
            issues: parsed.error.issues,
          }),
        );
      }
      try {
        const output = await handler(parsed.data as z.infer<S>, extra);
        return wrapSuccess(output);
      } catch (e) {
        return mapErrorToMcpResult(e, extra.logger, { tool: name });
      }
    },
  };
}

export function wrapSuccess(output: unknown): McpSuccessResult {
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
  };
}
