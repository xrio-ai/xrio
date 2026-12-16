// SPDX-License-Identifier: MIT
/**
 * How a path is written on each system: its separator, whether it names one
 * place whatever the working directory, and how parts are joined to it. It
 * imports nothing, so that a program can read a path with it before it loads
 * anything else.
 *
 * @module
 */

/** A path's separator on `platform`: `\` on Windows, `/` elsewhere. */
export const separatorOf = (platform: string): string => platform === "win32" ? "\\" : "/"

/**
 * A path from a drive's root, or from a share's server and name after two
 * separators, as `\\server\share` and a device's `\\?\C:\` are; a
 * share's device path, `\\?\UNC\`, of extended length, or `\\.\UNC\`, with
 * its server and name after `UNC`.
 */
const fullyQualifiedOnWindows =
  /^(?:[A-Za-z]:[\\/]|[\\/]{2}[?.][\\/][Uu][Nn][Cc][\\/]+[^\\/]+[\\/]+[^\\/]+|[\\/]{2}(?![?.][\\/][Uu][Nn][Cc](?:[\\/]|$))[^\\/]+[\\/]+[^\\/]+)/

/**
 * Whether `path` names one place on `platform` whatever the working
 * directory and the current drive: on Windows, one that starts with a
 * drive's letter, a colon and a separator, or with a share's server and
 * name, after two separators as in `\\server\share`, or after
 * `\\?\UNC\` or `\\.\UNC\` in a device path, so that a name joined to it
 * is a folder in it and not the share's own name, or with a device's name,
 * as `\\?\C:\`; elsewhere, an absolute one. So on Windows `\folder`,
 * from the current drive's root, `C:folder`, from the drive's own working
 * directory, `\\server` alone and `\\?\UNC\server` alone are not,
 * though Node's `path` takes all but the second as absolute.
 */
export const isFullyQualifiedOn = (platform: string, path: string): boolean =>
  platform === "win32" ? fullyQualifiedOnWindows.test(path) : path.startsWith("/")

/**
 * `base` and `parts` joined with `platform`'s separator as written, not
 * normalized, so that the system reads the path as it reads any other: on
 * Linux and macOS a `..` after a symbolic link in `base` goes up from where
 * the link leads, where Windows reads a `..` by the path's text alone. With
 * no second separator after one `base` ends with, and with no part to join,
 * `base` as it is, so that the root stays the root.
 */
export const joinedAsWrittenOn = (platform: string, base: string, ...parts: ReadonlyArray<string>): string => {
  const separator = separatorOf(platform)
  return parts.length === 0
    ? base
    : [base.endsWith(separator) ? base.slice(0, -separator.length) : base, ...parts].join(separator)
}
