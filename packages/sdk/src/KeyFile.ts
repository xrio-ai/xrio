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
import { Config, Effect, Option, Redacted, Result, Schema } from "effect"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { homedir } from "node:os"
import {
  dataHomeVariable,
  defaultStateDirectory as defaultStateDirectoryOf,
  EngineKey,
  engineKeyForm,
  keyFileName,
  localAppDataVariable,
  maxKeyFileBytes,
  separatorOf,
  stateDirectoryVariable
} from "xrio-contract"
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

/** `base` and `parts` joined with `separator` as written, not normalized, as the Engine joins its folders. */
const joinedAsWritten = (separator: string, base: string, ...parts: ReadonlyArray<string>) =>
  [base.endsWith(separator) ? base.slice(0, -1) : base, ...parts].join(separator)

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
 * The state directory whose key file a client reads when it is given
 * neither a key nor a state directory, found as `xrio serve` finds its own:
 * the one `XRIO_STATE_DIRECTORY` names when it is set and not empty;
 * otherwise the contract's default (`defaultStateDirectory` of
 * `xrio-contract`): `xrio` in `~/Library/Application Support` on macOS;
 * `xrio\State` in `LOCALAPPDATA` on Windows, or in `AppData\Local` in the
 * home folder when that is unset, empty or not fully qualified; and on any
 * other system in `XDG_DATA_HOME`, or in `~/.local/share` when that is
 * unset, empty or relative. Joined as written, as the Engine joins it, so
 * that a `..` after a symbolic link goes up from where the link leads. It
 * cannot be found, as the Engine refuses to start, when it would be made
 * from a home folder that is not an absolute path, or from a folder whose
 * name holds U+FFFD, or when the path holds what the Engine refuses in one
 * (`usablePath`): an `InvalidOptions` naming why, instead. A state directory
 * that an Engine's `xrio.yaml` or `--state-directory` names is not found
 * here: give it to the client.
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
 * The variables the default state directory is found from on `platform`,
 * `XRIO_STATE_DIRECTORY` and the system's own folder's, `XDG_DATA_HOME` or,
 * on Windows, `LOCALAPPDATA`, by their names.
 */
const variableNames = (platform: string): ReadonlyArray<string> =>
  platform === "darwin"
    ? [stateDirectoryVariable]
    : [stateDirectoryVariable, platform === "win32" ? localAppDataVariable : dataHomeVariable]

/**
 * The variables the default state directory is found from on `platform`
 * (`variableNames`), read through the program's `ConfigProvider`, its
 * environment's unless it gives another.
 */
const variables = (names: ReadonlyArray<string>) =>
  Config.all(names.map((name) => Config.map(Config.option(Config.String(name)), (value) => [name, value] as const)))
    .pipe(Config.map((read) => Object.fromEntries(read.map(([name, value]) => [name, Option.getOrUndefined(value)]))))

/**
 * The key file of `stateDirectory`, or of the default state directory
 * (`defaultStateDirectory`), found from the variables the program's
 * `ConfigProvider` gives, when it is not given: a provider that cannot give
 * them fails it with `InvalidOptions`, as does a directory the Engine would
 * not take as a path (`usablePath`), an empty one among them. Its name is
 * joined to the directory as written, as the Engine opens its state
 * directory, so that a `..` after a symbolic link goes up from where the
 * link leads. A relative directory, given or named by `XRIO_STATE_DIRECTORY`,
 * is read from the client's working directory, where `xrio serve` reads one
 * from its own: the two agree only when both start in the same folder.
 */
export const pathOf = Effect.fn("KeyFile.pathOf")(function*(stateDirectory: string | undefined) {
  const names = variableNames(process.platform)
  const found = stateDirectory === undefined
    ? defaultStateDirectory({
      platform: process.platform,
      home: homedir(),
      env: yield* variables(names).pipe(
        Effect.mapError((error) =>
          new InvalidOptions({
            reason: `${names.join(" and ")} cannot be read from the program's configuration: ${error.message}`
          })
        )
      )
    })
    : checkedGiven(stateDirectory)
  const directory = yield* Result.match(found, { onSuccess: Effect.succeed, onFailure: Effect.fail })
  // Joined as written, as the Engine opens its state directory, following a link before it reads a `..`.
  return joinedAsWritten(separatorOf(process.platform), directory, fileName)
})

/**
 * Reads the key in the key file of `stateDirectory`, or of the default state
 * directory when it is not given (`pathOf`). The file is
 * opened without following a symbolic link and without waiting on a named
 * pipe, where the system has those flags, which Windows has not, and only
 * a regular file of at most `maxKeyFileBytes` that holds a
 * key, with space around it, is taken, so that a read never waits on
 * another process and nothing but a key is sent to the Engine. The key
 * comes back redacted, so that logging it, or the client that holds it,
 * shows no key.
 */
export const read = Effect.fn("KeyFile.read")(function*(stateDirectory: string | undefined) {
  const path = yield* pathOf(stateDirectory)
  const unavailable = (reason: string) => new KeyUnavailable({ path, reason })
  const system = <A>(use: () => Promise<A>) =>
    Effect.tryPromise({ try: use, catch: (cause) => unavailable(systemReason(cause)) })
  const text = yield* Effect.acquireUseRelease(
    // Windows has neither flag: there, a link is followed.
    system(() => open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))),
    (handle) =>
      Effect.gen(function*() {
        if (!(yield* system(() => handle.stat())).isFile()) return yield* unavailable("it is not a file")
        const bytes = Buffer.alloc(maxKeyFileBytes + 1)
        let length = 0
        while (length < bytes.length) {
          const { bytesRead } = yield* system(() => handle.read(bytes, length, bytes.length - length, length))
          if (bytesRead === 0) break
          length += bytesRead
        }
        return length > maxKeyFileBytes ? "" : bytes.subarray(0, length).toString("utf8").trim()
      }),
    (handle) => Effect.promise(() => handle.close())
  )
  if (!isKey(text)) {
    return yield* unavailable(`it holds no key in the form of an Engine's key, which is ${engineKeyForm}`)
  }
  return Redacted.make(text)
})

/**
 * Why the system refused to open or read the key file, in words, with the
 * system's error code, and never the runtime's message.
 */
const systemReason = (cause: unknown): string => {
  const code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined
  switch (code) {
    case "ENOENT":
      return "there is no such file; xrio serve writes it as it starts"
    case "ELOOP":
      return "it is a symbolic link, which is not followed"
    case "EACCES":
    case "EPERM":
      return "this user may not read it"
    default:
      return code === undefined ? "it cannot be read" : `it cannot be read (${code})`
  }
}
