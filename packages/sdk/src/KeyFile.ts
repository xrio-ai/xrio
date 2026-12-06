// SPDX-License-Identifier: MIT
/**
 * The key a client sends a local Engine: the one in the key file that the
 * Engine writes in its state directory when it starts, and keeps from one
 * start to the next. Loaded only by a client given no key, since it reads
 * with Node's modules. The workspace's tests import it as `xrio-sdk/KeyFile`,
 * an entry of the package's exports for them alone, which the exports the
 * package is to be published with leave out.
 *
 * @module
 */
import { Context, Effect, Redacted, Result, Schema } from "effect"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { homedir } from "node:os"
import {
  dataHomeVariable,
  dataVariableOf,
  defaultStateDirectory as defaultStateDirectoryOf,
  EngineKey,
  engineKeyForm,
  environmentVariable,
  joinedAsWrittenOn,
  keyFileName,
  localAppDataVariable,
  maxKeyFileBytes,
  stateDirectoryVariable
} from "xrio-contract"
import type { SecurityCallFailed } from "xrio-contract/windows"
import { InvalidOptions, KeyUnavailable } from "./ClientError.ts"

/** The key file's name in the state directory, as the Engine writes it: the contract's `keyFileName`. */
export const fileName = keyFileName

/** A key as the key file holds it: an Engine's key, in the contract's one form (`EngineKey`). */
export const Key = EngineKey

const isKey = Schema.is(Key)

/** The most bytes a key file may hold and be taken: the contract's `maxKeyFileBytes`, which says how a reader reads it. */
export { maxKeyFileBytes }

/** Where a program runs, which the default state directory depends on. */
export interface Place {
  /** The system, as `process.platform` names it. */
  readonly platform: string
  /** The user's home folder. */
  readonly home: string
  /** The environment's variables. */
  readonly env: Readonly<Record<string, string | undefined>>
}

/** Why a folder holding U+FFFD cannot be used, as a clause after it. */
const notUtf8 = "which stands for bytes that could not be read as UTF-8"

/**
 * A path the Engine takes as a state directory: one with no NUL character,
 * no U+FFFD and no unpaired surrogate, which Node writes as U+FFFD's bytes,
 * so that it names the folder meant, by the pattern the Engine's settings
 * hold a path to.
 */
// oxlint-disable-next-line no-control-regex -- the NUL is what it finds.
const usablePath = /^(?:[^\u0000\uFFFD\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])+$/u

/** The refusal of a state directory that cannot be found, as xrio serve refuses to start without one, and why. */
const notFound = (reason: string) =>
  new InvalidOptions({
    reason:
      `the state directory cannot be found, as xrio serve could not find its own: ${reason}. Give the client its key or another state directory`
  })

/**
 * Why the Engine would not take `path` as a state directory, as a clause
 * after what names it, or nothing when it would (`usablePath`): an empty one
 * names none.
 */
const pathProblem = (path: string): string | undefined =>
  path === ""
    ? "is empty"
    : usablePath.test(path)
    ? undefined
    : "holds a NUL character, U+FFFD or an unpaired surrogate, which would name another folder than the one meant"

/** `directory`, which `source` names in finding the default, or its refusal when the Engine would not take it. */
const checkedPath = (directory: string, source: string): Result.Result<string, InvalidOptions> => {
  const problem = pathProblem(directory)
  return problem === undefined ? Result.succeed(directory) : Result.fail(notFound(`${source} ${problem}`))
}

/** `directory`, given to the client, or its refusal when the Engine would not take it as a setting. */
const checkedGiven = (directory: string): Result.Result<string, InvalidOptions> => {
  const problem = pathProblem(directory)
  return problem === undefined
    ? Result.succeed(directory)
    : Result.fail(
      new InvalidOptions({
        reason: `the state directory given cannot be used: it ${problem}, so xrio serve would not take it either`
      })
    )
}

