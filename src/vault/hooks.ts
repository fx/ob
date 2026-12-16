export interface PathOpHooks {
  readonly beforeRead?: (path: string) => Promise<void>;
  readonly beforeReadDir?: (path: string) => Promise<void>;
  readonly afterOpenDir?: (path: string) => Promise<void>;
  readonly beforeListRead?: (path: string) => Promise<void>;
  readonly beforeRemove?: (path: string) => Promise<void>;
  readonly afterRemove?: (path: string) => Promise<void>;
  readonly beforeStep?: (site: GuardSite, paths: readonly string[]) => Promise<void>;
  readonly onLinkParse?: (path: string) => void;
}

export type PublishSite = "write" | "copy" | "rewrite";

export type PublishStep = "openTmp" | "writeTmp" | "statTmp" | "rename" | "link" | "unlinkTmp";

export type GuardSite =
  | "read.open"
  | "list.openDir"
  | "folder.mkdir"
  | "write.read"
  | "parents.mkdir"
  | "parents.rmdir"
  | "delete.remove"
  | "move.link"
  | "move.rename"
  | "move.beforeSourceCheck"
  | "move.unlinkSource"
  | "move.afterPublish"
  | "copy.read"
  | "copy.mkdirStaging"
  | "copy.entry"
  | "copy.renameStaging"
  | "copy.rmStaging"
  | "rewrite.read"
  | `${PublishSite}.${PublishStep}`;

declare const guardBrand: unique symbol;

export interface GuardContext {
  readonly root: string;
  readonly base: string;
  readonly hooks?: PathOpHooks | undefined;
  readonly afterCheck?: (() => Promise<void>) | undefined;
  readonly [guardBrand]: true;
}
