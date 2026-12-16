import { z } from "zod";
import { QueryLimit } from "./query.ts";

export const MAX_PREFIX_BYTES = 1024;

const prefix = z
  .string()
  .max(MAX_PREFIX_BYTES)
  .refine((s) => Buffer.byteLength(s, "utf8") <= MAX_PREFIX_BYTES, {
    message: `prefix exceeds ${MAX_PREFIX_BYTES} bytes`,
  });
const cursor = z.string();
const pathType = z.enum(["file", "folder"]);
const limit = z.number().int().min(1).max(1000);
const queryBoolean = z.enum(["true", "false"]).transform((v) => v === "true");

export const ListPathsQuery = z
  .object({
    prefix: prefix.optional(),
    limit: QueryLimit,
    cursor: cursor.optional(),
    type: pathType.optional(),
    recursive: queryBoolean.optional(),
  })
  .strict();
export type ListPathsQuery = z.infer<typeof ListPathsQuery>;

export const ListPathsInput = z
  .object({
    vault: z.string().min(1),
    prefix: prefix.optional(),
    limit: limit.optional(),
    cursor: cursor.optional(),
    type: pathType.optional(),
    recursive: z.boolean().optional(),
  })
  .strict();
export type ListPathsInput = z.infer<typeof ListPathsInput>;

export const PathEntry = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("file"),
    path: z.string(),
    mtimeMs: z.number(),
    size: z.number(),
    sha256: z.string(),
    contentType: z.string(),
  }),
  z.object({
    type: z.literal("folder"),
    path: z.string(),
    mtimeMs: z.number(),
  }),
]);
export type PathEntry = z.infer<typeof PathEntry>;

export const ListPathsResponse = z.object({
  items: z.array(PathEntry),
  nextCursor: z.string().nullable(),
});
export type ListPathsResponse = z.infer<typeof ListPathsResponse>;

export const DeletePathQuery = z
  .object({
    recursive: queryBoolean.optional(),
  })
  .strict();
export type DeletePathQuery = z.infer<typeof DeletePathQuery>;

export const DeletePathInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    recursive: z.boolean().optional(),
  })
  .strict();
export type DeletePathInput = z.infer<typeof DeletePathInput>;

export const DeletePathResponse = z.object({ deleted: z.literal(true) });
export type DeletePathResponse = z.infer<typeof DeletePathResponse>;

export const MoveBody = z
  .object({
    destination: z.string().min(1),
    overwrite: z.boolean().optional(),
    updateLinks: z.boolean().optional(),
  })
  .strict();
export type MoveBody = z.infer<typeof MoveBody>;

export const MoveInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    destination: z.string().min(1),
    overwrite: z.boolean().optional(),
    updateLinks: z.boolean().optional(),
  })
  .strict();
export type MoveInput = z.infer<typeof MoveInput>;

export const CopyBody = z
  .object({
    destination: z.string().min(1),
    overwrite: z.boolean().optional(),
    recursive: z.boolean().optional(),
  })
  .strict();
export type CopyBody = z.infer<typeof CopyBody>;

export const CopyInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
    destination: z.string().min(1),
    overwrite: z.boolean().optional(),
    recursive: z.boolean().optional(),
  })
  .strict();
export type CopyInput = z.infer<typeof CopyInput>;

export const MoveResponse = z.object({
  path: z.string(),
  destination: z.string(),
  type: z.enum(["file", "folder"]),
  overwritten: z.boolean(),
  indexed: z.boolean(),
  links: z
    .object({
      updated: z.array(z.object({ path: z.string(), links: z.number(), indexed: z.boolean() })),
      failed: z.array(z.object({ path: z.string(), code: z.string(), message: z.string() })),
    })
    .nullable(),
});
export type MoveResponse = z.infer<typeof MoveResponse>;

export const CopyResponse = z.object({
  path: z.string(),
  destination: z.string(),
  type: z.enum(["file", "folder"]),
  overwritten: z.boolean(),
  indexed: z.boolean(),
  files: z.number(),
  skipped: z.number(),
});
export type CopyResponse = z.infer<typeof CopyResponse>;
