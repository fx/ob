import { VaultNotFoundError } from "../../errors.ts";
import { VaultStatusInput } from "../../schemas/index.ts";
import { type StatusDeps, vaultStatus } from "../../vault/status.ts";
import { type ToolDefinition, tool } from "../tool.ts";

export function vaultStatusTool(deps: StatusDeps): ToolDefinition {
  return tool(
    "vault_status",
    "Return one configured vault's sync + indexer status. Mirrors REST GET /v1/vaults/:slug.",
    VaultStatusInput,
    async (args) => {
      const status = vaultStatus(deps, args.vault);
      if (status === null) throw new VaultNotFoundError(args.vault);
      return status;
    },
    { readOnlyHint: true },
  );
}
