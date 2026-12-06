// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Spellings of a path the read of an entry on Windows must hold to Windows' own
 * reading: a separator at the end, parts ending in a period or a space,
 * devices' names, pipes, mailslots and `IPC$` in every form, `.`, `..`, `/` and
 * doubled separators in ordinary and extended forms, roots in every form, paths
 * not fully qualified, a long path and a stream's name. Each comes with the
 * full path Windows reads it as (`GetFullPathNameW`), as a hosted
 * `windows-2025` runner, Windows 24H2, gave it, and what the read does with it:
 * refuses it, saying why, before anything is opened, or opens one name, which
 * reads a file's bytes, a folder, or nothing. The contract's tests hold the
 * read to it with a stand-in that gives the recorded answers; the Engine's
 * tests on Windows hold it, and the rule a state directory is held to, with
 * Windows' own functions, at a place of their own, where the same entries are
 * made (`entriesAt`). The spellings are plain data, `Spellings.cases.json`
 * beside this file, each written at a place by its parts' names, so that the
 * Python SDK's tests hold its rule on a state directory to the same rows.
 */

/** The parts of a place the spellings are written at: a folder, its drive, and the pipe a test serves. */
export interface Place {
  /** The folder the entries are made in, fully qualified, as `D:\a\_temp\norm`. */
  readonly base: string
  /** Its drive, as `D:`. */
  readonly drive: string
  /** The folder with no drive, as `\a\_temp\norm`. */
  readonly rest: string
  /** The folder with `/` for each separator. */
  readonly slashed: string
  /** The drive's administrative share on this machine, as `\\localhost\D$`. */
  readonly share: string
  /** That share's name, as `D$`. */
  readonly shareName: string
  /** A pipe's name of the test's own, under `\\.\pipe\`. */
  readonly pipe: string
  /** A folder within `base` whose path, with `\long.key` after it, is longer than 260 characters. */
  readonly long: string
}

/** The place of `base`, a fully qualified folder on a drive, with `pipe`. */
export const placeOf = (base: string, pipe: string): Place => {
  const drive = base.slice(0, 2)
  const shareName = `${drive.slice(0, 1)}$`
  return {
    base,
    drive,
    rest: base.slice(2),
    slashed: base.replaceAll("\\", "/"),
    share: `\\\\localhost\\${shareName}`,
    shareName,
    pipe,
    long: `${base}${`\\${"l".repeat(40)}`.repeat(7)}`
  }
}

/**
 * What an opened name reads: a file's bytes, a folder, or nothing, where
 * Windows' open of it finds nothing and nothing is there; or nothing, and a
 * refusal, where the open finds nothing and whether anything is there
 * cannot be read: by Node, which rewrites a name given in the extended form
 * with a `.`, `..`, `/` or doubled separator, or through a share that is not
 * there.
 */
const Reads = Schema.Union([Schema.Struct({ file: Schema.String }), Schema.Literals(["Folder", "Nothing", "Unread"])])

/** What an opened name reads (`Reads`). */
export type Reads = typeof Reads.Type

/** Why a spelling is refused, before anything is opened: by the path's form, or for the share it is in. */
const refusedFor = { refused: Schema.Literals(["notFull", "noDisk", "separator"]) }
const refusedInShare = { refused: Schema.Literal("share"), share: Schema.String }
const Refusal = Schema.Union([Schema.Struct(refusedFor), Schema.Struct(refusedInShare)])

/** Why a spelling is refused (`Refusal`). */
export type Refusal = typeof Refusal.Type

/** A spelling and Windows' answer for it, with what sets it apart. */
const written = {
  given: Schema.String,
  answer: Schema.String,
  /** False where the read does not ask Windows: a path in the extended form, or one not fully qualified. */
  asked: Schema.optionalKey(Schema.Literal(false)),
  /**
   * True where the answer is a release's: a device's name with an extension or spaces, or one but the null device's,
   * which Windows 24H2 reads as a file's and an earlier Windows as the device's.
   */
  byRelease: Schema.optionalKey(Schema.Literal(true)),
  /** True where it reaches an entry through this machine's administrative share of the drive, `\\localhost\\D$`. */
  throughShare: Schema.optionalKey(Schema.Literal(true))
}

/** A spelling, Windows' answer for it, whether the read asks for that answer, and what the read does. */
const Spelling = Schema.Union([
  Schema.Struct({ ...written, ...refusedFor }),
  Schema.Struct({ ...written, ...refusedInShare }),
  Schema.Struct({ ...written, opened: Schema.String, reads: Reads })
])

