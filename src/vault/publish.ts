import { promises as fs, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { AlreadyExistsError, InvalidPathError } from "../errors.ts";
import { type GuardContext, type PublishSite, guarded } from "./guarded.ts";
import { ParentVanishedError, ensureParents, errnoOf, removeCreatedParents } from "./parents.ts";

export interface PublishArgs {
  readonly g: GuardContext;
  readonly site: PublishSite;
  readonly dstAbs: string;
  readonly dst: string;
  readonly bytes: Uint8Array;
  readonly replace: boolean;
  readonly uuid: () => string;
  readonly onNoHardLinks?: () => void;
  readonly onTempLeft?: (error: unknown) => void;
}

export class PostPublicationError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

const NO_HARD_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP"]);

export function refusesHardLinks(e: unknown): boolean {
  return NO_HARD_LINK_CODES.has(errnoOf(e) as string);
}

export function collision(e: unknown, dst: string, codes: readonly string[]): unknown {
  return codes.includes(errnoOf(e) as string) ? new AlreadyExistsError(dst) : e;
}

export async function lstatDestination(abs: string, rel: string): Promise<Stats | null> {
  try {
    return await fs.lstat(abs);
  } catch (e) {
    if (errnoOf(e) === "ENOENT") return null;
    if (errnoOf(e) === "ENOTDIR")
      throw new InvalidPathError(rel, "a parent of the destination is a file");
    throw e;
  }
}

export function tempSibling(dstAbs: string, uuid: string, suffix: string): string {
  return join(dirname(dstAbs), `.${uuid}.${suffix}`);
}

export async function publishFile(a: PublishArgs): Promise<Stats> {
  const { g, site } = a;
  const tmp = tempSibling(a.dstAbs, a.uuid(), "tmp");
  const handle = await guarded(g, `${site}.openTmp`, [tmp], () => fs.open(tmp, "wx"));
  let stat: Stats;
  let linked: boolean;
  try {
    try {
      await guarded(g, `${site}.writeTmp`, [tmp], () => handle.writeFile(a.bytes));
      stat = await guarded(g, `${site}.statTmp`, [tmp], () => handle.stat());
    } finally {
      await handle.close();
    }
    linked = await publishTemp(a, tmp);
  } catch (e) {
    await guarded(g, `${site}.unlinkTmp`, [tmp], () => fs.unlink(tmp)).catch(() => undefined);
    throw e;
  }
  if (linked) {
    try {
      await guarded(g, `${site}.unlinkTmp`, [tmp], () => fs.unlink(tmp));
    } catch (e) {
      a.onTempLeft?.(e);
    }
  }
  return stat;
}

async function publishTemp(a: PublishArgs, tmp: string): Promise<boolean> {
  const { g, site, dstAbs, dst } = a;
  const rename = (): Promise<void> =>
    guarded(g, `${site}.rename`, [tmp, dstAbs], () => fs.rename(tmp, dstAbs)).catch((e) => {
      throw errnoOf(e) === "EISDIR" ? folderInTheWay(a) : e;
    });
  if (a.replace) {
    await rename();
    return false;
  }
  try {
    await guarded(g, `${site}.link`, [tmp, dstAbs], () => fs.link(tmp, dstAbs));
  } catch (e) {
    if (!refusesHardLinks(e)) throw collision(e, dst, ["EEXIST"]);
    a.onNoHardLinks?.();
    if ((await lstatDestination(dstAbs, dst)) !== null) throw new AlreadyExistsError(dst);
    await rename();
    return false;
  }
  return true;
}

function folderInTheWay(a: PublishArgs): Error {
  return a.site === "copy"
    ? new AlreadyExistsError(a.dst)
    : new InvalidPathError(a.dst, "is a folder, not a file");
}

export async function publishWithParents(
  g: GuardContext,
  dstAbs: string,
  dst: string,
  publish: () => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let created: string[];
    try {
      created = await ensureParents(g, dstAbs, dst);
    } catch (e) {
      if (e instanceof ParentVanishedError && attempt === 1) continue;
      throw e;
    }
    try {
      await publish();
      return;
    } catch (e) {
      if (e instanceof PostPublicationError) throw e;
      await removeCreatedParents(g, created);
      if (errnoOf(e) === "ENOENT" && attempt === 1) continue;
      throw e;
    }
  }
}
