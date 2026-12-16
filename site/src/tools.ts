export interface ToolGroup {
  readonly title: string;
  readonly tools: readonly string[];
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
  {
    title: "Files and folders",
    tools: ["list", "create_folder", "move", "copy", "delete"],
  },
  {
    title: "File content",
    tools: ["read_file", "write_file", "append_file", "patch_file"],
  },
  {
    title: "Vaults and search",
    tools: ["list_vaults", "vault_status", "search", "grep", "list_tags"],
  },
];

export const TOOL_COUNT = TOOL_GROUPS.reduce((count, group) => count + group.tools.length, 0);
