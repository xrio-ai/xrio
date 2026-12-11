// SPDX-License-Identifier: AGPL-3.0-only
import { AccessList, SystemErrors } from "@xrio-dev/engine"
import { Effect, Schema } from "effect"
import type { BigIntStats } from "node:fs"
import { dirname, isAbsolute, win32 } from "node:path"
import { sameEntry } from "./PrivateFile.ts"

// The rule a command that writes a file holds the path to it to: the path
// is looked up as the kernel looks it up, and refused where another user
// could change a name on the way, and so choose where the file lands or
// replace it; and the folder the lookup reached must be the one the file
// system reaches by the path as given. Three steps make it, which a writer
// runs in this order: `workingDirectory`, for a path relative to it;
// `lookUp`; and `reaches`.

/** The rule refused the path, for `reason`, in words: a step of its own, not a call the system refused. */
export class PathRefused extends Schema.TaggedError<PathRefused>()("PathRefused", { reason: Schema.String }) {}

/**
 * The system refused a call a step of the rule made, with its error `code`
 * when it gave one, which the caller words as its own messages do.
 */
export class LookupFailed extends Schema.TaggedError<LookupFailed>()("LookupFailed", {
  code: Schema.UndefinedOr(Schema.String)
}) {}

/**
 * The name the runtime gives for the working directory does not lead to
 * it: a name holding bytes that are not UTF-8 text, which the runtime
 * decodes with U+FFFD in their place, or a folder renamed after the
 * runtime first read its name.
 */
class WorkingDirectoryNotNamed extends Schema.TaggedError<WorkingDirectoryNotNamed>()("WorkingDirectoryNotNamed", {}) {}

/** The file system calls the rule makes: a writer's own, which a test may give in place of Node's. */
export interface Lookups {
  readonly lstat: (path: string) => Promise<BigIntStats>
  /** Where a symbolic link leads, as the bytes the link holds. */
  readonly readlink: (path: string) => Promise<Uint8Array>
  /** The working directory, from which a relative path starts. */
  readonly cwd: () => string
}

/**
 * What the file the path leads to holds: a secret, which no member of a
 * folder's group may redirect, or none, as a file a tool reads from a
 * folder of its own, where whoever can write can already put a file.
 */
export type FileHolds = "a secret" | "no secret"

/** Who besides this user and root could change a name on a path: who `lookUp` refuses it for. */
export type Changer = "anyone" | "its group" | "its owner" | "the link's owner"

/** A name on a path that `who` could change, as `lookUp` gives it. */
export interface Shared {
  readonly shared: string
  readonly who: Changer
}

/** How many symbolic links a path's lookup follows before it gives up, as Linux's does (`ELOOP`). */
const mostLinks = 40

/** The names of `path`, one per folder on the way, without the empty ones and `.`, which name no step. */
const namesOf = (path: string) => path.split("/").filter((name) => name !== "" && name !== ".")

/** `effect`, a call of the file system's, failing with `LookupFailed` and the system's error code. */
const looking = <A>(effect: () => Promise<A>) =>
  Effect.tryPromise({ try: effect, catch: (cause) => new LookupFailed({ code: SystemErrors.codeOf(cause) }) })

/** The rule's own refusal of a path, for `reason`, in words. */
const refused = (reason: string) => new PathRefused({ reason })

/**
 * Where `folder` leads, followed as the file system looks a path up, from
 * the root, a name at a time: a symbolic link is read, and its path
 * followed in its place, from the root for one that starts there and from
 * the link's own folder otherwise, and `..` is the parent of the folder the
 * lookup has reached, so that a path through a link followed by `..` leads
 * where the file system takes it. `folder` is an absolute path, and a
 * link's target is read as its bytes, as the kernel reads them.
 *
 * It gives the folder reached, every link on the way followed, or, as
 * `shared`, the first name the lookup goes through that another user could
 * change: a folder, a link's own folder included, that lets another user
 * change its entries, and so rename what the writing makes in it, or a
 * folder or a link on the way to it, being one its group or any user may
 * write in without the sticky bit, or one owned by a user who is neither
 * this one nor root, who may always do so; or a link owned by such a user,
 * who may change where it leads, even in a sticky folder. On a system with
 * no users' ids, only the rule of the write bits is read.
 *
 * For a file that `holds` a secret, a folder its group may write in is
 * refused whoever is in the group, since the command cannot tell, and so is
 * one a Linux ACL lets another user write in, which shows in its group's
 * bits; `groupWritable` is then always empty. For a file that holds none,
 * such a folder is taken and given in `groupWritable`: each folder once,
 * told apart by its device and inode and named as the lookup first reached
 * it, in the order it reached them, for the caller to say so. A sticky
 * folder its group may write in, as `/tmp`, is taken for either, and named
 * for neither: its sticky bit keeps the entries this user makes from the
 * group. A caller that writes in such a folder reads its mode itself.
 */
