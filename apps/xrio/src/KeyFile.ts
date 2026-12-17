// SPDX-License-Identifier: AGPL-3.0-only
import { Storage } from "@xrio-ai/engine/Settings"
import { Clock, Duration, Effect, FileSystem, Option, Path, Redacted, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { EngineKey, keyFileName, makeEngineKey, maxKeyFileBytes } from "xrio-contract"
import * as PrivateFile from "./PrivateFile.ts"
import * as WindowsMove from "./WindowsMove.ts"

/**
 * The key file's name in the state directory. It holds the key a local
 * client of the Engine that serves the state directory sends with each
 * request, as `Authorization: Bearer <key>`, to an Engine that takes the key
 * file's key: whoever can read the file can use the Engine, so it is
 * readable and writable by the Engine's user only, as the state directory
 * is. Its name is the contract's, `keyFileName`, which the Engine's
 * clients read it by.
 */
export const fileName = keyFileName

/** A key as the key file holds it: an Engine's key, in the contract's one form (`EngineKey`). */
export const Key = EngineKey

const isKey = Schema.is(Key)

/** The most bytes a key file may hold and be taken: the contract's `maxKeyFileBytes`, which says how a reader reads it. */
export { maxKeyFileBytes }

/**
 * How old a key being written, `engine.key.<id>`, must be to be taken for one
 * a stopped Engine left behind and removed: far longer than writing 44 bytes
 * takes, so that an Engine starting beside another is unlikely to remove the
 * other's. One that does, as when the other was held past it between writing
 * its key and placing it, makes the other write its key again (`ensure`).
 */
const strayAfter = Duration.minutes(1)

/**
 * How many times a start writes its key when each is removed before it is
 * placed: each removal needs another start's sweep to find that key a minute
 * old, so a third in a row means something else removes them.
 */
const placeAttempts = 3

/** How `read` and `ensure` check a key file. */
export interface KeyFileOptions {
  /**
   * The user, by uid, the key file must belong to: this process's effective
   * user unless given, as a test gives another to see a file taken for
   * another user's. On a system with no uids, none is checked.
   */
  readonly owner?: number
}

/** The key file cannot be read or written, or holds what no Engine should take. */
export class KeyFileUnavailable extends Schema.TaggedError<KeyFileUnavailable>()("KeyFileUnavailable", {
  path: Schema.String,
  reason: Schema.String,
  /** Set when there is no key file at all, rather than one that cannot be used. */
  missing: Schema.optional(Schema.Boolean),
  /** Set when the key file was replaced as it was read, as when a new Engine made its own in that moment. */
  replaced: Schema.optional(Schema.Boolean)
}) {}

/**
 * The key in the key file of `stateDirectory`, a state directory as Storage
 * resolves it (`Storage.findStateDirectory`, `Storage.openStateDirectory`),
 * as it is: read and checked, and neither made when it is missing nor
 * anything removed, so that a client of the Engine writes nothing in the
 * Engine's state directory. `ensure`, for the Engine's start, checks the key
 * file it placed the same way.
 *
 * A key file that other users may read or change, by its mode or, on
 * Windows, its access list (`PrivateFile.accessProblem`), that belongs to
 * another user, where the system gives owners, or that holds no key, is
 * refused rather than replaced: its key may
 * have been read, and replacing it while another Engine starts could leave
 * that Engine with a key the file no longer holds. So is anything at its
 * place that is not a regular file, such as a directory, a named pipe, a
 * device or a symbolic link, which is neither read nor followed: a pipe or a
 * device would hold a read until another process wrote to it, and a link
 * could name a file outside the private state directory. The file is read
 * as `PrivateFile.read` reads one, so that what is checked is what is read,
 * and a file longer than `maxKeyFileBytes` is refused after at most one
 * byte more is read. With no key file, it says the Engine makes one as it starts.
 */
export const read = Effect.fn("KeyFile.read")(function*(stateDirectory: string, options: KeyFileOptions = {}) {
  const path = yield* Path.Path
  const file = path.join(stateDirectory, fileName)
  const found = yield* PrivateFile.read(file, maxKeyFileBytes).pipe(
    Effect.mapError((error) => new KeyFileUnavailable({ path: file, reason: error.message }))
  )
  return yield* checked(file, found, options)
})

/** The key `found` at `file` holds, once checked as `read` says, or why it is refused. */
const checked = (file: string, found: PrivateFile.Found | undefined, options: KeyFileOptions) => {
  const refuse = (reason: string) => new KeyFileUnavailable({ path: file, reason })
  return Effect.gen(function*() {
    const remedy = "remove it with every Engine on the state directory stopped, and the next start makes a new key"
    if (found === undefined) {
      return yield* new KeyFileUnavailable({
        path: file,
        reason: "there is none: the Engine makes it as it starts",
        missing: true
      })
    }
    if (found.kind === "Replaced") {
      return yield* new KeyFileUnavailable({
        path: file,
        reason: "it was replaced as it was read: start again, and what is there then is read",
        replaced: true
      })
    }
    if (found.kind !== "File") {
      return yield* refuse(
        `it is ${PrivateFile.kindWords[found.kind]}, not a file: remove it, and the next start makes a key file there`
      )
    }
    const problem = PrivateFile.accessProblem(found, { owner: options.owner })
    if (problem !== undefined) return yield* refuse(`${problem}, so its key may be known: ${remedy}`)
    const text = found.bytes === undefined ? "" : found.bytes.toString("utf8").trim()
    if (!isKey(text)) return yield* refuse(`it holds no key: ${remedy}`)
    return Redacted.make(text)
  })
}

/**
 * The key in the key file of `stateDirectory`, made when the file is
 * missing, and kept from one start of the Engine to the next, so that a
 * client that read it keeps working across a restart: for the Engine's
 * start. `stateDirectory` is a state directory already opened, as the
 * Engine's Storage opens it (`Storage.openStateDirectory`,
 * `Storage.StateDirectory`), and so private to this user, which this neither
 * creates nor changes, so that the key file is in the one folder the
 * database is. Keys a stopped Engine left half written are removed first. A
 * new key is written whole to a file of its own, created `0600`, and then
 * put in place by a step that fails if a key is there already, so that a
 * client never reads half of one and Engines starting at once on one state
 * directory end with the key of the first to place it (`publish`). The key
 * file is then read and checked as `read` does; removing it with every
 * Engine stopped makes a new key at the next start.
 */
export const ensure = Effect.fn("KeyFile.ensure")(function*(
  stateDirectory: string,
  options: KeyFileOptions = {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(stateDirectory, fileName)
  const unavailable = (error: { readonly message: string }) =>
    new KeyFileUnavailable({ path: file, reason: error.message })
  yield* removeStrays(stateDirectory)

  // A key written whole beside the key file, then put in its place, which
  // fails if a key is there already: that one is the key. One removed before
  // it is placed, by a start that took it for a stopped Engine's, as when
  // this one was held past `strayAfter`, is written again.
  const place = Effect.gen(function*() {
    const partial = path.join(stateDirectory, `${fileName}.${randomUUID()}`)
    yield* Effect.gen(function*() {
      // A new file, so its mode is its permissions, but for what the umask takes away.
      yield* fileSystem.writeFileString(partial, `${Redacted.value(makeEngineKey())}\n`, {
        flag: "wx",
        mode: Storage.privateFile
      })
      yield* Effect.andThen(fileSystem.chmod(partial, Storage.privateFile), publish(partial, file)).pipe(
        // Removed by another start's sweep since it was written.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void)
      )
    }).pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
      Effect.ensuring(fileSystem.remove(partial, { force: true }).pipe(Effect.ignore))
    )
  })

  const readFile = PrivateFile.read(file, maxKeyFileBytes).pipe(Effect.mapError(unavailable))
  let found = yield* readFile
  for (let attempt = 0; found === undefined && attempt < placeAttempts; attempt++) {
    yield* place.pipe(Effect.mapError(unavailable))
    found = yield* readFile
  }
  if (found === undefined) {
    return yield* new KeyFileUnavailable({ path: file, reason: "it was removed each time it was made" })
  }
  return yield* checked(file, found, options)
})

/**
 * Puts the key written whole at `partial` in place as the key file, `file`,
 * in the same folder, failing with `AlreadyExists` where a key file is there:
 * on Linux and macOS by a hard link, whose second name `ensure` then
 * removes; on Windows by one move that does not replace
 * (`WindowsMove.moveWithoutReplacing`), since there a private folder refuses
 * a file of two names, as the key file would be if a start stopped between
 * the link and the removal, or another start opened the folder meanwhile.
 */
const publish = Effect.fn("KeyFile.publish")(function*(partial: string, file: string) {
  if (process.platform === "win32") return yield* WindowsMove.moveWithoutReplacing(partial, file)
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.link(partial, file)
})

/** The name of a key being written: the key file's, a dot and a UUID, as `ensure` names it, and no other. */
const isPartial = (name: string) =>
  name.startsWith(`${fileName}.`)
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name.slice(fileName.length + 1))

