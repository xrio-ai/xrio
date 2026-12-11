// SPDX-License-Identifier: AGPL-3.0-only
import { AccessList, Storage, SystemErrors, WindowsEntryCalls } from "@xrio-dev/engine"
import { Context, Effect, Exit, Redacted, Result, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { type BigIntStats, constants } from "node:fs"
import { chmod, link, lstat, mkdtemp, open, readlink, realpath, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, win32 } from "node:path"
import { makeEngineKey } from "xrio-contract"
import { Exit as XrioExit, exitCodes, usageError } from "./ExitCode.ts"
import {
  foldersDownTo,
  lookUp,
  type LookupFailed,
  type Lookups,
  type PathRefused,
  reaches,
  rootKey,
  rootOf,
  sharedReason,
  workingDirectory
} from "./FolderLookup.ts"
import { heldPath, type OwnLine, warn } from "./Output.ts"
import { scratchName } from "./OwnFiles.ts"
import { sameEntry } from "./PrivateFile.ts"

/** Whether this is Windows, where who may read or change a file is its access list, not its mode. */
const onWindows = process.platform === "win32"

/**
 * How the key's file is kept to its owner, in the words of `xrio key new`'s
 * lines: of mode `0600`, or on Windows, which keeps no mode, by its access
 * list, as the Engine's own key file is.
 */
export const keptPrivate = onWindows ? "kept to this account and the system by its access list" : "of mode 0600"

/** Advice for a path refused for a folder another user or account could change. */
const ownFolderAdvice = "write the key in a folder only you can change"

/** Something is at the path named already, a symbolic link included: `xrio key new` writes a new file only. */
class PathTaken extends Schema.TaggedError<PathTaken>()("PathTaken", {}) {}

/** The new file could not be written, or kept to its owner, for `reason`, in words; nothing was put at the path. */
class KeyNotWritten extends Schema.TaggedError<KeyNotWritten>()("KeyNotWritten", { reason: Schema.String }) {}

/**
 * The new file was linked into place, but what is at the path could not be
 * found to be it, for `reason`, in words: it may not be the new key.
 */
class KeyNotChecked extends Schema.TaggedError<KeyNotChecked>()("KeyNotChecked", { reason: Schema.String }) {}

/** A step of the writing, as its failure is told. */
type Step = "look" | "open" | "mode" | "write" | "close" | "link"

/**
 * Why the system refused a step of the writing, in words, with its error
 * code where there are none for it, and never the runtime's message, which
 * repeats the path.
 */
const systemReason = (cause: unknown, step: Step): string => reasonOf(SystemErrors.codeOf(cause), step)

/** Why the system refused a step of the writing with its error `code`, in words, as `systemReason` gives it. */
const reasonOf = (code: string | undefined, step: Step): string => {
  switch (code) {
    case "ENOENT":
      return "a folder on its path does not exist"
    case "ENOTDIR":
      return "a part of its path is not a folder"
    case "ELOOP":
      return "its path goes through too many symbolic links"
    case "ENAMETOOLONG":
      return "its path, or the path of the file the key is first written to beside it, is too long"
    case "EROFS":
      return "its file system can only be read"
    case "ENOSPC":
    case "EDQUOT":
      return "its file system, or this user's share of it, is full"
    case "EACCES":
    case "EPERM":
      return step === "look"
        ? `this user may not look in a folder on its path (${code})`
        : step === "link"
        ? `the link into place was denied (${code}), as by a file system that cannot link a file, or a policy`
        : step === "mode"
        ? `its file system would not set its mode (${code})`
        : `this user may not write in its folder (${code})`
    default:
      return code === undefined ? `the ${step} failed` : `the ${step} failed (${code})`
  }
}

/** An open file, as the writer uses one: Node's `FileHandle` has each of these. */
interface KeyHandle {
  readonly chmod: (mode: number) => Promise<void>
  readonly stat: (options: { readonly bigint: true }) => Promise<BigIntStats>
  readonly writeFile: (data: string) => Promise<void>
  readonly sync: () => Promise<void>
  readonly close: () => Promise<void>
}

/** The file system calls the writer makes: Node's own (`nodeFiles`), or a test's that fails or waits at one. */
export interface Files extends Lookups {
  readonly mkdtemp: (prefix: string) => Promise<string>
  readonly chmod: (path: string, mode: number) => Promise<void>
  readonly open: (path: string, flags: number, mode: number) => Promise<KeyHandle>
  readonly link: (existing: string, target: string) => Promise<void>
  readonly unlink: (path: string) => Promise<void>
  readonly rmdir: (path: string) => Promise<void>
}

/** The file system calls `xrio key new` makes: Node's own, unless a test gives its own. */
export const KeyFiles = Context.Reference<Files>("xrio/xrio/KeyCommand/KeyFiles", { defaultValue: () => nodeFiles })

/** Node's own file system calls, for the writer. */
export const nodeFiles: Files = {
  lstat: (path) => lstat(path, { bigint: true }),
  readlink: (path) => readlink(path, { encoding: "buffer" }),
  cwd: () => process.cwd(),
  mkdtemp: (prefix) => mkdtemp(prefix),
  chmod: (path, mode) => chmod(path, mode),
  open: (path, flags, mode) => open(path, flags, mode),
  link: (existing, target) => link(existing, target),
  unlink: (path) => unlink(path),
  rmdir: (path) => rmdir(path)
}

/** `effect`, a call of the file system's, failing with `KeyNotWritten` for why it failed at `step`. */
const attempt = <A>(step: Step, effect: () => Promise<A>) =>
  Effect.tryPromise({ try: effect, catch: (cause) => new KeyNotWritten({ reason: systemReason(cause, step) }) })

/** `effect`, a removal, giving whether what it removes is still there: not for one gone already. */
const stays = (effect: () => Promise<void>) =>
  Effect.tryPromise({ try: effect, catch: (cause) => ({ missing: SystemErrors.isMissing(cause) }) }).pipe(
    Effect.as(false),
    Effect.catch(({ missing }) => Effect.succeed(!missing))
  )

/**
 * What the writing left beside the target: the folder of its own, and the
 * file in it when that stays too, with how much of the key the file holds.
 */
export interface Leftover {
  readonly folder: string
  readonly file: "the key" | "part of the key" | "none of the key" | undefined
  /**
   * On Windows, `folder` is a name the run tried to make its own folder at,
   * where something is, or may be, after the making failed, though the run
   * cannot tell it made it: another program could have put it there, or the
   * look at it failed. Nothing is removed there.
   */
  readonly unconfirmed?: true
}

/** How the writing ended, and what it left beside the target, for the caller to tell. */
export interface Written {
  readonly outcome: Result.Result<void, PathTaken | KeyNotWritten | KeyNotChecked>
  readonly left: Leftover | undefined
  /**
   * Where the file is linked, or was to be, as the lookup reached its folder,
   * once the link is tried: the path the key is at when the writing succeeded,
   * and the place a link that found it taken was refused at.
   */
  readonly at?: string
}

/**
 * What `left` holds, in words for a line of its own, so that what `xrio`'s
 * output cuts from the line before it, as a system's reason cut from a `?`
 * after what reads as a URL's scheme, never takes it: told after the line
 * of how the writing ended, or alone, for a run interrupted, or ended by a
 * defect, before its link's step ended. The folder, which the writing made,
 * is a path `xrio` holds (`heldPath`), written whole on Windows as
 * `heldPath` says, on `platform`, this process's by default. `undefined`
 * when nothing is left.
 */
export const leftWords = (
  left: Leftover | undefined,
  platform: NodeJS.Platform = process.platform
): OwnLine | undefined => {
  if (left === undefined) return undefined
  // The file in the folder, joined as the system joins a path, so that a Windows path keeps its backslashes alone.
  const file = heldPath(platform === "win32" ? win32.join(left.folder, "key") : `${left.folder}/key`, platform)
  return left.unconfirmed
    ? [
      "something is, or may be, at ",
      heldPath(left.folder, platform),
      ", where xrio key new tried to make a folder of its own: remove it if it is an empty folder you did not make"
    ]
    : left.file === undefined
    ? ["an empty folder is left in ", heldPath(left.folder, platform), ": remove it"]
    : left.file === "the key"
    ? ["a copy of the new key is left in ", file, ": remove it and its folder"]
    : left.file === "part of the key"
    ? ["a file that may hold part of the new key is left in ", file, ": remove it and its folder"]
    : ["an empty file is left in ", file, ": remove it and its folder"]
}

/** The file the key is first written to, in the folder of the run's own `own`, named as the system names paths. */
const stagedIn = (own: string) => onWindows ? win32.join(own, "key") : `${own}/key`

/** `message` as a line of `xrio`'s on standard error, told when it can be: standard error refusing it changes nothing. */
const tell = (message: OwnLine) => warn(message).pipe(Effect.catchTag("Exit", () => Effect.void))

/**
 * A step of the path's rule that could not be taken (`FolderLookup`), as
 * the writing's failure: with the rule's own reason, or the system's, in
 * the words of a step that looks a path up.
 */
const keyNotWrittenFor = (error: PathRefused | LookupFailed) =>
  new KeyNotWritten({ reason: error._tag === "PathRefused" ? error.reason : reasonOf(error.code, "look") })

/** The working directory, from which a relative path starts, as the file system names it (`workingDirectory`). */
const ownWorkingDirectory = (files: Files) =>
  workingDirectory(files).pipe(
    Effect.catchTags({
      LookupFailed: (error) => Effect.fail(keyNotWrittenFor(error)),
      WorkingDirectoryNotNamed: () =>
        Effect.fail(
          new KeyNotWritten({
            reason:
              "the working directory's name, as the runtime gives it, does not lead to it: give the file's path whole"
          })
        )
    })
  )

/**
 * On Linux and macOS, the folder the file is made, linked and removed in:
 * `target`'s, `absolute` being `target` from the working directory, as the
 * file system looks it up (`lookUp`), every link on the way followed, and
 * refused where another user could change a name on the way, or where the
 * folder the file system reaches by the path as given is another
 * (`reaches`), as `writeKeyToNewFile` says.
 */
const folderByLookup = Effect.fn("KeyCommand.folderByLookup")(function*(
  target: string,
  absolute: string,
  files: Files
) {
  const lookedUp = yield* lookUp(dirname(absolute), files, "a secret").pipe(Effect.mapError(keyNotWrittenFor))
  if ("shared" in lookedUp) {
    return yield* new KeyNotWritten({
      reason: sharedReason(lookedUp, ownFolderAdvice)
    })
  }
  // The folder the lookup reached, which it checked, every link on the way followed: the file is made, linked and
  // removed there, whatever a link on the way leads to later.
  const folder = lookedUp.reached
  // The folder the lookup reached is compared with the one the file system reaches by the path as given, a
  // relative one from the folder the process is in, and refused where the two differ or the file system reaches
  // none. They differ where a link's text is not where it leads, as one of /proc's, or where a name on the path,
  // the working directory's among them, changes as the command runs.
  const byLookup = yield* attempt("look", () => files.lstat(folder))
  if (!(yield* reaches(`${dirname(target)}/.`, byLookup, files).pipe(Effect.mapError(keyNotWrittenFor)))) {
    return yield* new KeyNotWritten({
      reason: "the file system follows its path to another folder than its links' text names, or to none, as a link of "
        + "/proc's or a name changed as it ran can: give the path without links, and run xrio key new again"
    })
  }
  return folder
})

/** The writing refused for `reason`, in words. */
const refused = (reason: string) => new KeyNotWritten({ reason })

/** An owner and an access list that could not be read at `path`, as the writing's failure. */
const unreadAt = (path: string) => (error: AccessList.AccessListUnavailable) =>
  new KeyNotWritten({ reason: `${path}: its owner and access list could not be read: ${error.reason}` })

/** Why a path that ends with a separator is refused. */
const namesAFolder = "its path names a folder: name a file"

/** A path in Windows' extended or device form, `\\?\` or `\\.\`, with either separator. */
const extendedForm = /^[\\/]{2}[?.][\\/]/u

/**
 * On Windows, where the file at `target`, the path as given, is to be put,
 * and the folder it is made, linked and removed in, judged before anything
 * is looked up at either, or why not:
 * - a path in the extended or device form, `\\?\` or `\\.\`, is refused:
 *   Windows reads such a path as written, where Node reads it otherwise and
 *   resolving it would change what it names;
 * - one that ends with a separator names a folder, and is refused;
 * - the path is resolved as Windows resolves an ordinary path, from the
 *   working directory `files` gives, `..` by its text;
 * - a drive's or a share's root alone, as `\\server\share`, names no file,
 *   and is refused;
 * - the whole path, the file's own name among it, is held to how Windows
 *   reads it and Node opens it (`Storage.windowsProblemOf`), so that a
 *   device's or a pipe's name, and a volume's, is refused before anything
 *   opens it, and so is a file's name that ends in a period or a space,
 *   which Windows drops and Node keeps;
 * - a folder on the way whose name ends in a period or a space is refused
 *   (`AccessList.readAsAnotherName`): within a longer path Windows keeps
 *   that end, and where the folder's own path ends there it drops it, so
 *   that the walk would judge another folder than the one written in;
 * - and its folder, with each folder above it, is judged (`folderOnWindows`).
 */
const placeOnWindows = Effect.fn("KeyCommand.placeOnWindows")(function*(target: string, files: Files) {
  if (extendedForm.test(target)) {
    return yield* refused(
      "its path is in Windows' extended or device form, which xrio key new does not take, since Windows reads it as "
        + "written and Node otherwise: name the file by its ordinary path"
    )
  }
  if (target.endsWith("/") || target.endsWith("\\")) return yield* refused(namesAFolder)
  const resolved = win32.resolve(files.cwd(), target)
  // A drive's or a share's root alone, as a share named without a separator after it: no file's name is in it.
  if (rootKey(resolved) === rootKey(rootOf(resolved))) {
    return yield* refused("its path names a drive's or a share's root: name a file")
  }
  const problem = yield* Storage.windowsProblemOf(resolved)
  if (problem !== undefined) return yield* refused(`${resolved}: ${problem}`)
  // A folder on the way whose name ends in a period or a space: Windows keeps that end within a longer path and drops
  // it where the folder's own path ends there, so the walk below would judge another folder than the one written in.
  const dropped = resolved.slice(rootOf(resolved).length).split(win32.sep).find(AccessList.readAsAnotherName)
  if (dropped !== undefined) {
    return yield* refused(
      `its part ${JSON.stringify(dropped)} ends in a period or a space, which Windows drops where the part ends a `
        + "path, so that a folder on the way could not be read as itself: name it without that end"
    )
  }
  const folder = yield* folderOnWindows(win32.dirname(resolved))
  return { folder, placedAt: win32.join(folder, win32.basename(resolved)) }
})

/**
 * On Windows, the folder `folder`, a full path as Windows resolves it, held
 * already to how Windows reads it (`placeOnWindows`), as one the key's file
 * may be made, linked and removed in, or why it may not be. Windows keeps no
 * mode bits, so, as `xrio skill install` judges the folders it writes in,
 * every folder from the root of its drive or share down
 * to it is read from one handle on it, not following it, on the worker that
 * keeps a stop from waiting on a file system that stalls
 * (`WindowsEntryCalls.Calls`), and refused when it is a link or a junction,
 * which is not followed; when its owner is another account than this user,
 * the system and the administrators, or TrustedInstaller, which owns a
 * drive's root (`AccessList.wayOwnerProblemOf`); and when its access list
 * lets another account write in it, rename or delete it or what it holds,
 * or change its list or its owner (`AccessList.changeListProblem`), so that
 * no other account can put an entry in the place of one the writing makes.
 * Which groups this user is in is not read, so such a grant to any group but
 * the administrators refuses the folder. It is refused, too, where the file
 * system resolves it on another drive or share than the one it names, as
 * through a drive letter `subst` gives a folder: whoever may change a folder
 * above that one may change where the letter leads.
 */
const folderOnWindows = Effect.fn("KeyCommand.folderOnWindows")(function*(folder: string) {
  const user = yield* AccessList.user.pipe(Effect.mapError(unreadAt(folder)))
  const calls = yield* WindowsEntryCalls.Calls
  for (const each of foldersDownTo(folder)) {
    const read = yield* calls.read(each).pipe(Effect.mapError(unreadAt(each)))
    if (read === undefined) return yield* refused(reasonOf("ENOENT", "look"))
    if (read.reparsePoint) {
      return yield* refused(
        `${each} is a link or a junction, which xrio key new does not follow on Windows: give the path without links `
          + "or junctions"
      )
    }
    if (read.kind !== "Folder") return yield* refused(reasonOf("ENOTDIR", "look"))
    const why = AccessList.changeListProblem(read.list, user, "Above") ?? AccessList.wayOwnerProblemOf(read.owner, user)
    if (why !== undefined) return yield* refused(`${each}: ${why}: ${ownFolderAdvice}`)
  }
  // A drive letter that stands for a folder, or names a share, resolves on another drive or share.
  const real = yield* attempt("look", () => realpath(folder))
  if (rootKey(rootOf(real)) !== rootKey(rootOf(folder))) {
    return yield* refused(
      `its drive stands for ${real}, as a drive subst gives a folder or one that names a share does, and whoever may `
        + "change a folder or a junction on the way to that one may change where it leads: name the folder by its own "
        + "path"
    )
  }
  return folder
})

/** How many names `ownFolderOnWindows` tries for the folder of a run's own before it gives up. */
const ownFolderTries = 8

/**
 * On Windows, a new folder of the run's own in `folder`, `.xrio-` and twelve
 * hexadecimal digits, made private to this account in the one call that
 * makes it (`AccessList.makePrivateFolder`), on the worker
 * (`WindowsEntryCalls.Calls`), so that the file made in it takes the private
 * list it passes on from its making. A name at which something is already,
 * or which the making finds taken, is not used, and another tried. Where the
 * making fails, nothing is removed: the making can fail once the folder is
 * there, as when marking its list fails, so the name, at which nothing was
 * before, is looked at again, and what is there is given to `left`, for the
 * caller to name on a line of its own.
 */
const ownFolderOnWindows = Effect.fn("KeyCommand.ownFolderOnWindows")(
  function*(folder: string, files: Files, left: (own: string) => void) {
    const calls = yield* WindowsEntryCalls.Calls
    /** Whether something is at `path`, a failed look taken for something there. */
    const isThere = (path: string) =>
      Effect.promise(() => files.lstat(path).then(() => true, (cause) => !SystemErrors.isMissing(cause)))
    for (let tried = 0; tried < ownFolderTries; tried++) {
      const own = win32.join(folder, scratchName("xrio"))
      if (yield* isThere(own)) continue
      const made = yield* calls.makePrivateFolder(own).pipe(
        Effect.catch((error) =>
          Effect.flatMap(isThere(own), (there) => {
            if (there) left(own)
            return new KeyNotWritten({
              reason: `a folder of its own could not be made private beside it: ${error.reason}`
            })
          })
        )
      )
      if (made) return own
    }
    return yield* new KeyNotWritten({
      reason: "a folder of its own could not be made beside it: each name tried was taken"
    })
  }
)

/**
 * On Windows, fails unless the folder of the run's own at `own`, with the
 * one file made in it, is private to this account, by the one judgment
 * `AccessList.requirePrivate` makes (`AccessList.privateFolderProblem`): its
 * own list in the one private form, and each entry within it holding exactly
 * the list the folder passes on, with one name and no link, each read by
 * `WindowsEntryCalls.readEntry`. The refusal leaves out the ways on that
 * `requirePrivate` gives for a folder a user made, since this one is the
 * run's own. No other account may change a folder on the way
 * (`folderOnWindows`), so the entry judged by its path is the one the key is
 * written to.
 */
const requireOwnPrivate = Effect.fn("KeyCommand.requireOwnPrivate")(function*(own: string) {
  const found = yield* AccessList.privateFolderProblem(own, undefined, WindowsEntryCalls.readEntry).pipe(
    Effect.mapError(unreadAt(own))
  )
  return found === undefined
    ? undefined
    : yield* new KeyNotWritten({ reason: `its file, as made, is not private to this account: ${found.problem}` })
})

/**
 * Writes `key`, and a line break, to a new file at `target`, the path as the
 * caller gave it, relative to the working directory, so that `..` in it
 * means what the file system makes of it, through `files`, and gives how it
 * ended and what it left (`Written`), for the caller to tell: it fails with
 * nothing, but for a defect.
 *
 * On Linux and macOS, nothing at `target`, a symbolic link included, which
 * is not followed, is the first check, so that a path that is taken is
 * refused as taken even in a folder this user may not write in, and a path
 * the file system refuses to look up, as through a folder this user may not
 * look in, is refused as it refuses it; on Windows the path and its folders
 * are judged first, as below, and then nothing must be at it. The key is
 * then written to a file in a folder of this run's own, made beside the
 * target. On Linux and macOS that folder is `.xrio-<six characters>`, set to
 * `0700`, as a umask can leave it with less, so that only this user can
 * reach it and no other user can put an entry in the file's place between
 * the steps; on Windows it is `.xrio-` and twelve hexadecimal digits, made
 * private by its access list from the call that makes it. The file is:
 * - created only if nothing is there;
 * - on Linux and macOS, set to mode `0600` through its handle, as a umask
 *   can leave a file created `0600` with less, and its mode read through the
 *   same handle to be exactly `0600`, before any byte of the key is written,
 *   so that a file system that leaves it otherwise is refused with nothing
 *   of the key in it; on Windows, judged private with its folder, as below,
 *   before any byte of the key is written;
 * - written whole, synced and closed, a failed close refusing it too, since
 *   it can mean a write that did not reach the disk;
 * - linked to `target`, which fails if anything is there by then, and whose
 *   entry is then checked to be that file, the two steps together, past an
 *   interruption.
 * So the key appears whole, and no file is replaced. The file and its folder
 * are each acquired in a step nothing interrupts, and so removed on every
 * exit the process sees, interrupted included. What stays is given as left,
 * its file with how much of the key it holds, and where the file was
 * linked. It tells nothing itself: `xrio key new` runs it so that what the
 * run did is told after an interruption or a defect too (`newKeyIn`).
 *
 * The target's folder is looked up as the file system looks a path up
 * (`lookUp`), every link on the way followed, and a path through a folder
 * another user may change the entries of, a link's own folder included, is
 * refused before anything is made: there that user could rename the folder
 * of this run's own, or one above it, or change where a link leads,
 * between the steps. The folder of this run's own is made, and the file
 * linked, in the folder the lookup reached, under the target's last name.
 * A folder its group may write in, without the sticky bit, is refused
 * too, whoever is in the group, and so is a link another user owns, who may
 * change where it leads. The folder the file system reaches by the path
 * must be the one the lookup reached. A target that ends with a slash names
 * a folder, and is refused.
 *
 * On Windows, which keeps no mode bits, the path and its folders are judged
 * before anything is looked up at it (`placeOnWindows`): a path in Windows'
 * extended or device form is refused; one that ends with a backslash names
 * a folder too; the path is resolved as Windows resolves it, and held to how
 * Windows reads it and Node opens it, a part that ends in a period or a
 * space refused among what it refuses; and its folder is judged by the
 * access lists and owners of every folder from its drive's root down
 * (`folderOnWindows`), a link or a junction on the way refused, not
 * followed. The folder of this run's own is made private
 * to this account in the call that makes it (`ownFolderOnWindows`), and the
 * file made in it takes the private list it passes on, as the Engine's own
 * key file takes its state directory's. In place of the mode's check, that
 * folder and the file are judged private, as `AccessList.requirePrivate`
 * judges a folder, before any byte of the key is written
 * (`requireOwnPrivate`). The file keeps its list once linked, as a list is
 * the file's and not its name's.
 *
 * What it holds to, against another user of the machine who is not root, or
 * on Windows another account that is not an administrator: the key goes only
 * to a new file this user owns, of mode `0600`, or on Windows kept to this
 * account and the system by its access list, nothing there replaced; and a
 * path on which that user could choose where the file lands, or read it, is
 * refused. So name the key's file in a folder only you can change.
 *
 * Its limits, which it does not hold to: a change to the path while it
 * runs, made by this same user or by root, who can read the key anyway; a
 * race that needs leave to write in a folder the checks refuse, since the
 * refusal is what closes it; how a file system reads a name beyond its
 * bytes, as by folding case, normalizing Unicode, refusing a name it cannot
 * store, or a network file system's own rules; an ACL that gives another
 * user more, as a folder's inheritable entries on macOS do, which is not
 * seen. And a target whose path, as the lookup resolves it, is within
 * a few bytes of the system's longest has a staged path too long; and a
 * kill or a power loss before the removal leaves the folder and its file
 * there.
 */
export const writeKeyToNewFile = (target: string, key: Redacted.Redacted, files: Files = nodeFiles) =>
  // What the run has done, made for each run.
  Effect.suspend(() => write(target, key, files, keptOfNone()))

/**
 * What a run has done, as its steps find it, for its caller to tell once an
 * interruption or a defect ends it (`newKeyIn`): what stays, as its
 * releases find it; how it ended, once the link's step or the writing as a
 * whole has; and where the file is linked, or was to be, once the link is
 * tried.
 */
interface Kept {
  left: Leftover | undefined
  outcome: Written["outcome"] | undefined
  at: string | undefined
}

/** A new run's `Kept`: nothing done. */
const keptOfNone = (): Kept => ({ left: undefined, outcome: undefined, at: undefined })

const write = Effect.fn("KeyCommand.writeKeyToNewFile")(
  function*(target: string, key: Redacted.Redacted, files: Files, kept: Kept) {
    let progress: "none of the key" | "part of the key" | "the key" = "none of the key"
    const writing = Effect.scoped(Effect.gen(function*() {
      if (target === "") return yield* new KeyNotWritten({ reason: "its path is empty: name a file" })
      // On Windows the whole path, and each folder on the way, is judged before anything is looked up at it, so that
      // nothing is looked up through a junction or at a device's name (`placeOnWindows`).
      const onWindowsAt = onWindows ? yield* placeOnWindows(target, files) : undefined
      // From the working directory for a relative path, once, for the lookup, which reads the path from that folder.
      // The first check and the check of where the file system leads read a relative path as given, from the folder
      // the process is in, so that a working directory renamed as the command runs is refused, not told as another
      // folder's file.
      const absolute = onWindowsAt?.placedAt
        ?? (isAbsolute(target) ? target : `${yield* ownWorkingDirectory(files)}/${target}`)
      // Nothing there, or a path the file system refuses to look up, refused as it refuses it.
      const taken = yield* Effect.tryPromise({
        try: () =>
          files.lstat(onWindowsAt?.placedAt ?? target).then(
            () => true,
            (cause) => SystemErrors.isMissing(cause) ? false : Promise.reject(cause)
          ),
        catch: (cause) => new KeyNotWritten({ reason: systemReason(cause, "look") })
      })
      if (taken) return yield* new PathTaken()
      if (target.endsWith("/")) return yield* new KeyNotWritten({ reason: namesAFolder })
      // The folder the file is made, linked and removed in, whatever a link on the way leads to later.
      const folder = onWindowsAt?.folder ?? (yield* folderByLookup(target, absolute, files))
      const placedAt = onWindowsAt?.placedAt ?? `${folder === "/" ? "" : folder}/${basename(absolute)}`
      const own = yield* Effect.acquireRelease(
        onWindows
          ? ownFolderOnWindows(folder, files, (stayed) => {
            // Told on a line of its own: whatever is at the name now, which the run cannot tell it made.
            kept.left = { folder: stayed, file: undefined, unconfirmed: true }
          })
          : attempt("open", () => files.mkdtemp(`${folder === "/" ? "" : folder}/.xrio-`)),
        (made) =>
          Effect.flatMap(stays(() => files.rmdir(made)), (stayed) =>
            Effect.sync(() => {
              // A folder that stays with its file in it is told with the file.
              if (stayed) kept.left = { folder: made, file: kept.left?.file }
            }))
      )
      // Its owner's alone, `0700`, as a umask can leave a folder made `0700` with less, as one this user cannot write in.
      // On Windows it is private from the call that made it.
      if (!onWindows) yield* attempt("mode", () => files.chmod(own, 0o700))
      const staged = stagedIn(own)
      const { closed, handle } = yield* Effect.acquireRelease(
        Effect.map(
          attempt(
            "open",
            () => files.open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, Storage.privateFile)
          ),
          (made) => ({ handle: made, closed: { done: false } })
        ),
        (acquired) =>
          Effect.andThen(
            acquired.closed.done ? Effect.void : Effect.ignore(attempt("close", () => acquired.handle.close())),
            Effect.flatMap(stays(() => files.unlink(staged)), (stayed) =>
              Effect.sync(() => {
                if (stayed) kept.left = { folder: own, file: progress }
              }))
          )
      )
      if (!onWindows) yield* attempt("mode", () => handle.chmod(Storage.privateFile))
      const opened = yield* attempt("mode", () => handle.stat({ bigint: true }))
      if (onWindows) {
        yield* requireOwnPrivate(own)
      } else {
        // Every bit of the mode, the set-user-ID, set-group-ID and sticky ones among them, so that the mode is
        // exactly 0600.
        const mode = Number(opened.mode & 0o7777n)
        if (mode !== Storage.privateFile) {
          return yield* new KeyNotWritten({
            reason: `its file system leaves it mode ${mode.toString(8).padStart(4, "0")}, not 0600`
          })
        }
      }
      progress = "part of the key"
      yield* attempt("write", () => handle.writeFile(`${Redacted.value(key)}\n`))
      progress = "the key"
      yield* attempt("write", () => handle.sync())
      // Closed before it is linked, and once: a close that fails can mean a write that did not reach the disk.
      closed.done = true
      yield* attempt("close", () => handle.close())
      return yield* Effect.uninterruptible(
        Effect.gen(function*() {
          // Where the file is linked, kept before the link, so that every line from here names it.
          kept.at = placedAt
          yield* Effect.tryPromise({
            try: () => files.link(staged, placedAt),
            catch: (cause) =>
              SystemErrors.isThereAlready(cause)
                ? new PathTaken()
                : new KeyNotWritten({ reason: systemReason(cause, "link") })
          })
          const placed = yield* Effect.tryPromise({
            try: () => files.lstat(placedAt),
            catch: (cause) => {
              const code = SystemErrors.codeOf(cause)
              return new KeyNotChecked({ reason: `it could not be read back${code === undefined ? "" : ` (${code})`}` })
            }
          })
          return yield* sameEntry(placed, opened)
            ? Effect.void
            : new KeyNotChecked({ reason: "what is there is not the file the key was written to" })
        }).pipe(
          // Kept in the same step as the link: an interruption that takes effect once the step ends finds it there.
          Effect.result,
          Effect.tap((linked) =>
            Effect.sync(() => {
              kept.outcome = linked
            })
          ),
          Effect.flatMap(Effect.fromResult)
        )
      )
    }))
    // A defect or an interruption passes as it came, its cause whole. An interruption during the cleanup takes
    // effect once the cleanup ends, and the caller then tells what stays.
    const outcome = Result.map(yield* Effect.result(writing), () => undefined)
    kept.outcome = outcome
    return { outcome, left: kept.left, ...(kept.at === undefined ? {} : { at: kept.at }) } satisfies Written
  }
)

