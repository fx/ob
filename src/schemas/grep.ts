import { z } from "zod";

export const MAX_GREP_PATTERN_CHARS = 1024;
export const MAX_GREP_PREFIX_BYTES = 1024;

const pattern = z
  .string()
  .min(1)
  .refine((s) => Array.from(s).length <= MAX_GREP_PATTERN_CHARS, {
    message: `pattern exceeds ${MAX_GREP_PATTERN_CHARS} characters`,
  });

const prefix = z.string().refine((s) => Buffer.byteLength(s, "utf8") <= MAX_GREP_PREFIX_BYTES, {
  message: `prefix exceeds ${MAX_GREP_PREFIX_BYTES} bytes`,
});

const fields = {
  pattern,
  regex: z.boolean().optional(),
  ignoreCase: z.boolean().optional(),
  prefix: prefix.optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  context: z.number().int().min(0).max(5).optional(),
};

export const GrepBody = z.object(fields).strict();
export type GrepBody = z.infer<typeof GrepBody>;

export const GrepInput = z.object({ vault: z.string().min(1), ...fields }).strict();
export type GrepInput = z.infer<typeof GrepInput>;

export const GrepMatch = z.object({
  path: z.string(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  text: z.string(),
  textStart: z.number().int().positive(),
  before: z.array(z.string()).optional(),
  after: z.array(z.string()).optional(),
});
export type GrepMatch = z.infer<typeof GrepMatch>;

export const GrepResponse = z.object({
  matches: z.array(GrepMatch),
  truncated: z.boolean(),
  reason: z.enum(["limit", "bytes", "time"]).nullable(),
  filesScanned: z.number().int().nonnegative(),
  filesSkipped: z.number().int().nonnegative(),
});
export type GrepResponse = z.infer<typeof GrepResponse>;