/**
 * The state directory whose key file a client reads when it is given neither a
 * key nor a state directory, found as `xrio serve` finds its own: the one
 * `XRIO_STATE_DIRECTORY` names when it is set and not empty; otherwise the
 * contract's default (`defaultStateDirectory` of `xrio-contract`): `xrio` in
 * `~/Library/Application Support` on macOS; `xrio\State` in `LOCALAPPDATA` on
 * Windows, or in `AppData\Local` in the home folder when that is unset, empty
 * or not fully qualified; and on any other system in `XDG_DATA_HOME`, or in
 * `~/.local/share` when that is unset, empty or relative. Joined as written, as
 * the Engine joins it, so that on Linux and macOS a `..` after a symbolic link
 * goes up from where the link leads, as it does for the Engine. It cannot be
 * found, as the Engine refuses to start, when it would be made from a home
 * folder that is not an absolute path, or from a folder whose name holds
 * U+FFFD, or when the path holds what the Engine refuses in one (`usablePath`):
 * an `InvalidOptions` naming why, instead. A state directory that an Engine's
 * `xrio.yaml` or `--state-directory` names is not found here: give it to the
 * client.
 */
export const defaultStateDirectory = (place: Place): Result.Result<string, InvalidOptions> => {
  const named = place.env[stateDirectoryVariable]
  if (named !== undefined && named !== "") return checkedPath(named, stateDirectoryVariable)
  const made = defaultStateDirectoryOf({
    platform: place.platform,
    home: place.home,
    dataHome: place.env[dataHomeVariable],
    localAppData: place.env[localAppDataVariable]
  })
  if (Result.isSuccess(made)) return checkedPath(made.success.path, made.success.madeFrom)
  const refusal = made.failure
  // A relative home is said in the contract's words; a folder holding U+FFFD in the SDK's own, as before this
  // module's rule moved to the contract, so that a client's refusal reads as it did.
  return Result.fail(
    notFound(refusal._tag === "RelativeHome" ? refusal.reason : `${refusal.variable} holds U+FFFD, ${notUtf8}`)
  )
}

/**
 * The default state directory on `platform`, for a user whose home folder
 * is `home`, as `defaultStateDirectory` finds it from the variables the
 * program's `ConfigProvider` gives: `XRIO_STATE_DIRECTORY`, and the
 * system's own folder's (`dataVariableOf` of `xrio-contract`), which on
 * Windows is read whatever the case of its name, as the Engine reads it
 * (`environmentVariable`). A provider that cannot give them fails it with
 * `InvalidOptions`.
 */
export const defaultStateDirectoryOn = Effect.fn("KeyFile.defaultStateDirectoryOn")(
  function*(platform: string, home: string) {
    const folder = dataVariableOf(platform)
    const names = folder === undefined ? [stateDirectoryVariable] : [stateDirectoryVariable, folder]
    const env = yield* Effect.forEach(
      names,
      (name) => Effect.map(environmentVariable(platform, name), (value) => [name, value] as const)
    ).pipe(
      Effect.map(Object.fromEntries<string | undefined>),
      Effect.mapError((error) =>
        new InvalidOptions({
          reason: `${names.join(" and ")} cannot be read from the program's configuration: ${error.message}`
        })
      )
    )
    return yield* Result.match(defaultStateDirectory({ platform, home, env }), {
      onSuccess: Effect.succeed,
      onFailure: Effect.fail
    })
  }
)

/**
 * The key file of `stateDirectory`, or of the default state directory
 * (`defaultStateDirectory`), found from the variables the program's
 * `ConfigProvider` gives, when it is not given: a provider that cannot give
 * them fails it with `InvalidOptions`, as does a directory the Engine would
 * not take as a path (`usablePath`), an empty one among them. Its name is
 * joined to the directory as written, as the Engine opens its state
 * directory, so that on Linux and macOS a `..` after a symbolic link goes
 * up from where the link leads, as it does for the Engine. A relative
 * directory, given or named by `XRIO_STATE_DIRECTORY`, is read from the
 * client's working directory, where `xrio serve` reads one from its own:
 * the two agree only when both start in the same folder.
 */
export const pathOf = Effect.fn("KeyFile.pathOf")(function*(stateDirectory: string | undefined) {
  // Joined as written, as the Engine opens its state directory: on Linux and macOS a link is followed before a `..`.
  return joinedAsWrittenOn(process.platform, yield* directoryOf(stateDirectory), fileName)
})

