// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How a message, and the span of a step that fails, names a path and a
 * system's error on it: as written (`asWritten`), the path whole and the
 * error by Node's message, for a command's own output, which is the user's;
 * or cleaned (`cleaned`), where the text reaches what the Engine logs or
 * gives, or a span its traces export.
 */
import { CallerText } from "@xrio-dev/driver"
import { SystemErrors } from "@xrio-dev/engine"
import type { PlatformError } from "effect"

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

/**
 * Each path cut on its own as a caller's text is
 * (`CallerText.withoutPlainTextSecrets`), so that what reads as a URL's
 * query, fragment or user info goes and the sentence around it stays; each
 * error by its code alone, as `EACCES`, since Node's message repeats the
 * path uncut; and a file system's failure with its path and description cut
 * the same way, and without the cause that repeats them
 * (`CallerText.withoutPathSecrets`).
 */
export const cleaned: PathNaming = {
  path: CallerText.withoutPlainTextSecrets,
  error: (error) => SystemErrors.codeOf(error) ?? "an error of the system",
  platformError: CallerText.withoutPathSecrets
}

/** Node's own text for `error`, which names the path it failed on. */
export const nodeText = (error: unknown): string => error instanceof Error ? error.message : String(error)
