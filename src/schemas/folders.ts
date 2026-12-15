import { z } from "zod";

export const CreateFolderResponse = z.object({
  path: z.string(),
  mtimeMs: z.number(),
  created: z.boolean(),
});
export type CreateFolderResponse = z.infer<typeof CreateFolderResponse>;

export const CreateFolderInput = z
  .object({
    vault: z.string().min(1),
    path: z.string().min(1),
  })
  .strict();
export type CreateFolderInput = z.infer<typeof CreateFolderInput>;
