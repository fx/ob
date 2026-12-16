import { z } from "zod";
import { InvalidInputError } from "../../errors.ts";
import { isMarkdownPath } from "../../vault/contentType.ts";
import { type VaultServiceDeps, type WriteBody, writeFile } from "../../vault/files.ts";
import { decodeUtf8 } from "../../vault/utf8.ts";
import { type ToolDefinition, tool } from "../tool.ts";

const Base64 = z.base64();

const Input = z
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

type WriteArgs = z.infer<typeof Input>;

function bodyOf(args: WriteArgs): WriteBody {
  const decoded =
    args.encoding === "base64"
      ? new Uint8Array(Buffer.from(args.content, "base64"))
      : new TextEncoder().encode(args.content);
  if (
    args.frontmatter === undefined &&
    (args.encoding === "base64" || !isMarkdownPath(args.path))
  ) {
    return {
      kind: "raw",
      contentType: args.contentType ?? "application/octet-stream",
      bytes: decoded,
    };
  }
  const content = args.encoding === "base64" ? decodeUtf8(decoded) : args.content;
  if (content === null) {
    throw new InvalidInputError("base64 content sent with frontmatter is not UTF-8 text");
  }
  return {
    kind: "markdown",
    content,
    ...(args.frontmatter !== undefined ? { frontmatter: args.frontmatter } : {}),
  };
}

export function writeFileTool(deps: VaultServiceDeps): ToolDefinition {
  return tool(
    "write_file",
    "Create or replace a file. `encoding` defaults to `utf-8`; pass `base64` for binaries, and the decoded bytes are written unchanged. `frontmatter` is only valid when path is Markdown. Mirrors REST PUT /v1/vaults/:slug/files/*path.",
    Input,
    async (args) => writeFile(deps, args.vault, args.path, bodyOf(args)),
  );
}
