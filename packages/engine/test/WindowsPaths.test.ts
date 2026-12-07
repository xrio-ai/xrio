// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import { readFileSync } from "node:fs"
import { win32 } from "node:path"
import { reasonOf, recorded, type Refusal, type Spelling, spellingsAt } from "xrio-contract/test/Spellings"
import type { WindowsReading } from "xrio-contract/windows"
import * as WindowsPaths from "../src/WindowsPaths.ts"

/**
 * Windows' reading as a stand-in: a path in the extended form as written, as
 * the contract's reading takes it, and any other as `fullPaths` gives it, or
 * as itself, as Windows reads a path it has already read; a share of pipes,
 * of mailslots or SMB's own, in any case, as one of pipes.
 */
const windowsAs = (fullPaths: ReadonlyMap<string, string> = new Map()): WindowsReading => ({
  fullPath: (path) => (path.startsWith("\\\\?\\") ? path : fullPaths.get(path) ?? path),
  isPipeShare: (share) => ["PIPE", "MAILSLOT", "IPC$"].includes(share.toUpperCase())
})

/** Whether `spelling` is one the folder's rule refuses: all the read refuses but a separator at the end, which a folder may have. */
const refusedAsFolder = (spelling: Spelling): spelling is Spelling & Refusal =>
  "refused" in spelling && spelling.refused !== "separator"

/** The words of a refusal of a path in the extended form that Node reads as `opened`. */
const rewritten = (opened: string) =>
  `Node, which opens it, reads it as ${opened}, where Windows opens a path in the extended form as written, so that `
  + "the two would reach different entries: name it in the ordinary form, as C:\\folder"

/** The words of the refusal of a path Node reads as `opened`, where Windows reads that as naming no drive and no share. */
const noDisk = (opened: string) =>
  `Node, which opens it, reads it as ${opened}, and it names no drive and no share, as a pipe's or another device's `
  + "name does, and only a file or a folder on a drive or a share is read"

describe("WindowsPaths.problemOf", () => {
  it("holds each spelling of the contract's table to Windows' reading and to the one Node opens", () => {
    const spellings = spellingsAt(recorded)
    const fullPaths = new Map(spellings.map((spelling) => [spelling.given, spelling.answer]))
    const { base, drive } = recorded
    // The spellings Windows reads as a folder on a drive or a share and Node does not open as Windows reads them:
    // in the extended form, with a `..`, a `.` or a doubled separator, which Node reads by the text, and a drive's
    // root, which Node reads as the volume, as it does the root in the device form.
    const byNode = new Map([
      [`\\\\?\\${base}\\x\\..\\y`, rewritten(`\\\\?\\${base}\\y`)],
      [`\\\\?\\${base}\\\\y`, rewritten(`\\\\?\\${base}\\y`)],
      [`\\\\?\\${base}\\.\\y`, rewritten(`\\\\?\\${base}\\y`)],
      [`\\\\?\\${drive}\\`, noDisk(`\\\\?\\${drive}`)],
      [`\\\\.\\${drive}\\`, noDisk(`\\\\.\\${drive}`)]
    ])
    for (const spelling of spellings) {
      const { given } = spelling
      const expected = refusedAsFolder(spelling) ? reasonOf(spelling) : byNode.get(given)
      assert.strictEqual(WindowsPaths.problemOf(given, windowsAs(fullPaths)), expected, given)
    }
  })

  it("refuses a path in the extended form whose .. Node reads out of its drive or share, into a pipe or the pipes' share", () => {
    for (
      const [given, opened] of [
        ["\\\\?\\C:\\..\\pipe\\xrio", "\\\\?\\pipe\\xrio"],
        ["\\\\?\\C:\\a\\..\\..\\pipe\\xrio", "\\\\?\\pipe\\xrio"],
        ["\\\\?\\UNC\\localhost\\C$\\..\\pipe\\xrio", "\\\\?\\UNC\\localhost\\pipe\\xrio"],
        ["\\\\?\\UNC\\localhost\\C$\\x\\..\\..\\pipe\\xrio", "\\\\?\\UNC\\localhost\\pipe\\xrio"]
      ] as const
    ) {
      assert.strictEqual(win32.toNamespacedPath(given), opened, given)
      assert.strictEqual(WindowsPaths.problemOf(given, windowsAs()), rewritten(opened), given)
    }
  })

  it("refuses a path Node opens on another drive than Windows reads it on, and takes one both read alike", () => {
    // Node reads a device path's `..` from the device's root, `\\.\`. Windows' reading stands in here as one that
    // would keep the drive, so that whichever way Windows reads it, a drive the two read differently is refused.
    const crossing = "\\\\.\\D:\\..\\C:\\x"
    const windows = windowsAs(new Map([[crossing, "\\\\.\\D:\\C:\\x"]]))
    assert.strictEqual(win32.toNamespacedPath(crossing), "\\\\.\\C:\\x")
    assert.strictEqual(
      WindowsPaths.problemOf(crossing, windows),
      "Node, which opens it, reads it as \\\\.\\C:\\x, on another drive or share than Windows reads it on, "
        + "\\\\?\\D:\\C:\\x: name it in full, without a \"..\" part"
    )
    // Where Node and Windows both read a device path's `..` to the same drive, it is taken.
    const throughPipes = "\\\\.\\pipe\\x\\..\\..\\C:\\Windows"
    assert.isUndefined(WindowsPaths.problemOf(throughPipes, windowsAs(new Map([[throughPipes, "\\\\.\\C:\\Windows"]]))))
  })

  it.prop(
    "takes a path only where Node opens it on the drive or share Windows reads it on, which is not the pipes' share",
    [
      Schema.Literals(["C:\\", "\\\\?\\C:\\", "\\\\.\\C:\\", "\\\\server\\share\\", "\\\\?\\UNC\\server\\share\\"]),
      Schema.Array(Schema.Literals(["a", "..", ".", "", "pipe", "IPC$", "D:"])).check(Schema.isMaxLength(5))
    ],
    ([root, parts]) => {
      const path = `${root}${parts.join("\\")}`
      if (WindowsPaths.problemOf(path, windowsAs()) !== undefined) return
      // Node's reading, as the extended form names it: its drive or share is the one the path starts with.
      const opened = win32.toNamespacedPath(path)
      const extended = opened.startsWith("\\\\.\\") ? `\\\\?\\${opened.slice(4)}` : opened
      const start = root.startsWith("\\\\?\\")
        ? root
        : root.startsWith("\\\\.\\")
        ? `\\\\?\\${root.slice(4)}`
        : root.startsWith("\\\\")
        ? `\\\\?\\UNC\\${root.slice(2)}`
        : `\\\\?\\${root}`
      assert.isTrue(`${extended}\\`.startsWith(start), `${path} is opened as ${opened}`)
    }
  )
})

