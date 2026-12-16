import { VaultNotFoundError } from "../errors.ts";
import type { TagListing, TagListingOptions } from "../indexer/index.ts";
import type { VaultServiceDeps } from "./service.ts";

export interface ListTagsArgs {
  readonly prefix?: string;
  readonly limit?: number;
}

export async function listTags(
  deps: VaultServiceDeps,
  slug: string,
  args: ListTagsArgs = {},
): Promise<TagListing> {
  if (deps.vault(slug) === null) throw new VaultNotFoundError(slug);
  const opts: { pathPrefix?: string; limit?: number } = {};
  if (args.prefix !== undefined) opts.pathPrefix = args.prefix;
  if (args.limit !== undefined) opts.limit = args.limit;
  return deps.indexer.tags(slug, opts satisfies TagListingOptions);
}
