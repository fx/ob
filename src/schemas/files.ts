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

export const ReadFileResponse = z.object({
  path: z.string(),
  contentType: z.string(),
  encoding: z.enum(["utf-8", "base64"]),
  content: z.string(),
  frontmatter: z.record(z.string(), z.unknown()).optional(),
  pdf: z.object({ pages: z.number().int().nonnegative(), hasTextLayer: z.boolean() }).optional(),
  mtimeMs: z.number(),
  size: z.number(),
  sha256: z.string(),
});
export type ReadFileResponse = z.infer<typeof ReadFileResponse>;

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

export const AppendFileInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    content: z.string(),
  })
  .strict();
export type AppendFileInput = z.infer<typeof AppendFileInput>;

export const PatchFileInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    edits: z
      .array(
        z
          .object({
            old: z.string().min(1),
            new: z.string(),
            replaceAll: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type PatchFileInput = z.infer<typeof PatchFileInput>;

export const ReadFileInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    format: z.enum(["text", "binary"]).default("text"),
  })
  .strict();
export type ReadFileInput = z.infer<typeof ReadFileInput>;

const Base64 = z.base64();

export const WriteFileInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    content: z.string(),
    encoding: z.enum(["utf-8", "base64"]).optional(),
    contentType: z.string().optional(),
    frontmatter: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    if (args.encoding === "base64" && !Base64.safeParse(args.content).success) {
      ctx.addIssue({
        code: "custom",
        path: ["content"],
        message: "content is not valid base64",
      });
    }
  });
export type WriteFileInput = z.infer<typeof WriteFileInput>;