export const lookUp = Effect.fn("FolderLookup.lookUp")(function*(
  folder: string,
  files: Lookups,
  holds: FileHolds
): Effect.fn.Return<
  Shared | { readonly reached: string; readonly groupWritable: ReadonlyArray<string> },
  PathRefused | LookupFailed
> {
  const self = process.geteuid?.()
  const ownedByAnother = (info: BigIntStats) => {
    const owner = Number(info.uid)
    return self !== undefined && owner !== self && owner !== 0
  }
  /** Who besides this user and root may change the entries of a folder of mode and owner `info`: none for none. */
  const othersMayChange = (info: BigIntStats): Changer | undefined => {
    const mode = Number(info.mode & 0o1022n)
    const sticky = (mode & 0o1000) !== 0
    return ownedByAnother(info)
      ? "its owner"
      : (mode & 0o002) !== 0 && !sticky
      ? "anyone"
      : (mode & 0o020) !== 0 && !sticky
      ? "its group"
      : undefined
  }
  // The folders taken that their group may write in, for a file that holds no secret, each with its status: a folder
  // is told apart by its entry (`sameEntry`), not by its name, so that one reached again, as through a link that leads
  // back, or by another spelling, as on a file system that folds case, is named once, as first reached.
  const groupWritable: Array<{ readonly name: string; readonly info: BigIntStats }> = []
  /** Who of those `othersMayChange` gives the lookup refuses, for the folder `name` of `info`: none where it takes it. */
  const refusedFor = (name: string, info: BigIntStats) => {
    const who = othersMayChange(info)
    if (who === "its group" && holds === "no secret") {
      if (!groupWritable.some((named) => sameEntry(named.info, info))) groupWritable.push({ name, info })
      return undefined
    }
    return who
  }
  const root = refusedFor("/", yield* looking(() => files.lstat("/")))
  if (root !== undefined) return { shared: "/", who: root }
  const pending = namesOf(folder)
  let at = "/"
  let links = 0
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (name === "..") {
      at = dirname(at)
      continue
    }
    const next = at === "/" ? `/${name}` : `${at}/${name}`
    const info = yield* looking(() => files.lstat(next))
    if (info.isSymbolicLink()) {
      if (ownedByAnother(info)) return { shared: next, who: "the link's owner" }
      links += 1
      if (links > mostLinks) return yield* refused("its path goes through too many symbolic links")
      const bytes = yield* looking(() => files.readlink(next))
      // Read as UTF-8 text, as every path here is, and refused where that would change it, a byte order mark at its
      // start kept as the character it is, so that no other name is followed in its place.
      const to = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => refused("a link on its path leads to a name that is not UTF-8 text")
      })
      pending.unshift(...namesOf(to))
      if (isAbsolute(to)) at = "/"
      continue
    }
    if (!info.isDirectory()) return yield* refused("a part of its path is not a folder")
    const who = refusedFor(next, info)
    if (who !== undefined) return { shared: next, who }
    at = next
  }
  return { reached: at, groupWritable: groupWritable.map((named) => named.name) }
})

/**
 * Why a path through `shared` is refused, in words, by who besides this
 * user and root could change it (`lookUp`), ending with `advice`, what to
 * do instead: its group, which may hold another user, though the command
 * cannot tell, anyone, the folder's owner, or a link's owner, who may change
 * where it leads.
 */
export const sharedReason = ({ shared: name, who }: Shared, advice: string) => {
  switch (who) {
    case "its group":
      return `${name} has its group's write bit set, and its group may hold another user: ${advice}, such as one after chmod g-w`
    case "anyone":
      return `${name} has the write bit set for any user: ${advice}`
    case "its owner":
      return `${name} is another user's, who may change its entries: ${advice}`
    case "the link's owner":
      return `${name} is a link another user owns, who may change where it leads: ${advice}`
    default:
      return who satisfies never
  }
}

/**
 * Whether `path`, as the file system looks it up, reaches `entry`: false
 * where it reaches another, or none (`ENOENT`, `ENOTDIR`); and refused
 * (`LookupFailed`) with the system's error code where it refuses the
 * lookup, as through a folder this user may not look in.
 */
export const reaches = Effect.fn("FolderLookup.reaches")(function*(path: string, entry: BigIntStats, files: Lookups) {
  return yield* looking(() => files.lstat(path)).pipe(
    Effect.map((info) => sameEntry(info, entry)),
    Effect.catch((error) =>
      error.code === "ENOENT" || error.code === "ENOTDIR" ? Effect.succeed(false) : Effect.fail(error)
    )
  )
})

/**
 * The working directory, from which a relative path starts, as the file
 * system names it: refused when it is gone (`LookupFailed`), or when
 * the name the runtime gives for it does not lead to it, whatever the
 * cause (`WorkingDirectoryNotNamed`).
 */
export const workingDirectory = Effect.fn("FolderLookup.workingDirectory")(function*(files: Lookups) {
  const named = yield* Effect.try({
    try: () => files.cwd(),
    // A working directory that was removed, which the system can no longer name.
    catch: (cause) => new LookupFailed({ code: SystemErrors.codeOf(cause) })
  })
  const here = yield* looking(() => files.lstat("."))
  return (yield* reaches(named, here, files)) ? named : yield* new WorkingDirectoryNotNamed()
})

