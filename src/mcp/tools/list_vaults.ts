import { z } from "zod";
import { listVaults, type StatusDeps } from "../../vault/status.ts";
import { type ToolDefinition, tool } from "../tool.ts";

const Input = z.object({}).strict();

export function listVaultsTool(deps: StatusDeps): ToolDefinition {
  return tool(
    "list_vaults",
    "List every configured vault and its current sync + indexer status. Mirrors REST GET /v1/vaults — returns the bare VaultSummary array.",
    Input,
    async () => listVaults(deps),
    { readOnlyHint: true },
  );
}
