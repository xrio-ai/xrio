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
  const bare = root.replace(/\\$/u, "")
  const trimmed = name.replace(/\\+$/u, "")
  if (trimmed.length <= bare.length) return undefined
  const above = trimmed.slice(0, trimmed.lastIndexOf("\\")).replace(/\\+$/u, "")
  return above.length <= bare.length ? root : above
}

/** The path a link leads to, or why it is not read. */
export type Followed =
  | { readonly _tag: "Followed"; readonly path: string }
  | { readonly _tag: "Refused"; readonly reason: string }

/**
 * The path Windows follows the link at `link` to, whose target, as
 * `readlink` gives it, is `target`: one in the object manager's form,
 * `\??\` before it, as a symbolic link to a device's or a pipe's name holds
 * it, in the extended form, which names the same; one in the extended form or
 * fully qualified as written; and any other with no separator at its start
 * read from the folder the link is in, as Windows reads a relative target,
 * by the text in place of the link's own name. Refused, failing closed: a
 * target with one separator at its start, which Windows follows as a path of
 * its object manager, as `\Device\NamedPipe\<name>`, where the link is
 * absolute, and from the root of the link's drive where it is relative, and
 * which the target as `readlink` gives it cannot tell apart, as a hosted
 * runner showed of a link stored as `\Device\NamedPipe\<name>`, which
 * `readlink` gave as it is and `realpath` opened as the pipe; and one whose
 * second character is a colon but that starts with no drive's letter and
 * separator, which a drive's current folder, or no drive at all, would be
 * read from, and which Python's own path module reads as a drive of its own.
 */
export const followed = (link: string, target: string): Followed => {
  const named = target.startsWith("\\??\\") ? `\\\\?\\${target.slice(4)}` : target
  if (/^(?:[\\/]{2}|[A-Za-z]:[\\/])/u.test(named)) return { _tag: "Followed", path: named }
  if (/^(?:[\\/]|[\s\S]:)/u.test(named)) {
    return {
      _tag: "Refused",
      reason: `the link at ${link} has the target ${target}, which is neither a full path nor one from the link's `
        + "folder: Windows may follow a target that starts with one separator as a path of its object manager, as "
        + "\\Device\\NamedPipe\\<name>, or from the root of the link's drive, which the target as read cannot tell "
        + "apart: make the link's target a full path, or one from the link's folder"
    }
  }
  return { _tag: "Followed", path: win32.resolve(win32.dirname(link), named) }
}
