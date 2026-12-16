import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import pkg from "../../package.json" with { type: "json" };
import type { Logger } from "../log.ts";
import { monotonicNow } from "../vault/service.ts";
import type { ResourceHandler } from "./resources.ts";
import type { ToolDefinition } from "./tool.ts";

export const SERVER_NAME = "ob" as const;

export const SERVER_VERSION: string = (pkg as { version: string }).version;

export interface ToolRegistry {
  register(tool: ToolDefinition): void;
  list(): readonly ToolDefinition[];
  get(name: string): ToolDefinition | undefined;
}

export function createToolRegistry(): ToolRegistry {
  const tools = new Map<string, ToolDefinition>();
  return {
    register(t: ToolDefinition): void {
      if (tools.has(t.name)) {
        throw new Error(`tool "${t.name}" already registered`);
      }
      tools.set(t.name, t);
    },
    list(): readonly ToolDefinition[] {
      return Array.from(tools.values());
    },
    get(name: string): ToolDefinition | undefined {
      return tools.get(name);
    },
  };
}

export function buildMcpServer(
  registry: ToolRegistry,
  resources: ResourceHandler,
  instructions?: string,
  clock: () => number = monotonicNow,
  logger?: Logger,
): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: false },
      },
      ...(instructions !== undefined ? { instructions } : {}),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const arrivedAt = clock();
    const tool = registry.get(req.params.name);
    if (tool === undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              code: "not_found",
              message: `tool "${req.params.name}" not found`,
              details: { tool: req.params.name },
            }),
          },
        ],
      };
    }
    return tool.call(req.params.arguments ?? {}, { signal: extra.signal, arrivedAt, logger });
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (req) =>
    resources.list(req.params?.cursor),
  );
  server.setRequestHandler(ReadResourceRequestSchema, async (req) =>
    resources.read(req.params.uri),
  );

  return server;
}
