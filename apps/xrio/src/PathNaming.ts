// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How a message, and the span of a step that fails, names a path and a
 * system's error on it: as written (`asWritten`), the path whole and the
 * error by Node's message, for a command's own output, which is the user's;
 * or cleaned (`cleaned`), where the text reaches what the Engine logs or
 * gives, or a span its traces export.
 */
import { SystemErrors } from "@xrio-ai/engine/Settings"
import { PlatformError } from "effect"
import { urlSecretsLeftOut } from "xrio-contract"

/** How a path, and a system's error on it, are named. */
export interface PathNaming {
  readonly path: (path: string) => string
  /** The error, given Node's own text for it, `text`. */
  readonly error: (error: unknown, text: string) => string
  /** The file system's failure on `path`, as the step's span records it and its caller is given it. */
  readonly platformError: (error: PlatformError.PlatformError, path: string) => PlatformError.PlatformError
}

/** Each path whole, and each error by Node's own text. */
export const asWritten: PathNaming = {
  path: (path) => path,
  error: (_error, text) => text,
  platformError: (error) => error
}

/** What a cut path ends with, so that a reader knows it is not whole. */
const cutMark = ` ${urlSecretsLeftOut}`

/**
 * A path as `cleaned` names it, in one of two forms. Where its first `?` or
 * `#` comes before its last `@`, by the mark alone: a folder's name is
 * decoded, so a password may hold a raw `?` or `#`, and a query or a
 * fragment may hold a raw `@`, and no reading of the path tells which it
 * holds. Otherwise by what lies between its last `@` and the first `?` or
 * `#` after it, ending with the mark when anything was cut. Up to the `@`
 * whatever comes before it, since a path the system resolved no longer reads
 * as a URL: it writes a folder named `//user@host` as `/user@host`, whose
 * user info a cut that looks for a URL would leave whole.
 *
 * These two are the only readings of a path's shape the cut makes: a path
 * that is not plainly the second is named by the mark alone, rather than by
 * a reading of its own.
 */
const cutPath = (path: string): string => {
  const userInfoEnd = path.lastIndexOf("@")
  const secretsStart = path.search(/[?#]/u)
  if (secretsStart !== -1 && secretsStart < userInfoEnd) return urlSecretsLeftOut
  const afterUserInfo = path.slice(userInfoEnd + 1)
  const queryStart = afterUserInfo.search(/[?#]/u)
  const kept = queryStart === -1 ? afterUserInfo : afterUserInfo.slice(0, queryStart)
  return kept === path ? path : kept + cutMark
}

/**
 * Each path cut on its own (`cutPath`), and the sentence around it kept;
 * each error by its code alone, as `EACCES`, since Node's message repeats
 * the path uncut; and a file system's failure on a path that is cut with
 * that path cut and without Node's description of it, or the cause, which
 * repeat it whole: its reason, as `PermissionDenied`, says what failed.
 */
export const cleaned: PathNaming = {
  path: cutPath,
  error: (error) => SystemErrors.codeOf(error) ?? "an error of the system",
  platformError: (error, path) => {
    if (cutPath(path) === path) return error
    const { reason } = error
    if (reason._tag === "BadArgument") {
      return PlatformError.badArgument({ module: reason.module, method: reason.method })
    }
    return PlatformError.systemError({
      _tag: reason._tag,
      module: reason.module,
      method: reason.method,
      syscall: reason.syscall,
      pathOrDescriptor: typeof reason.pathOrDescriptor === "string"
        ? cutPath(reason.pathOrDescriptor)
        : reason.pathOrDescriptor
    })
  }
}

/** Node's own text for `error`, which names the path it failed on. */
export const nodeText = (error: unknown): string => error instanceof Error ? error.message : String(error)