/**
 * The line that tells how the writing to `file`, the path as given, ended,
 * and the code `xrio` ends with (`newKey`), from what it gives (`Written`):
 * a key written, a place taken, and a file that may not hold the key named
 * as `shown`, where the file is linked once the lookup reached its folder;
 * a key not written named as given, since nothing was put anywhere; and
 * what the writing left beside it, as a line of its own (`leftWords`), none
 * when nothing stays. The file, as given or as linked, is a path `xrio`
 * holds (`heldPath`): on Windows, one from a drive's root that can hold no
 * URL's secrets is written whole, past both the cleaning of a URL's secrets
 * and the arguments' cut, though the user gave it on the command line,
 * since it is the file they asked to write, and they need it whole to find
 * what was or was not written; any other is cleaned with its line, as
 * before. A reason is cleaned as a
 * text, by itself when the path is written whole, so a path inside it may
 * still be cut.
 */
export const reportOf = (
  written: Written,
  file: string,
  shown: string
): { readonly message: OwnLine; readonly leftLine: OwnLine | undefined; readonly code: number } => {
  const leftLine = leftWords(written.left)
  const { outcome } = written
  if (Result.isSuccess(outcome)) {
    return leftLine === undefined
      ? {
        message: ["a new key is in ", heldPath(shown), `, ${keptPrivate}; it is written nowhere else`],
        leftLine,
        code: 0
      }
      : { message: ["a new key is in ", heldPath(shown), `, ${keptPrivate}`], leftLine, code: exitCodes.internal }
  }
  const error = outcome.failure
  switch (error._tag) {
    case "PathTaken":
      return {
        message: [heldPath(shown), " is taken: xrio key new writes a new file only, and changed nothing there"],
        leftLine,
        code: leftLine === undefined ? usageError : exitCodes.internal
      }
    case "KeyNotWritten":
      return {
        message: ["no key written to ", heldPath(file), `: ${error.reason}; nothing is put there`],
        leftLine,
        code: exitCodes.internal
      }
    default:
      return {
        message: [heldPath(shown), ` may not hold the new key: ${error.reason}; remove it, and run xrio key new again`],
        leftLine,
        code: exitCodes.internal
      }
  }
}

