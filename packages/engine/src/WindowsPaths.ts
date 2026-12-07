// SPDX-License-Identifier: AGPL-3.0-only
import { win32 } from "node:path"
import { folderNameOf, type WindowsReading } from "xrio-contract/windows"

/**
 * A root, as `folderNameOf` gives it, without the separator that may end it,
 * so that a share's root with or without one is one root.
 */
const bareRoot = (root: string) => root.replace(/\\$/u, "")

/**
 * `name`, a name in the extended form as `folderNameOf` gives it, without the
 * separators that end it, which Windows' reading of a folder's name leaves
 * out.
 */
export const withoutEndingSeparators = (name: string) => name.replace(/\\+$/u, "")

/**
 * Whether `name`, a name in the extended form, is no more than `root`, the
 * root of the drive or the share it starts with, which no folder holds and
 * which is no link. It compares lengths alone, so `name` must be on that
 * drive or share: Windows' reading as `folderNameOf` gives it, or Node's
 * reading of a path (`toNamespacedPath`) that is held to name the same drive
 * or share as Windows' first, as Storage's walks of a path's parts are.
 */
export const isRoot = (name: string, root: string) => withoutEndingSeparators(name).length <= bareRoot(root).length

/**
 * Why the Engine refuses to open `path`, a folder's path, on Windows, or
 * `undefined` where it opens it, by how Windows reads it and how Node opens
 * it, as `windows` gives Windows' reading (`windowsReadingOf`). Node's file
 * calls do not open the path as given: they open
 * `path.win32.toNamespacedPath`'s reading of it, which reads a `.` or `..`
 * part, a `/` and a doubled separator by the text, in the extended form too,
 * where Windows opens a path as written, and drops the separator after a
 * root, so that `\\?\C:\..\pipe\<name>` opens a pipe and `\\?\C:\` the
 * volume: on a hosted runner, Node 26's `fs.promises.realpath` and
 * `fs.readlink` of `\\?\C:\..\pipe\<name>` connected to the pipe, and of
 * `\\?\C:\` reached `\\?\C:`. So both readings are held to the contract's rule for a folder
 * (`folderNameOf`), and must name the same drive or share:
 * - Windows' reading of `path`: not fully qualified, or naming no drive and
 *   no share, as a pipe's, the null device's or a volume's name does, or in
 *   a share of pipes, it is refused with the rule's words;
 * - Node's reading of it, read as Windows reads that: refused the same way,
 *   or where its drive or share is not the one Windows reads `path` on;
 * - a path in the extended form that Node reads otherwise than as written,
 *   but for a separator at its end, is refused, since Windows would open
 *   another entry than Node.
 * Every reading is of text: nothing is opened.
 */
export const problemOf = (path: string, windows: WindowsReading): string | undefined => {
  const asWindows = folderNameOf(path, windows)
  if (asWindows._tag === "Refused") return asWindows.reason
  const opened = win32.toNamespacedPath(path)
  if (path.startsWith("\\\\?\\") && opened !== path && opened !== path.replace(/[\\/]$/u, "")) {
    return `Node, which opens it, reads it as ${opened}, where Windows opens a path in the extended form as written, `
      + "so that the two would reach different entries: name it in the ordinary form, as C:\\folder"
  }
  const asNode = folderNameOf(opened, windows)
  if (asNode._tag === "Refused") return `Node, which opens it, reads it as ${opened}, and ${asNode.reason}`
  return bareRoot(asNode.root) === bareRoot(asWindows.root) ? undefined : (
    `Node, which opens it, reads it as ${opened}, on another drive or share than Windows reads it on, `
    + `${asWindows.name}: name it in full, without a ".." part`
  )
}

/**
 * The folder above `name`, a name in the extended form as `folderNameOf`
 * gives it, within `root`, the root of its drive or share it starts with:
 * by Windows' reading, which splits such a name at `\` alone, without the
 * separators a doubled one leaves at its end, and never above `root`, which
 * no folder holds; `undefined` where `name` is that root.
 */
export const folderAbove = (name: string, root: string) => {
  if (isRoot(name, root)) return undefined
  const trimmed = withoutEndingSeparators(name)
  const above = withoutEndingSeparators(trimmed.slice(0, trimmed.lastIndexOf("\\")))
  return isRoot(above, root) ? root : above
}
