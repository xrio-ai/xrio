// SPDX-License-Identifier: AGPL-3.0-only
import { makeEngineKey } from "@xrio/contract"
import { Storage } from "@xrio/engine"
import { Context, Effect, Exit, Redacted, Result, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { type BigIntStats, constants } from "node:fs"
import { chmod, link, lstat, mkdtemp, open, readlink, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute } from "node:path"
import { Exit as XrioExit, exitCodes, usageError } from "./ExitCode.ts"
import { warn } from "./Output.ts"
import { sameEntry } from "./PrivateFile.ts"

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

/** The system's error code of `cause`, a failure of a file system call, when it has one. */
const codeOf = (cause: unknown) =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined

/**
 * Why the system refused a step of the writing, in words, with its error
 * code where there are none for it, and never the runtime's message, which
 * repeats the path.
 */
const systemReason = (cause: unknown, step: Step): string => {
  const code = codeOf(cause)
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
export interface Files {
  readonly lstat: (path: string) => Promise<BigIntStats>
  /** Where a symbolic link leads, as the bytes the link holds. */
  readonly readlink: (path: string) => Promise<Uint8Array>
  /** The working directory, from which a relative path starts. */
  readonly cwd: () => string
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
  Effect.tryPromise({ try: effect, catch: (cause) => ({ code: codeOf(cause) }) }).pipe(
    Effect.as(false),
    Effect.catch(({ code }) => Effect.succeed(code !== "ENOENT"))
  )

/**
 * What the writing left beside the target: the folder of its own, and the
 * file in it when that stays too, with how much of the key the file holds.
 */
export interface Leftover {
  readonly folder: string
  readonly file: "the key" | "part of the key" | "none of the key" | undefined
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
 * output cuts from a line that names the target, as from a `?` after what
 * reads as a URL's scheme to the line's end, never takes it: told after the
 * line of how the writing ended, or alone, for a run interrupted, or ended
 * by a defect, before its link's step ended. `undefined` when nothing is
 * left.
 */
export const leftWords = (left: Leftover | undefined): string | undefined =>
  left === undefined
    ? undefined
    : left.file === undefined
    ? `an empty folder is left in ${left.folder}: remove it`
    : left.file === "the key"
    ? `a copy of the new key is left in ${left.folder}/key: remove it and its folder`
    : left.file === "part of the key"
    ? `a file that may hold part of the new key is left in ${left.folder}/key: remove it and its folder`
    : `an empty file is left in ${left.folder}/key: remove it and its folder`

/** `message` as a line of `xrio`'s on standard error, told when it can be: standard error refusing it changes nothing. */
const tell = (message: string) => warn(message).pipe(Effect.catchTag("Exit", () => Effect.void))

/** Who besides this user and root could change a name on a path: who `lookUp` refuses it for. */
type Changer = "anyone" | "its group" | "its owner" | "the link's owner"

/** A name on a path that `who` could change, as `lookUp` gives it. */
interface Shared {
  readonly shared: string
  readonly who: Changer
}

/** How many symbolic links a path's lookup follows before it gives up, as Linux's does (`ELOOP`). */
const mostLinks = 40

/** The names of `path`, one per folder on the way, without the empty ones and `.`, which name no step. */
const namesOf = (path: string) => path.split("/").filter((name) => name !== "" && name !== ".")

/**
 * Where `folder` leads, followed as the file system looks a path up, from
 * the root, a name at a time: a symbolic link is read, and its path
 * followed in its place, from the root for one that starts there and from
 * the link's own folder otherwise, and `..` is the parent of the folder the
 * lookup has reached, so that a path through a link followed by `..` leads
 * where the file system takes it. `folder` is an absolute path, and a
 * link's target is read as its bytes, as the kernel reads them. It gives
 * the folder reached, every link on the way followed, or, as `shared`, the
 * first name the lookup goes through that another user could change: a
 * folder, a link's own folder included, that lets another user change its
 * entries, and so rename what the writing makes in it, or a folder or a
 * link on the way to it, being one its group or any user may write in
 * without the sticky bit, or one owned by a user who is neither this one
 * nor root, who may always do so; or a link owned by such a user, who may
 * change where it leads, even in a sticky folder. A folder its group may
 * write in is refused whoever is in the group, since the command cannot
 * tell, and so is one a Linux ACL lets another user write in, which shows
 * in its group's bits. On a system with no users' ids, only the rule of the
 * write bits is read.
 */
const lookUp = Effect.fn("KeyCommand.lookUp")(function*(
  folder: string,
  files: Files
): Effect.fn.Return<Shared | { readonly reached: string }, KeyNotWritten> {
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
  const root = othersMayChange(yield* attempt("look", () => files.lstat("/")))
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
    const info = yield* attempt("look", () => files.lstat(next))
    if (info.isSymbolicLink()) {
      if (ownedByAnother(info)) return { shared: next, who: "the link's owner" }
      links += 1
      if (links > mostLinks) {
        return yield* new KeyNotWritten({ reason: "its path goes through too many symbolic links" })
      }
      const bytes = yield* attempt("look", () => files.readlink(next))
      // Read as UTF-8 text, as every path here is, and refused where that would change it, a byte order mark at its
      // start kept as the character it is, so that no other name is followed in its place.
      const to = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => new KeyNotWritten({ reason: "a link on its path leads to a name that is not UTF-8 text" })
      })
      pending.unshift(...namesOf(to))
      if (isAbsolute(to)) at = "/"
      continue
    }
    if (!info.isDirectory()) return yield* new KeyNotWritten({ reason: "a part of its path is not a folder" })
    const who = othersMayChange(info)
    if (who !== undefined) return { shared: next, who }
    at = next
  }
  return { reached: at }
})

/**
 * Why a path through `name` is refused, in words, by who besides this user
 * and root could change it (`lookUp`): its group, which may hold another
 * user, though the command cannot tell, anyone, the folder's owner, or a
 * link's owner, who may change where it leads.
 */
const refusalOf = (name: string, who: Changer) => {
  const advice = "write the key in a folder only you can change"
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
 * (`KeyNotWritten`) with the file system's own reason where it refuses the
 * lookup, as through a folder this user may not look in.
 */
const reaches = (path: string, entry: BigIntStats, files: Files) =>
  Effect.tryPromise({ try: () => files.lstat(path), catch: (cause) => ({ cause }) }).pipe(
    Effect.map((info) => sameEntry(info, entry)),
    Effect.catch(({ cause }) => {
      const code = codeOf(cause)
      return code === "ENOENT" || code === "ENOTDIR"
        ? Effect.succeed(false)
        : Effect.fail(new KeyNotWritten({ reason: systemReason(cause, "look") }))
    })
  )

/**
 * The working directory, from which a relative path starts, as the file
 * system names it: refused (`KeyNotWritten`) when it is gone, or when the
 * name the runtime gives for it does not lead to it, whatever the cause: a
 * name holding bytes that are not UTF-8 text, which the runtime decodes
 * with U+FFFD in their place, or a folder renamed after the runtime first
 * read its name.
 */
const workingDirectory = Effect.fn("KeyCommand.workingDirectory")(function*(files: Files) {
  const named = yield* Effect.try({
    try: () => files.cwd(),
    // A working directory that was removed, which the system can no longer name.
    catch: (cause) => new KeyNotWritten({ reason: systemReason(cause, "look") })
  })
  const here = yield* attempt("look", () => files.lstat("."))
  return (yield* reaches(named, here, files))
    ? named
    : yield* new KeyNotWritten({
      reason: "the working directory's name, as the runtime gives it, does not lead to it: give the file's path whole"
    })
})

/**
 * Writes `key`, and a line break, to a new file at `target`, the path as the
 * caller gave it, relative to the working directory, so that `..` in it
 * means what the file system makes of it, through `files`, and gives how it
 * ended and what it left (`Written`), for the caller to tell: it fails with
 * nothing, but for a defect.
 *
 * Nothing at `target`, a symbolic link included, which is not followed, is
 * the first check, so that a path that is taken is refused as taken even in
 * a folder this user may not write in, and a path the file system refuses
 * to look up, as through a folder this user may not look in, is refused as
 * it refuses it. The key is then written to a file in
 * a folder of this run's own, made beside the target, `.xrio-<six
 * characters>`, and set to `0700`, as a umask can leave it with less, so
 * that only this user can reach it and no other user can put an entry in
 * the file's place between the steps. The file is:
 * - created only if nothing is there;
 * - set to mode `0600` through its handle, as a umask can leave a file
 *   created `0600` with less, and its mode read through the same handle to
 *   be exactly `0600`, before any byte of the key is written, so that a file
 *   system that leaves it otherwise is refused with nothing of the key in it;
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
 * What it holds to, against another user of the machine who is not root:
 * the key goes only to a new file this user owns, of mode `0600`, nothing
 * there replaced; and a path on which that user could choose where the file
 * lands, or read it, is refused. So name the key's file in a folder only
 * you can change.
 *
 * Its limits, which it does not hold to: a change to the path while it
 * runs, made by this same user or by root, who can read the key anyway; a
 * race that needs leave to write in a folder the checks refuse, since the
 * refusal is what closes it; how a file system reads a name beyond its
 * bytes, as by folding case, normalizing Unicode, refusing a name it cannot
 * store, or a network file system's own rules; an ACL that gives another
 * user more, as a folder's inheritable entries on macOS do, which is not
 * seen; and Windows, whose files have no such mode, where the check refuses
 * every file. And a target whose path, as the lookup resolves it, is within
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
      // From the working directory for a relative path, once, for the lookup, which reads the path from that folder.
      // The first check and the check of where the file system leads read a relative path as given, from the folder
      // the process is in, so that a working directory renamed as the command runs is refused, not told as another
      // folder's file.
      const absolute = isAbsolute(target) ? target : `${yield* workingDirectory(files)}/${target}`
      // Nothing there, or a path the file system refuses to look up, refused as it refuses it.
      const taken = yield* Effect.tryPromise({
        try: () =>
          files.lstat(target).then(() => true, (cause) => codeOf(cause) === "ENOENT" ? false : Promise.reject(cause)),
        catch: (cause) => new KeyNotWritten({ reason: systemReason(cause, "look") })
      })
      if (taken) return yield* new PathTaken()
      if (target.endsWith("/")) return yield* new KeyNotWritten({ reason: "its path names a folder: name a file" })
      const lookedUp = yield* lookUp(dirname(absolute), files)
      if ("shared" in lookedUp) {
        return yield* new KeyNotWritten({
          reason: refusalOf(lookedUp.shared, lookedUp.who)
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
      if (!(yield* reaches(`${dirname(target)}/.`, byLookup, files))) {
        return yield* new KeyNotWritten({
          reason:
            "the file system follows its path to another folder than its links' text names, or to none, as a link of "
            + "/proc's or a name changed as it ran can: give the path without links, and run xrio key new again"
        })
      }
      const placedAt = `${folder === "/" ? "" : folder}/${basename(absolute)}`
      const own = yield* Effect.acquireRelease(
        attempt("open", () => files.mkdtemp(`${folder === "/" ? "" : folder}/.xrio-`)),
        (made) =>
          Effect.flatMap(stays(() => files.rmdir(made)), (stayed) =>
            Effect.sync(() => {
              // A folder that stays with its file in it is told with the file.
              if (stayed) kept.left = { folder: made, file: kept.left?.file }
            }))
      )
      // Its owner's alone, `0700`, as a umask can leave a folder made `0700` with less, as one this user cannot write in.
      yield* attempt("mode", () => files.chmod(own, 0o700))
      const staged = `${own}/key`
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
      yield* attempt("mode", () => handle.chmod(Storage.privateFile))
      const opened = yield* attempt("mode", () => handle.stat({ bigint: true }))
      // Every bit of the mode, the set-user-ID, set-group-ID and sticky ones among them, so that the mode is
      // exactly 0600.
      const mode = Number(opened.mode & 0o7777n)
      if (mode !== Storage.privateFile) {
        return yield* new KeyNotWritten({
          reason: `its file system leaves it mode ${mode.toString(8).padStart(4, "0")}, not 0600`
        })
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
              codeOf(cause) === "EEXIST" ? new PathTaken() : new KeyNotWritten({ reason: systemReason(cause, "link") })
          })
          const placed = yield* Effect.tryPromise({
            try: () => files.lstat(placedAt),
            catch: (cause) => {
              const code = codeOf(cause)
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
 * when nothing stays.
 */
export const reportOf = (
  written: Written,
  file: string,
  shown: string
): { readonly message: string; readonly leftLine: string | undefined; readonly code: number } => {
  const leftLine = leftWords(written.left)
  const { outcome } = written
  if (Result.isSuccess(outcome)) {
    return leftLine === undefined
      ? { message: `a new key is in ${shown}, of mode 0600; it is written nowhere else`, leftLine, code: 0 }
      : { message: `a new key is in ${shown}, of mode 0600`, leftLine, code: exitCodes.internal }
  }
  const error = outcome.failure
  switch (error._tag) {
    case "PathTaken":
      return {
        message: `${shown} is taken: xrio key new writes a new file only, and changed nothing there`,
        leftLine,
        code: leftLine === undefined ? usageError : exitCodes.internal
      }
    case "KeyNotWritten":
      return {
        message: `no key written to ${file}: ${error.reason}; nothing is put there`,
        leftLine,
        code: exitCodes.internal
      }
    default:
      return {
        message: `${shown} may not hold the new key: ${error.reason}; remove it, and run xrio key new again`,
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
 * file of mode `0600` (`newKeyIn`). It writes nothing of the key
 * anywhere else: not to standard output, which is for content and has none
 * here, not in its lines on standard error, which name the file, and not in
 * a log line, so that the file is the one place it is. Its lines are told
 * when they can be: standard error refusing them changes neither the file
 * nor the code. It ends with:
 * - 0 once the key is written, and nothing is left beside it;
 * - 2 for a path that is taken, a symbolic link included, with nothing
 *   changed there, so that no key is replaced unread, and for an empty
 *   path, which names no file;
 * - 1 when the file cannot be written, or kept to its owner, with nothing
 *   put at the path; when what was linked into place cannot be found to be
 *   the new key; or whenever anything the writing made is left beside it, a
 *   file or a folder, which a line of its own names.
 */
const newKey = Command.make(
  "new",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("The file to write the new key to: a new one, of mode 0600")
    )
  },
  ({ file }) => newKeyIn(file)
).pipe(
  Command.withDescription(
    "Make a new key for an Engine's clients and write it to a new file of mode 0600; the key is shown nowhere else"
  )
)

/** `xrio key`: the keys an Engine's clients send. */
export const keyCommand = Command.make("key").pipe(
  Command.withDescription("Make a key for an Engine's clients"),
  Command.withSubcommands([newKey])
)
