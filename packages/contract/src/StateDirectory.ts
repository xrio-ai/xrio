// SPDX-License-Identifier: MIT
import { Option, Result, Schema } from "effect"

/**
 * The key file's name in an Engine's state directory: `xrio serve` writes it
 * as it starts, when it is missing, and keeps it from one start to the next.
 * It holds the key that a local client reads to send with each request. An
 * Engine may also take a server's key, which no key file holds, or, on
 * loopback alone, no key.
 */
export const keyFileName = "engine.key"

/**
 * The most bytes a key file may hold and be taken, the whole file, a line
 * break or other white space around the key included. A reader reads at
 * most one byte more, to tell a longer file, which holds no key, from one
 * of this length, and refuses it without reading the rest.
 */
export const maxKeyFileBytes = 1_024

/**
 * The environment variable that names a state directory, which `xrio serve`
 * takes beside `--state-directory` and `stateDirectory` in `xrio.yaml`, and
 * a client reads when it is given no state directory. Which of them comes
 * first is each reader's own: the Engine's settings, and each SDK.
 */
export const stateDirectoryVariable = "XRIO_STATE_DIRECTORY"

/** The XDG Base Directory Specification's variable the default state directory is made from, on a system that reads it. */
export const dataHomeVariable = "XDG_DATA_HOME"

/**
 * U+FFFD, the character Node puts in place of bytes it cannot read as UTF-8
 * as it reads a command line, the environment or a file. A path holding it
 * may name another file than the one meant, since the bytes are gone, so it
 * is refused.
 */
export const replacementCharacter = "\uFFFD"

/** What U+FFFD in a path means, in words. */
export const replacementMeaning =
  "bytes that could not be read as UTF-8, so it would name another file or folder than the one meant"

/**
 * `, and <insteadOf> is unset, empty or relative`, for a folder made from
 * `HOME` in the place of the XDG variable `insteadOf`, if any.
 */
const unsetInstead = (insteadOf: Option.Option<string>) =>
  Option.match(insteadOf, { onNone: () => "", onSome: (variable) => `, and ${variable} is unset, empty or relative` })

/**
 * A folder would be made from `HOME`, which is not an absolute path, so that
 * it would move with the working directory: `insteadOf` names the XDG Base
 * Directory Specification's variable that, set to an absolute path, would
 * have been used instead, on a system that reads it.
 */
export class RelativeHome extends Schema.TaggedError<RelativeHome>()("RelativeHome", {
  insteadOf: Schema.Option(Schema.String)
}) {
  /** Why, in words, for a message that says what could not be made from it. */
  get reason(): string {
    return `HOME is not an absolute path${unsetInstead(this.insteadOf)}`
  }

  /** Why, and what to do instead: set `HOME` to an absolute path, or `otherwise`, such as naming the setting. */
  advice(otherwise: string): string {
    return `${this.reason}. Set HOME to an absolute path, or ${otherwise}`
  }
}

/**
 * A folder would be made from `variable`, `HOME` or an XDG variable, whose
 * value holds U+FFFD, which stands for bytes that could not be read as
 * UTF-8, so that it would name another folder than the one meant.
 * `insteadOf` names the XDG variable that `HOME` stands in for, unset, empty
 * or relative, if any, as `RelativeHome`'s does.
 */
export class UnreadableFolder extends Schema.TaggedError<UnreadableFolder>()("UnreadableFolder", {
  variable: Schema.String,
  insteadOf: Schema.Option(Schema.String)
}) {
  /** Why, in words, for a message that says what could not be made from it. */
  get reason(): string {
    return `${this.variable} holds U+FFFD${unsetInstead(this.insteadOf)}: U+FFFD stands for ${replacementMeaning}`
  }

  /** Why, and what to do instead, `otherwise`, such as naming the setting. */
  advice(otherwise: string): string {
    return `${this.reason}. Set ${this.variable} so that its bytes are UTF-8, or ${otherwise}`
  }
}

/** Why a folder made from the home folder or an XDG variable cannot be made. */
export type UnusableFolder = RelativeHome | UnreadableFolder

/** What the default state directory is made from: where a program runs, as its caller reads it. */
export interface StateDirectoryPlace {
  /** The system, as `process.platform` names it. */
  readonly platform: string
  /** The user's home folder. */
  readonly home: string
  /** `XDG_DATA_HOME` as the environment gives it, `undefined` when it is not set. */
  readonly dataHome: string | undefined
}

/** The default state directory, and the variable whose folder it was made from, `HOME` or `XDG_DATA_HOME`. */
export interface StateDirectoryMade {
  readonly path: string
  readonly madeFrom: "HOME" | typeof dataHomeVariable
}

/** A path's separator on `platform`: `\` on Windows, `/` elsewhere. */
export const separatorOf = (platform: string): string => platform === "win32" ? "\\" : "/"

/**
 * Whether `path` is absolute on `platform`, as Node's `path` reads it there:
 * on Windows, one that starts with a separator, `\` or `/`, or with a drive's
 * letter, a colon and a separator; elsewhere, one that starts with `/`.
 */
export const isAbsoluteOn = (platform: string, path: string): boolean =>
  platform === "win32"
    ? /^[\\/]/.test(path) || /^[A-Za-z]:[\\/]/.test(path)
    : path.startsWith("/")

/**
 * `base` and `parts` joined with `platform`'s separator as written, not
 * normalized, as the system reads a path, so that a `..` after a symbolic
 * link in `base` goes up from where the link leads; and with no second
 * separator after one `base` ends with.
 */
const joinedAsWritten = (platform: string, base: string, ...parts: ReadonlyArray<string>): string => {
  const separator = separatorOf(platform)
  return [base.endsWith(separator) ? base.slice(0, -separator.length) : base, ...parts].join(separator)
}

/**
 * Where an Engine keeps its state by default, in the system's folder for an
 * application's data: `xrio` in `~/Library/Application Support` on macOS;
 * on Linux, and on any other system until it has its own, Windows among
 * them, in `XDG_DATA_HOME`, or in `~/.local/share` when that is unset, empty
 * or relative. Joined as written, not normalized, with the variable it was
 * made from. Refused when it would be made from a home folder that is not
 * an absolute path (`RelativeHome`), or from a folder that holds U+FFFD
 * (`UnreadableFolder`).
 *
 * A pure function of what its caller passes in: it reads no environment and
 * no system of its own, so that the Engine, each SDK and their tests make it
 * the same way from the same place.
 */
export const defaultStateDirectory = (
  place: StateDirectoryPlace
): Result.Result<StateDirectoryMade, UnusableFolder> => {
  const { platform, home, dataHome } = place
  if (platform !== "darwin" && dataHome !== undefined && isAbsoluteOn(platform, dataHome)) {
    return dataHome.includes(replacementCharacter)
      ? Result.fail(new UnreadableFolder({ variable: dataHomeVariable, insteadOf: Option.none() }))
      : Result.succeed({ path: joinedAsWritten(platform, dataHome, "xrio"), madeFrom: dataHomeVariable })
  }
  const insteadOf = platform === "darwin" ? Option.none() : Option.some(dataHomeVariable)
  if (!isAbsoluteOn(platform, home)) return Result.fail(new RelativeHome({ insteadOf }))
  if (home.includes(replacementCharacter)) return Result.fail(new UnreadableFolder({ variable: "HOME", insteadOf }))
  const path = platform === "darwin"
    ? joinedAsWritten(platform, home, "Library", "Application Support", "xrio")
    : joinedAsWritten(platform, home, ".local", "share", "xrio")
  return Result.succeed({ path, madeFrom: "HOME" })
}
