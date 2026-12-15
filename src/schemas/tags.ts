import { z } from "zod";

export const MAX_TAG_PREFIX_BYTES = 1024;

export const TagPrefix = z
  .string()
  .refine((s) => Buffer.byteLength(s, "utf8") <= MAX_TAG_PREFIX_BYTES, {
    message: `prefix exceeds ${MAX_TAG_PREFIX_BYTES} bytes`,
  });

const TagLimit = z.number().int().min(1).max(1000);

export const ListTagsQuery = z
  .object({
    prefix: TagPrefix.optional(),
    limit: z
      .string()
      .regex(/^[0-9]+$/, "limit must be a decimal integer")
      .transform(Number)
      .pipe(TagLimit)
      .default(100),
  })
  .strict();
export type ListTagsQuery = z.infer<typeof ListTagsQuery>;

export const ListTagsInput = z
  .object({
    vault: z.string().min(1),
    prefix: TagPrefix.optional(),
    limit: TagLimit.optional(),
  })
  .strict();
export type ListTagsInput = z.infer<typeof ListTagsInput>;

export const TagCount = z.object({
  tag: z.string(),
  count: z.number().int().positive(),
});
export type TagCount = z.infer<typeof TagCount>;

export const ListTagsResponse = z.object({
  items: z.array(TagCount),
  total: z.number().int().nonnegative(),
});
export type ListTagsResponse = z.infer<typeof ListTagsResponse>;
