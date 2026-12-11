// SPDX-License-Identifier: AGPL-3.0-only
import { Storage, SystemErrors } from "@xrio-dev/engine"
import { Context, Effect, Exit, Redacted, Result, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { type BigIntStats, constants } from "node:fs"
import { chmod, link, lstat, mkdtemp, open, readlink, rmdir, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, win32 } from "node:path"
import { makeEngineKey } from "xrio-contract"
import { Exit as XrioExit, exitCodes, usageError } from "./ExitCode.ts"
import {
  lookUp,
  type LookupFailed,
  type Lookups,
  type PathRefused,
  reaches,
  sharedReason,
  workingDirectory
} from "./FolderLookup.ts"
import { heldPath, type OwnLine, warn } from "./Output.ts"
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
  return left.file === undefined
    ? ["an empty folder is left in ", heldPath(left.folder, platform), ": remove it"]
    : left.file === "the key"
    ? ["a copy of the new key is left in ", file, ": remove it and its folder"]
    : left.file === "part of the key"
    ? ["a file that may hold part of the new key is left in ", file, ": remove it and its folder"]
    : ["an empty file is left in ", file, ": remove it and its folder"]
}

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
      const absolute = isAbsolute(target) ? target : `${yield* ownWorkingDirectory(files)}/${target}`
      // Nothing there, or a path the file system refuses to look up, refused as it refuses it.
      const taken = yield* Effect.tryPromise({
        try: () =>
          files.lstat(target).then(
            () => true,
            (cause) => SystemErrors.isMissing(cause) ? false : Promise.reject(cause)
          ),
        catch: (cause) => new KeyNotWritten({ reason: systemReason(cause, "look") })
      })
      if (taken) return yield* new PathTaken()
      if (target.endsWith("/")) return yield* new KeyNotWritten({ reason: "its path names a folder: name a file" })
      const lookedUp = yield* lookUp(dirname(absolute), files, "a secret").pipe(Effect.mapError(keyNotWrittenFor))
      if ("shared" in lookedUp) {
        return yield* new KeyNotWritten({
          reason: sharedReason(lookedUp, "write the key in a folder only you can change")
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
        message: ["a new key is in ", heldPath(shown), ", of mode 0600; it is written nowhere else"],
        leftLine,
        code: 0
      }
      : { message: ["a new key is in ", heldPath(shown), ", of mode 0600"], leftLine, code: exitCodes.internal }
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