/**
 * A name in the extended form as the contract's `folderNameOf` gives it, with
 * the root of its drive or share: the root, then parts that hold no `\`, an
 * empty one standing for a doubled separator, then separators at its end.
 */
const ExtendedName = Schema.Struct({
  share: Schema.Boolean,
  parts: Schema.Array(Schema.String).check(Schema.isMaxLength(5)),
  ending: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
})

const extendedName = ({ share, parts, ending }: typeof ExtendedName.Type) => {
  const named = parts.map((part) => part.replaceAll("\\", ""))
  const bare = share ? "\\\\?\\UNC\\server\\share" : "\\\\?\\C:"
  const rest = `${named.join("\\")}${"\\".repeat(ending)}`
  // A drive's root always ends in its separator; a share's only where more of the name follows it.
  const root = share && rest === "" ? bare : `${bare}\\`
  return { name: `${root}${rest}`, root }
}

/**
 * The table of names and the folder above each, `FolderAbove.cases.json` in the contract's tests, which the Python
 * client's tests read too, so that both clients split a name alike.
 */
const FolderAboveCases = Schema.Struct({
  description: Schema.String,
  cases: Schema.Array(Schema.Struct({
    name: Schema.String,
    path: Schema.String,
    root: Schema.String,
    above: Schema.NullOr(Schema.String)
  }))
})

describe("WindowsPaths.folderAbove", () => {
  it.prop(
    "gives the root, or a proper prefix of the name that ends just before a separator and is longer than the root",
    [Arbitrary.schema(ExtendedName)],
    ([drawn]) => {
      const { name, root } = extendedName(drawn)
      const bare = root.replace(/\\$/u, "")
      const above = WindowsPaths.folderAbove(name, root)
      if (name.replace(/\\+$/u, "").length <= bare.length) {
        assert.isUndefined(above, name)
        return
      }
      assert.isDefined(above, name)
      if (above === root) return
      assert.isTrue(name.startsWith(above) && above.length < name.length, `${above} is a proper prefix of ${name}`)
      assert.strictEqual(name[above.length], "\\", `${above} ends just before a separator of ${name}`)
      assert.isFalse(above.endsWith("\\"), `${above} keeps no separator at its end`)
      assert.isAbove(above.length, bare.length, `${above} is longer than the root ${root}`)
    }
  )

  it("reads the folder above each name of the table both clients read, as Windows splits a name in the extended form", () => {
    const table = Schema.decodeUnknownSync(FolderAboveCases, { onExcessProperty: "error" })(
      JSON.parse(readFileSync(new URL("../../contract/test/FolderAbove.cases.json", import.meta.url), "utf8"))
    )
    // More than five, so that a table that moved or lost its cases fails here rather than checking none.
    assert.isAbove(table.cases.length, 5)
    for (const { name, path, root, above } of table.cases) {
      assert.strictEqual(WindowsPaths.folderAbove(path, root), above ?? undefined, name)
    }
  })
})