/** The state directory `pathOf` joins the key file's name to: `stateDirectory`, checked, or the default one. */
const directoryOf = Effect.fn("KeyFile.directoryOf")(function*(stateDirectory: string | undefined) {
  return stateDirectory === undefined
    ? yield* defaultStateDirectoryOn(process.platform, homedir())
    : yield* Result.match(checkedGiven(stateDirectory), { onSuccess: Effect.succeed, onFailure: Effect.fail })
})

/** How `read` checks a key file. */
export interface ReadOptions {
  /**
   * The user, by uid, the key file must belong to: this process's effective
   * user unless given, as a test gives another to see its own file taken for
   * another user's. On Windows, where the file's access list is judged for
   * the account this process runs as instead, it is not read.
   */
  readonly owner?: number
}

/**
 * Whether the key file is read as on Windows, and how `node:ffi` is loaded
 * there (`loadFfi`), which gives nothing where the runtime has none; a test
 * gives others, as a runtime without it.
 */
export const FfiHost = Context.Reference<
  { readonly windows: boolean; readonly load: () => Promise<object | undefined> }
>(
  "xrio/sdk/KeyFile/FfiHost",
  { defaultValue: () => ({ windows: process.platform === "win32", load: loadFfi }) }
)

/**
 * `node:ffi`, as this runtime's `import` loads it, or nothing where it has
 * none, as Node 24 has none. Node prints its warning that the module is
 * experimental as it first loads it, once a process.
 */
const loadFfi = (): Promise<object | undefined> =>
  // @ts-expect-error Node 24's types, which the packages compile against, do not declare node:ffi, which Node 26.1 added.
  import("node:ffi").then((module: object) => module, () => undefined)

/**
 * Reads the key in the key file of `stateDirectory`, or of the default state
 * directory when it is not given (`pathOf`). Only a regular file of at most
 * `maxKeyFileBytes` that holds a key, with space around it, is taken, never
 * through a symbolic link at its own name, so that nothing but a key is sent
 * to the Engine; a link among the state directory's folders is followed, as
 * the Engine follows one. And only one whose key no other user may have
 * read, since a key that another user may have read is one that user may
 * send. The key comes back
 * redacted, so that logging it, or the client that holds it, shows no key.
 *
 * On Linux and macOS the file is opened without following a symbolic link
 * and without waiting on a named pipe, so that a read never waits for a
 * pipe's writer, and it must be one the Engine takes as its own: this user's, with a
 * mode that gives the group and other users no right to it
 * (`ownershipProblem`), read from the handle its bytes are read through and
 * judged before any of them is read. Where the runtime will not say which
 * user this process runs as (`effectiveUser`), the file's owner cannot be
 * checked, and it is refused.
 *
 * On Windows, which has neither flag and keeps no mode that says who may read
 * a file, it is read as the Engine reads it (`readOnWindows`).
 */
export const read = Effect.fn("KeyFile.read")(function*(stateDirectory: string | undefined, options: ReadOptions = {}) {
  const directory = yield* directoryOf(stateDirectory)
  const written = joinedAsWrittenOn(process.platform, directory, fileName)
  const { path, bytes } = (yield* FfiHost).windows
    ? yield* readOnWindows(directory)
    : { path: written, bytes: yield* readOpened(written, unavailableAt(written), options) }
  const text = bytes.byteLength > maxKeyFileBytes ? "" : bytes.toString("utf8").trim()
  if (!isKey(text)) {
    return yield* unavailableAt(path)(`it holds no key in the form of an Engine's key, which is ${engineKeyForm}`)
  }
  return Redacted.make(text)
})

/**
 * The bytes of the key file at `path` on Linux and macOS, up to one past
 * `maxKeyFileBytes`, read as `read` says, or why they cannot be taken.
 */