// On Windows, where a path starts at a drive's or a share's root, and a
// writer judges each folder from there down by its access list.

/**
 * The root of a share named as a device path, `\\?\UNC\server\share` or
 * `\\.\UNC\server\share`, which Node's `win32.parse` gives as `\\?\UNC\`
 * alone, the name of no share.
 */
const deviceShareRoot = /^\\\\[?.]\\UNC\\[^\\]+\\[^\\]+\\?/iu

/** `path` without the separators that end it, as two spellings of a root are compared. */
const withoutEndingSeparator = (path: string) => path.replace(/\\+$/u, "")

/** The root of `path`'s drive or share, `path` a full path as Node resolves it: a share's as a device path too. */
export const rootOf = (path: string) => deviceShareRoot.exec(path)?.[0] ?? win32.parse(path).root

/**
 * The drive or share `root`, a root as `rootOf` gives it, names, so that two
 * spellings of one root compare equal: without a device path's prefix, a
 * share's `\\?\UNC\` read as `\\`, without the separators that end it,
 * and in upper case, as Windows reads a drive's letter and a share's name.
 */
export const rootKey = (root: string) =>
  withoutEndingSeparator(root).replace(/^\\\\[?.]\\UNC\\/iu, "\\\\").replace(/^\\\\[?.]\\(?=[A-Za-z]:)/u, "")
    .toUpperCase()

/**
 * The first part of `path`, a full path as Windows resolves it, below its
 * root, whose name ends in a period or a space (`AccessList.readAsAnotherName`),
 * if one does: in an ordinary path Windows keeps that end within a longer
 * path and drops it where a prefix of the path ends there, so that a walk
 * down to it would read another folder than the one written. A path in the
 * extended form `\\?\`, which Windows reads as written, is refused for it
 * too, as a care: the refusal's words are the ordinary path's.
 */
export const partReadAsAnother = (path: string) =>
  path.slice(rootOf(path).length).split(win32.sep).find(AccessList.readAsAnotherName)

/** Why a path holding `part`, as `partReadAsAnother` gives it, is refused, in words. */
export const partReadAsAnotherReason = (part: string) =>
  `its part ${JSON.stringify(part)} ends in a period or a space, which Windows drops where the part ends a path, so `
  + "that a folder on the way could not be read as itself: name it without that end"

/** Why a folder on a Windows walk may not be on the way, as `wayRefusalOf` gives it. */
export type WayRefusal =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Link" }
  | { readonly _tag: "NotFolder" }
  | { readonly _tag: "Changeable"; readonly why: string }

/**
 * Why the entry `read` at a folder on a Windows walk, read from one handle
 * on it, not following it, may not be on the way, if it may not: there is
 * nothing; it is a link or a junction, which is not followed; it is no
 * folder; or `listProblem` gives why its access list may not be, or its
 * owner is another account than `user`, the system and the administrators,
 * or TrustedInstaller (`AccessList.wayOwnerProblemOf`), the list judged
 * first. Each command words the refusal for itself.
 */
export const wayRefusalOf = (
  read: AccessList.Read | undefined,
  user: string,
  listProblem: (list: AccessList.AccessList) => string | undefined
): WayRefusal | undefined => {
  if (read === undefined) return { _tag: "Missing" }
  if (read.reparsePoint) return { _tag: "Link" }
  if (read.kind !== "Folder") return { _tag: "NotFolder" }
  const why = listProblem(read.list) ?? AccessList.wayOwnerProblemOf(read.owner, user)
  return why === undefined ? undefined : { _tag: "Changeable", why }
}

/**
 * Whether `real`, where the file system resolves `folder`, is on another
 * drive or share than the one `folder` names, as through a drive letter
 * `subst` gives a folder, or one that names a share: whoever may change a
 * folder above that one, or a junction on the way to it, which a walk from
 * the drive's own root does not see, may change where the letter leads.
 * Only the root is compared, so a short name, as `RUNNER~1`, or another case
 * of a name below it, is taken.
 */
export const standsElsewhere = (folder: string, real: string) => rootKey(rootOf(real)) !== rootKey(rootOf(folder))

/** Why a folder whose drive stands for `real`, as `standsElsewhere` finds, is refused, in words. */
export const standsElsewhereReason = (real: string) =>
  `its drive stands for ${real}, as a drive subst gives a folder or one that names a share does, and whoever may `
  + "change a folder or a junction on the way to that one may change where it leads: name the folder by its own path"

/** Every folder from the root of `path`'s drive or share (`rootOf`) down to `path`, the root first. */
export const foldersDownTo = (path: string) => {
  const root = rootOf(path)
  const folders: Array<string> = []
  for (let folder = path; withoutEndingSeparator(folder).length > withoutEndingSeparator(root).length;) {
    folders.unshift(folder)
    folder = win32.dirname(folder)
  }
  return [root, ...folders]
}
