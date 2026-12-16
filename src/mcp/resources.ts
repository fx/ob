import { ErrorCode as JsonRpcCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { isClientError } from "../errors.ts";
import { isMarkdownPath } from "../vault/contentType.ts";
import { type CursorContext, openCursor, sealCursor } from "../vault/cursor.ts";
import { type VaultServiceDeps, readFile } from "../vault/files.ts";
import { listPaths } from "../vault/paths.ts";
import { resourceFailure } from "./errors.ts";

export const RESOURCE_PAGE_LIMIT = 100;

export const URI_SCHEME = "obvault://" as const;

export const MARKDOWN_MIME = "text/markdown" as const;

export type ResourceListResult = {
  readonly resources: readonly {
    readonly uri: string;
    readonly name: string;
    readonly mimeType: string;
  }[];
  readonly nextCursor?: string;
};

export type ResourceReadResult = {
  readonly contents: readonly [
    { readonly uri: string; readonly mimeType: string; readonly text: string },
  ];
};

export interface ResourceHandler {
  list(cursor: string | undefined): Promise<ResourceListResult>;
  read(uri: string): Promise<ResourceReadResult>;
}

interface ParsedUri {
  readonly slug: string;
  readonly path: string;
}

interface ParsedCursor {
  readonly slug: string;
  readonly innerCursor: string | undefined;
}

const RESOURCE_NOT_FOUND = -32002;

export function notFound(uri: string): McpError {
  return new McpError(RESOURCE_NOT_FOUND, `resource "${uri}" not found`, {
    code: "not_found",
    uri,
  });
}

export function parseObVaultUri(uri: string): ParsedUri {
  if (!uri.startsWith(URI_SCHEME)) {
    throw notFound(uri);
  }
  const rest = uri.slice(URI_SCHEME.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) {
    throw notFound(uri);
  }
  return { slug: rest.slice(0, slash), path: rest.slice(slash + 1) };
}

function resourceContext(deps: VaultServiceDeps): CursorContext {
  return (value) => {
    const slug = value.slice(0, value.indexOf("\0"));
    return ["resources", slug, deps.linkScope?.(slug)?.prefix ?? ""];
  };
}

export function encodeResourceCursor(
  deps: VaultServiceDeps,
  slug: string,
  innerCursor: string | null,
): string {
  return sealCursor(resourceContext(deps), `${slug}\0${innerCursor ?? ""}`);
}

export function decodeResourceCursor(
  deps: VaultServiceDeps,
  cursor: string | undefined,
): ParsedCursor | undefined {
  if (cursor === undefined || cursor === "") return undefined;
  let value: string;
  try {
    value = openCursor(resourceContext(deps), cursor);
  } catch {
    throw new McpError(JsonRpcCode.InvalidParams, "invalid cursor");
  }
  const nul = value.indexOf("\0");
  const inner = value.slice(nul + 1);
  return { slug: value.slice(0, nul), innerCursor: inner === "" ? undefined : inner };
}

export function buildResourceHandler(
  deps: VaultServiceDeps,
  slugs: () => readonly string[],
  pageLimit: number = RESOURCE_PAGE_LIMIT,
): ResourceHandler {
  return {
    async list(cursor: string | undefined): Promise<ResourceListResult> {
      const all = slugs();
      if (all.length === 0) return { resources: [] };
      const decoded = decodeResourceCursor(deps, cursor);
      const startSlug = decoded?.slug ?? all[0];
      if (!all.includes(startSlug ?? "")) return { resources: [] };
      const slug = startSlug as string;
      let page: Awaited<ReturnType<typeof listPaths>>;
      try {
        page = await listPaths(deps, slug, {
          type: "file",
          limit: pageLimit,
          cursor: decoded?.innerCursor,
        });
      } catch (e) {
        throw resourceFailure(e, deps.logger, { method: "resources/list", vault: slug });
      }
      const resources = page.items
        .filter((it) => isMarkdownPath(it.path))
        .map((it) => ({
          uri: `${URI_SCHEME}${slug}/${it.path}`,
          name: it.path,
          mimeType: MARKDOWN_MIME,
        }));
      if (page.nextCursor !== null) {
        return { resources, nextCursor: encodeResourceCursor(deps, slug, page.nextCursor) };
      }
      const idx = all.indexOf(slug);
      const next = all[idx + 1];
      if (next === undefined) return { resources };
      return { resources, nextCursor: encodeResourceCursor(deps, next, null) };
    },

    async read(uri: string): Promise<ResourceReadResult> {
      const { slug, path } = parseObVaultUri(uri);
      if (!isMarkdownPath(path)) {
        throw notFound(uri);
      }
      let result: Awaited<ReturnType<typeof readFile>>;
      try {
        result = await readFile(deps, slug, path);
      } catch (e) {
        if (isClientError(e)) throw notFound(uri);
        throw resourceFailure(e, deps.logger, { method: "resources/read", vault: slug, path });
      }
      return {
        contents: [{ uri, mimeType: MARKDOWN_MIME, text: new TextDecoder().decode(result.bytes) }],
      };
    },
  };
}