const readOpened = Effect.fn("KeyFile.readOpened")(function*(
  path: string,
  unavailable: (reason: string) => KeyUnavailable,
  options: ReadOptions
) {
  const system = <A>(use: () => Promise<A>) =>
    Effect.tryPromise({ try: use, catch: (cause) => unavailable(systemReason(cause)) })
  return yield* Effect.acquireUseRelease(
    system(() => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)),
    (handle) =>
      Effect.gen(function*() {
        const status = yield* system(() => handle.stat())
        if (!status.isFile()) return yield* unavailable("it is not a file")
        const problem = ownershipProblem(status, options.owner ?? (yield* effectiveUser))
        if (problem !== undefined) return yield* unavailable(problem)
        const bytes = Buffer.alloc(maxKeyFileBytes + 1)
        let length = 0
        while (length < bytes.length) {
          const { bytesRead } = yield* system(() => handle.read(bytes, length, bytes.length - length, length))
          if (bytesRead === 0) break
          length += bytesRead
        }
        return bytes.subarray(0, length)
      }),
    (handle) => Effect.promise(() => handle.close())
  )
})

/**
 * The bytes of the key file in `directory`, the state directory, on Windows,
 * with its path as Windows reads it, up to one past `maxKeyFileBytes`, or why
 * they cannot be taken, read as the Engine reads its own. The directory is
 * first read as Windows reads it and held to the read's rule as a folder (the
 * contract's `folderNameOf`): a relative one is read from this process's
 * working directory, one that Windows reads as naming no drive or share, as a
 * volume's device does, is refused, and the key file's name is joined to the
 * name it gives. For an ordinary path, that is the folder the Engine resolves,
 * whatever ends the directory's name; a directory given in the extended form is
 * read as written, as Windows opens it, so one whose name ends in a period or a
 * space reads that folder, which the Engine refuses as its state directory. The
 * file is read through `node:ffi`, by the contract's Windows read
 * (`xrio-contract/windows`), loaded only here, from one handle on the entry,
 * opened as itself, which gives its kind, its access list and its bytes
 * (`entryWith`), so that the list judged is that of the file whose bytes are
 * used, and no entry put at the name between two reads of it can be. The path
 * is opened as Windows reads it, and one that Windows reads as naming no drive
 * or share, as a pipe's does, is refused before anything is opened (the
 * contract's `nameOf`), and a handle on a pipe or another device before any
 * byte is read. A symbolic link or a junction at the name is refused and never
 * followed; so is anything else but a regular file. The list must keep the file
 * private to the account this process runs as (`userWith`), as the Engine's
 * judge holds it (`problemOf`), and is judged before any of the bytes is used.
 * Where the runtime has no `node:ffi`, or one without what the read calls,
 * nothing of the file can be checked, and it is refused, naming the Node
 * release that has it (`firstFfiRelease`). The calls are synchronous, on the
 * caller's thread, once, as a client is made: they block the program for as
 * long as Windows takes to open and read the file, which may wait on another
 * process, as on one that holds a lock on the file. A client given its key
 * reads no file.
 */