/** A spelling and what the read does with it (`Spelling`). */
export type Spelling = typeof Spelling.Type

/**
 * The table, `Spellings.cases.json`: the release and the place its answers
 * were recorded at, and each spelling, written by the names of a place's
 * parts in braces, as `{base}`. Read strictly, so that a key no shape names
 * fails, a refusal's beside an opened name's among them.
 */
const Table = Schema.Struct({
  description: Schema.String,
  release: Schema.String,
  recorded: Schema.Struct({ base: Schema.String, pipe: Schema.String }),
  spellings: Schema.Array(Spelling)
})

/** The table read strictly from `text`, with `reviver` given each value as `JSON.parse` gives one. */
const tableOf = (text: string, reviver?: (key: string, value: unknown) => unknown) =>
  Schema.decodeUnknownSync(Table, { onExcessProperty: "error" })(JSON.parse(text, reviver))

/** The file's text, read once. */
const text = readFileSync(join(import.meta.dirname, "Spellings.cases.json"), "utf8")

/** The table, as the file holds it. */
const table = tableOf(text)

/**
 * The release of Windows the answers were recorded on, as Node's
 * `os.release()` gives it there. Another release may read a device's name
 * otherwise (`byRelease`).
 */
export const recordedRelease = table.release

/** The place the answers were recorded at, on the runner. */
export const recorded = placeOf(table.recorded.base, table.recorded.pipe)

/**
 * The entries the spellings reach at `place`, each file holding words that
 * name it, so that the bytes read say which file was reached: folders whose
 * names end in a period, a space or two periods beside one whose name does
 * not, each with a key file; files named as devices are, with what may
 * follow; files named `key.` and `key ` beside `key`, which an ordinary
 * path does not reach; and a file at the end of a long path.
 */
export const entriesAt = (place: Place) => {
  const { base, long } = place
  // Every folder from `base` down to `long`, each made after the one it is in.
  const parts = long.slice(base.length + 1).split("\\")
  const chain = parts.map((_, index) => `${base}\\${parts.slice(0, index + 1).join("\\")}`)
  const keyed = ["State", "State.", "State ", "State.."]
  const named = [
    "engine.key",
    "key",
    "key.",
    "key ",
    "y",
    "aux.json",
    "AUX .json",
    "AUX\u00A0.json",
    "NUL\u3000",
    "COM\u00B9",
    "COM1.txt",
    "CONIN$",
    "NUL",
    "NUL.txt",
    "CON",
    "LPT1"
  ]
  return {
    folders: [base, ...keyed.map((name) => `${base}\\${name}`), `${base}\\x`, ...chain],
    files: [
      ...keyed.map((name) => [`${base}\\${name}\\engine.key`, `key of "${name}"`] as const),
      ...named.map((name) => [`${base}\\${name}`, `file "${name}"`] as const),
      [`${long}\\long.key`, "file \"long.key\""] as const
    ]
  }
}

/**
 * The words the read refuses `spelling` with: what Windows reads it as named
 * where the read asked and the answer differs from the path given.
 */
export const reasonOf = (spelling: Spelling & Refusal): string => {
  const read = spelling.asked === false || spelling.answer === spelling.given
    ? "it"
    : `Windows reads it as ${spelling.answer}, which`
  switch (spelling.refused) {
    case "notFull":
      return "it is not fully qualified, from a drive's letter and its separator or a share's server and name, so "
        + "Windows would read it from this process's current folder or drive: name it in full"
    case "noDisk":
      return `${read} names no drive and no share, as a pipe's or another device's name does, and only a file or a `
        + "folder on a drive or a share is read"
    case "share":
      return `${read} is in the share ${
        JSON.stringify(spelling.share)
      }, through which a server gives its pipes and mailslots, not files, and only a file or a folder is read`
    case "separator":
      return `${read} ends in a separator, which asks for a folder, though through a share Windows opens a file by `
        + "such a name: name it without that end"
    default:
      return spelling satisfies never
  }
}

/**
 * `template` at `place`: each name of a place's part in braces, as `{base}`,
 * replaced by that part. A name no part has is left as it is, and fails the
 * comparison that reads it.
 */
const at = (place: Place, template: string) => {
  const parts = new Map(Object.entries(place))
  return template.replace(/\{(\w+)\}/gu, (name, part: string) => parts.get(part) ?? name)
}

/** Every spelling at `place`, in the order the runner read them: the table read again, each text written at `place`. */
export const spellingsAt = (place: Place): ReadonlyArray<Spelling> =>
  tableOf(text, (_key, value) => (typeof value === "string" ? at(place, value) : value)).spellings
