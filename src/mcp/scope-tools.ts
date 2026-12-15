import type { McpToolResult, ToolCallExtra, ToolDefinition } from "./tool.ts";

export const SCOPED_INSTRUCTIONS: string =
  "This session is scoped to one folder of one vault. Every path you send and every path you " +
  "receive is relative to that folder, which is presented to you as the root of the vault; its " +
  "location within the vault is not disclosed and you do not need it. The `vault` argument is " +
  "optional in this session and defaults to this session's vault, so you can omit it. Nothing " +
  "outside the scoped root is reachable through this session. This is a confinement of what " +
  "this session can address, not a security boundary: the server has no authentication, and the " +
  "same files stay reachable to other clients through the unscoped mount, so do not treat the " +
  "folder as isolated from anyone else.";

export const VAULT_WIDE_COUNTS_NOTE: string =
  "In this scoped session the `documents`, `chunks`, `pending`, and `errors` counts are " +
  "vault-wide: they cover every file in the vault, not only the folder this session is scoped " +
  "to, so they are not a count of your own notes.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function scopeToolDefinition(
  tool: ToolDefinition,
  slug: string,
  descriptionSuffix?: string,
): ToolDefinition {
  const description =
    descriptionSuffix === undefined || descriptionSuffix === ""
      ? tool.description
      : `${tool.description} ${descriptionSuffix}`;

  const properties = tool.inputSchema.properties;
  if (!isPlainObject(properties) || !Object.hasOwn(properties, "vault")) {
    return { ...tool, description };
  }

  const { required: sourceRequired, ...rest } = tool.inputSchema;
  const required = Array.isArray(sourceRequired)
    ? sourceRequired.filter((key: unknown) => key !== "vault")
    : [];
  const inputSchema: Record<string, unknown> = required.length > 0 ? { ...rest, required } : rest;

  return {
    ...tool,
    description,
    inputSchema,
    call: (raw: unknown, extra?: ToolCallExtra): Promise<McpToolResult> =>
      isPlainObject(raw) && !Object.hasOwn(raw, "vault")
        ? tool.call({ ...raw, vault: slug }, extra)
        : tool.call(raw, extra),
  };
}