const readOnWindows = Effect.fn("KeyFile.readOnWindows")(function*(directory: string) {
  // Named as written until the folder is read as Windows reads it, and then by Windows' reading of it.
  const written = joinedAsWrittenOn("win32", directory, fileName)
  const refusedAt = (path: string) =>
    Effect.mapError((failure: SecurityCallFailed) => unavailableAt(path)(failure.reason))
  const Windows = yield* Effect.promise(() => import("xrio-contract/windows"))
  const withoutFfi =
    `on Windows, who may read it is read through Node's node:ffi, which Node ${Windows.firstFfiRelease} `
    + "and later have and this runtime has not: run the client on such a Node, or give the client its key"
  const functions = yield* Windows.functionsOf(written, yield* Effect.promise((yield* FfiHost).load), withoutFfi).pipe(
    refusedAt(written)
  )
  const user = yield* Windows.userWith(functions).pipe(
    Effect.mapError((failure) =>
      unavailableAt(written)(
        `who may read it cannot be checked, since for this process ${failure.reason}; give the client its key`
      )
    )
  )
  // The state directory as Windows reads it, a relative one from this process's working directory, held to the read's
  // rule as a folder, and then its key file's name joined to it: so a volume given as the folder is refused, and an
  // ordinary path is the folder the Engine resolves, whatever ends its name. The key file is read by the folder's name
  // in the extended form, and named by Windows' reading, as a user would write it. `folderNameOf` asks Windows again,
  // of that reading, and gets it back as it is: `GetFullPathNameW` gives back unchanged a full path it has already
  // normalized, as the contract's table of spellings shows in its rows whose spelling is its own answer. So the folder
  // named and the folder read are one.
  const windows = Windows.windowsReadingOf(functions.kernel)
  const folder = yield* Effect.try({
    try: () => {
      const reading = windows.fullPath(directory)
      return reading === undefined ? undefined : { reading, named: Windows.folderNameOf(reading, windows) }
    },
    catch: (cause) =>
      unavailableAt(written)(`reading the full path Windows reads the folder it is in as failed: ${String(cause)}`)
  })
  if (folder === undefined) return yield* unavailableAt(written)("Windows could not read the folder it is in as a path")
  if (folder.named._tag === "Refused") {
    return yield* unavailableAt(written)(`the folder it is in, ${directory}, is not read: ${folder.named.reason}`)
  }
  const path = joinedAsWrittenOn("win32", folder.reading, fileName)
  const unavailable = unavailableAt(path)
  const entry = yield* Windows.entryWith(
    functions,
    joinedAsWrittenOn("win32", folder.named.name, fileName),
    maxKeyFileBytes
  )
    .pipe(refusedAt(path))
  if (entry === undefined) return yield* unavailable(noSuchFile)
  if (entry.reparsePoint) return yield* unavailable("it is a symbolic link or a junction, which is not followed")
  // A regular file that is no link always comes with its bytes; anything else is not one this reads.
  if (entry.contents === undefined) return yield* unavailable("it is not a file")
  const problem = Windows.problemOf(Windows.fromWindows(entry.list), user)
  if (problem !== undefined) return yield* unavailable(`${problem}, and the Engine refuses such a key file`)
  return { path, bytes: entry.contents }
})

/** Why the key file at `path` cannot be used, in words after "cannot be used:". */
const unavailableAt = (path: string) => (reason: string) => new KeyUnavailable({ path, reason })

/**
 * This process's effective user, by uid, or nothing where the runtime will
 * not give it: Deno gives it only to a program allowed to read it
 * (`--allow-sys=uid`), and otherwise throws.
 */
const effectiveUser = Effect.try(() => process.geteuid?.()).pipe(Effect.orElseSucceed(() => undefined))

/**
 * Why the Engine would not take a key file with `status` as its own, in words
 * after "cannot be used:", or nothing when it would: one whose owner is not
 * `owner`, or one whose mode gives the group or other users any right, to
 * read, to write or to run it. With no `owner` to compare, as where the
 * runtime will not say which user this process runs as, whose it is cannot
 * be checked, and it is refused.
 */
const ownershipProblem = (status: { readonly uid: number; readonly mode: number }, owner: number | undefined) => {
  if (owner === undefined) {
    return "the user this program runs as cannot be read, so whose the file is cannot be checked: "
      + "allow the program to read which user it runs as (in Deno, --allow-sys=uid), or give the client its key"
  }
  if (status.uid !== owner) {
    return `it belongs to another user (uid ${status.uid}), and the Engine refuses such a key file`
  }
  const groupAndOthersBits = 0o077
  if ((status.mode & groupAndOthersBits) === 0) return undefined
  const mode = (status.mode & 0o777).toString(8).padStart(4, "0")
  return `the group or other users have rights to it (mode ${mode}), and the Engine refuses such a key file`
}

/** Why there is no key file to read, where nothing is at its name. */
const noSuchFile = "there is no such file; xrio serve writes it as it starts"

/**
 * Why the system refused to open or read the key file, in words, with the
 * system's error code, and never the runtime's message.
 */
const systemReason = (cause: unknown): string => {
  const code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined
  switch (code) {
    case "ENOENT":
      return noSuchFile
    case "ELOOP":
      return "it is a symbolic link, which is not followed"
    case "EACCES":
    case "EPERM":
      return "this user may not read it"
    default:
      return code === undefined ? "it cannot be read" : `it cannot be read (${code})`
  }
}