/**
 * `xrio key new`'s writing of a new key to `file`, as `writeKeyToNewFile`
 * writes one, through `KeyFiles`, told in its lines, with the code it ends
 * with (`reportOf`). The writing runs as it would alone, an interruption
 * taking effect at its next step that can be interrupted, and its own steps
 * that must end once begun ending first. Its lines are told whatever ends
 * the run, here alone, in a step nothing interrupts, after which an
 * interruption ends the run as interrupted:
 * - once the writing has ended, or its link's step has, the line of how it
 *   ended, naming the file where it was linked, as the lookup reached its
 *   folder, then the line of what stays, if anything does;
 * - before that, the line of what stays, if anything does.
 */
export const newKeyIn = Effect.fn("xrio.key.new")(function*(file: string) {
  // No path names no file: refused as a command line that cannot be used, with nothing looked up.
  if (file === "") {
    yield* tell("xrio key new needs the path of the file to write the key to: name a file")
    return yield* new XrioExit({ code: usageError })
  }
  const files = yield* KeyFiles
  const kept = keptOfNone()
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      // How the writing ends is read from `kept`, not from what it gives: an interruption can take effect after its
      // last step, before what it gives comes back here.
      const ended = yield* Effect.exit(restore(write(file, makeEngineKey(), files, kept)))
      const { at, left, outcome } = kept
      if (outcome === undefined) {
        const leftLine = leftWords(left)
        if (leftLine !== undefined) yield* tell(leftLine)
        return yield* ended
      }
      // Where it went, so that a relative path, or one through a link, reads so.
      const report = reportOf({ outcome, left }, file, at ?? file)
      yield* tell(report.message)
      if (report.leftLine !== undefined) yield* tell(report.leftLine)
      const { code } = report
      if (Exit.isFailure(ended)) return yield* ended
      return code === 0 ? undefined : yield* new XrioExit({ code })
    })
  )
})

