import { z } from "zod";

export const ReadFileMarkdownResponse = z.object({
  path: z.string(),
  content: z.string(),
  frontmatter: z.record(z.string(), z.unknown()),
  mtimeMs: z.number(),
  size: z.number(),
  sha256: z.string(),
});
export type ReadFileMarkdownResponse = z.infer<typeof ReadFileMarkdownResponse>;

export const PutMarkdownBody = z
  .object({
    content: z.string(),
    frontmatter: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type PutMarkdownBody = z.infer<typeof PutMarkdownBody>;

export const PatchEdit = z
  .object({
    old: z.string().min(1),
    new: z.string(),
    replaceAll: z.boolean().optional(),
  })
  .strict();
export type PatchEdit = z.infer<typeof PatchEdit>;

export const PatchFileBody = z
  .object({
    edits: z.array(PatchEdit).min(1),
  })
  .strict();
export type PatchFileBody = z.infer<typeof PatchFileBody>;

export const AppendBody = z
  .object({
    content: z.string(),
  })
  .strict();
export type AppendBody = z.infer<typeof AppendBody>;

export const WriteFileResponse = z.object({
  path: z.string(),
  mtimeMs: z.number(),
  size: z.number(),
  sha256: z.string(),
  contentType: z.string(),
  created: z.boolean(),
  indexed: z.boolean(),
});
export type WriteFileResponse = z.infer<typeof WriteFileResponse>;

export const PatchFileResponse = WriteFileResponse.extend({
  edits: z.number().int().nonnegative(),
});
export type PatchFileResponse = z.infer<typeof PatchFileResponse>;
