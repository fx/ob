import { z } from "zod";

export const MAX_QUERY_LIMIT = 1000;

export const DEFAULT_QUERY_LIMIT = 100;

export const QueryLimit = z
  .string()
  .regex(/^[0-9]+$/, "limit must be a decimal integer")
  .transform(Number)
  .pipe(z.number().int().min(1).max(MAX_QUERY_LIMIT))
  .default(DEFAULT_QUERY_LIMIT);
