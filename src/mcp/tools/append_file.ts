import { AppendFileInput } from "../../schemas/index.ts";
import { appendFile } from "../../vault/files.ts";
import type { VaultServiceDeps } from "../../vault/service.ts";
import { type ToolDefinition, tool } from "../tool.ts";

export function appendFileTool(deps: VaultServiceDeps): ToolDefinition {
  return tool(
    "append_file",
    "Append `content` to an existing text file. Use this for daily-note / log / capture flows where no existing context is needed. Mirrors REST POST /v1/vaults/:slug/files/*path:append.",
    AppendFileInput,
    async (args) => {
      const bytes = new TextEncoder().encode(args.content);
      return appendFile(deps, args.vault, args.path, bytes);
    },
  );
}