/**
 * Removes the keys being written in `stateDirectory` that are older than
 * `strayAfter`, which a stopped Engine left: only the names `ensure` writes,
 * so that a file a user keeps beside the key file, such as a copy, stays. A
 * stray that cannot be removed, or a folder that cannot be listed, is no
 * reason not to start: it is logged as a warning, by path, and left.
 */
const removeStrays = Effect.fn("KeyFile.removeStrays")(function*(stateDirectory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const now = yield* Clock.currentTimeMillis
  const names = yield* fileSystem.readDirectory(stateDirectory).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("The keys a stopped Engine left half written cannot be looked for").pipe(
        Effect.annotateLogs({ directory: stateDirectory, reason: error.message })
      )
    ),
    Effect.orElseSucceed((): ReadonlyArray<string> => [])
  )
  for (const name of names.filter(isPartial)) {
    const stray = path.join(stateDirectory, name)
    yield* Effect.gen(function*() {
      const info = yield* fileSystem.stat(stray)
      const written = Option.getOrUndefined(info.mtime)
      if (written !== undefined && now - written.getTime() > Duration.toMillis(strayAfter)) {
        yield* fileSystem.remove(stray, { force: true })
      }
    }).pipe(
      // Removed by another start meanwhile.
      Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
      Effect.catch((error) =>
        Effect.logWarning("A key a stopped Engine left half written cannot be removed").pipe(
          Effect.annotateLogs({ file: stray, reason: error.message })
        )
      )
    )
  }
})