/**
 * `xrio key new <file>`: makes a new Engine's key (`makeEngineKey`) for an
 * Engine's clients, a server's among them, and writes it to `<file>`, a new
 * file of mode `0600`, or on Windows kept to this account and the system by
 * its access list (`newKeyIn`). It writes nothing of the key
 * anywhere else: not to standard output, which is for content and has none
 * here, not in its lines on standard error, which name the file, and not in
 * a log line, so that the file is the one place it is. Its lines are told
 * when they can be: standard error refusing them changes neither the file
 * nor the code. It ends with:
 * - 0 once the key is written, and nothing is left beside it;
 * - 2 for a path that is taken, a symbolic link included, with nothing
 *   changed there, so that no key is replaced unread, and for an empty
 *   path, which names no file, though on Windows a path whose folders are
 *   refused ends with 1 before the path is looked up;
 * - 1 when the file cannot be written, or kept to its owner, with nothing
 *   put at the path; when what was linked into place cannot be found to be
 *   the new key; or whenever anything the writing made is left beside it, a
 *   file or a folder, which a line of its own names.
 */
const newKey = Command.make(
  "new",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription(
        "The file to write the new key to: a new one, of mode 0600, or on Windows kept to this account and the system "
          + "by its access list"
      )
    )
  },
  ({ file }) => newKeyIn(file)
).pipe(
  Command.withDescription(
    "Make a new key for an Engine's clients and write it to a new file kept from other users: of mode 0600, or on "
      + "Windows kept to this account and the system by its access list; the key is shown nowhere else"
  )
)

/** `xrio key`: the keys an Engine's clients send. */
export const keyCommand = Command.make("key").pipe(
  Command.withDescription("Make a key for an Engine's clients"),
  Command.withSubcommands([newKey])
)
