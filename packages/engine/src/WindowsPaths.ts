// SPDX-License-Identifier: AGPL-3.0-only
import { win32 } from "node:path"
import { folderNameOf, type WindowsReading } from "xrio-contract/windows"

/**
 * A root, as `folderNameOf` gives it, without the separator that may end it,
 * so that a share's root with or without one is one root.
 */
const bareRoot = (root: string) => root.replace(/\\$/u, "")

/**
 * Why the Engine refuses to open `path`, a folder's path, on Windows, or
 * `undefined` where it opens it, by how Windows reads it and how Node opens
 * it, as `windows` gives Windows' reading (`windowsReadingOf`). Node's file
 * calls do not open the path as given: they open
 * `path.win32.toNamespacedPath`'s reading of it, which reads a `.` or `..`
 * part, a `/` and a doubled separator by the text, in the extended form too,
 * where Windows opens a path as written, and drops the separator after a
 * root, so that `\\?\C:\..\pipe\<name>` opens a pipe and `\\?\C:\` the
 * volume. So both readings are held to the contract's rule for a folder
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
 * The path Windows follows the link at `link` to, whose target, as
 * `readlink` gives it, is `target`: one in the object manager's form,
 * `\??\` before it, as a symbolic link to a device's or a pipe's name holds
 * it, in the extended form, which names the same; one in the extended form as
 * written; and any other read from the folder the link is in, as Windows
 * reads a relative target, by the text in place of the link's own name.
 */
export const followed = (link: string, target: string): string => {
  const named = target.startsWith("\\??\\") ? `\\\\?\\${target.slice(4)}` : target
  return named.startsWith("\\\\?\\") ? named : win32.resolve(win32.dirname(link), named)
}
