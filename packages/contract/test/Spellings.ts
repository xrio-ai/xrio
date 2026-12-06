// SPDX-License-Identifier: MIT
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
 * tests on Windows hold it with Windows' own functions, at a place of their
 * own, where the same entries are made (`entriesAt`).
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
 * The release of Windows the answers were recorded on, as Node's
 * `os.release()` gives it there. Another release may read a device's name
 * otherwise (`byRelease`).
 */
export const recordedRelease = "10.0.26100"

/** The place the answers were recorded at, on the runner. */
export const recorded = placeOf("D:\\a\\_temp\\norm", "xrio-norm-312174522")

/**
 * What an opened name reads: a file's bytes, a folder, or nothing, where
 * Windows' open of it finds nothing and nothing is there; or nothing, and a
 * refusal, where the open finds nothing and whether anything is there
 * cannot be read: by Node, which rewrites a name given in the extended form
 * with a `.`, `..`, `/` or doubled separator, or through a share that is not
 * there.
 */
export type Reads = { readonly file: string } | "Folder" | "Nothing" | "Unread"

/** Why a spelling is refused, before anything is opened. */
export type Refusal =
  | { readonly refused: "notFull" | "noDisk" | "separator" }
  | { readonly refused: "share"; readonly share: string }

/** A spelling, Windows' answer for it, whether the read asks for that answer, and what the read does. */
export type Spelling =
  & {
    readonly given: string
    readonly answer: string
    /** False where the read does not ask Windows: a path in the extended form, or one not fully qualified. */
    readonly asked?: false
    /**
     * True where the answer is a release's: a device's name with an extension or spaces, or one but the null device's,
     * which Windows 24H2 reads as a file's and an earlier Windows as the device's.
     */
    readonly byRelease?: true
    /** True where it reaches an entry through this machine's administrative share of the drive, `\\localhost\\D$`. */
    readonly throughShare?: true
  }
  & (Refusal | { readonly opened: string; readonly reads: Reads })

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

/** Every spelling at `place`, in the order the runner read them. */
export const spellingsAt = (place: Place): ReadonlyArray<Spelling> => {
  const { base, drive, rest, slashed, share, shareName, pipe, long } = place
  return [
    {
      given: `${base}\\State\\engine.key`,
      answer: `${base}\\State\\engine.key`,
      opened: `\\\\?\\${base}\\State\\engine.key`,
      reads: { file: "key of \"State\"" }
    },
    {
      given: `${base}\\State.\\engine.key`,
      answer: `${base}\\State\\engine.key`,
      opened: `\\\\?\\${base}\\State\\engine.key`,
      reads: { file: "key of \"State\"" }
    },
    {
      given: `${base}\\State \\engine.key`,
      answer: `${base}\\State \\engine.key`,
      opened: `\\\\?\\${base}\\State \\engine.key`,
      reads: { file: "key of \"State \"" }
    },
    {
      given: `${base}\\State..\\engine.key`,
      answer: `${base}\\State..\\engine.key`,
      opened: `\\\\?\\${base}\\State..\\engine.key`,
      reads: { file: "key of \"State..\"" }
    },
    { given: `${base}\\State.`, answer: `${base}\\State`, opened: `\\\\?\\${base}\\State`, reads: "Folder" },
    { given: `${base}\\State `, answer: `${base}\\State`, opened: `\\\\?\\${base}\\State`, reads: "Folder" },
    { given: `${base}\\key`, answer: `${base}\\key`, opened: `\\\\?\\${base}\\key`, reads: { file: "file \"key\"" } },
    { given: `${base}\\key.`, answer: `${base}\\key`, opened: `\\\\?\\${base}\\key`, reads: { file: "file \"key\"" } },
    { given: `${base}\\key `, answer: `${base}\\key`, opened: `\\\\?\\${base}\\key`, reads: { file: "file \"key\"" } },
    {
      given: `${base}\\key. .`,
      answer: `${base}\\key`,
      opened: `\\\\?\\${base}\\key`,
      reads: { file: "file \"key\"" }
    },
    { given: `${base}\\engine.key\\`, answer: `${base}\\engine.key\\`, refused: "separator" },
    { given: `${base}\\engine.key/`, answer: `${base}\\engine.key\\`, refused: "separator" },
    { given: `${base}\\State\\`, answer: `${base}\\State\\`, refused: "separator" },
    { given: `${base}\\State\\\\`, answer: `${base}\\State\\`, refused: "separator" },
    {
      given: `\\\\?\\${base}\\engine.key\\`,
      answer: `\\\\?\\${base}\\engine.key\\`,
      asked: false,
      refused: "separator"
    },
    { given: `\\\\.\\${base}\\engine.key\\`, answer: `\\\\.\\${base}\\engine.key\\`, refused: "separator" },
    { given: `${share}${rest}\\engine.key\\`, answer: `${share}${rest}\\engine.key\\`, refused: "separator" },
    {
      byRelease: true,
      given: `${base}\\aux.json`,
      answer: `${base}\\aux.json`,
      opened: `\\\\?\\${base}\\aux.json`,
      reads: { file: "file \"aux.json\"" }
    },
    {
      byRelease: true,
      given: `${base}\\AUX .json`,
      answer: `${base}\\AUX .json`,
      opened: `\\\\?\\${base}\\AUX .json`,
      reads: { file: "file \"AUX .json\"" }
    },
    {
      given: `${base}\\AUX\u00A0.json`,
      answer: `${base}\\AUX\u00A0.json`,
      opened: `\\\\?\\${base}\\AUX\u00A0.json`,
      reads: { file: "file \"AUX\u00A0.json\"" }
    },
    {
      given: `${base}\\NUL\u3000`,
      answer: `${base}\\NUL\u3000`,
      opened: `\\\\?\\${base}\\NUL\u3000`,
      reads: { file: "file \"NUL\u3000\"" }
    },
    {
      byRelease: true,
      given: `${base}\\COM\u00B9`,
      answer: `${base}\\COM\u00B9`,
      opened: `\\\\?\\${base}\\COM\u00B9`,
      reads: { file: "file \"COM\u00B9\"" }
    },
    {
      byRelease: true,
      given: `${base}\\COM1.txt`,
      answer: `${base}\\COM1.txt`,
      opened: `\\\\?\\${base}\\COM1.txt`,
      reads: { file: "file \"COM1.txt\"" }
    },
    {
      byRelease: true,
      given: `${base}\\CONIN$`,
      answer: `${base}\\CONIN$`,
      opened: `\\\\?\\${base}\\CONIN$`,
      reads: { file: "file \"CONIN$\"" }
    },
    { given: `${base}\\NUL`, answer: `\\\\.\\NUL`, refused: "noDisk" },
    {
      byRelease: true,
      given: `${base}\\NUL.txt`,
      answer: `${base}\\NUL.txt`,
      opened: `\\\\?\\${base}\\NUL.txt`,
      reads: { file: "file \"NUL.txt\"" }
    },
    {
      given: `${base}\\CON`,
      byRelease: true,
      answer: `${base}\\CON`,
      opened: `\\\\?\\${base}\\CON`,
      reads: { file: "file \"CON\"" }
    },
    {
      byRelease: true,
      given: `${base}\\LPT1`,
      answer: `${base}\\LPT1`,
      opened: `\\\\?\\${base}\\LPT1`,
      reads: { file: "file \"LPT1\"" }
    },
    { given: `${base}\\nul.`, answer: `\\\\.\\nul`, refused: "noDisk" },
    { given: `${base}\\NUL `, answer: `\\\\.\\NUL`, refused: "noDisk" },
    {
      byRelease: true,
      given: `${base}\\AUX  .json`,
      answer: `${base}\\AUX  .json`,
      opened: `\\\\?\\${base}\\AUX  .json`,
      reads: "Nothing"
    },
    {
      given: `${base}\\State\\CON\\engine.key`,
      answer: `${base}\\State\\CON\\engine.key`,
      opened: `\\\\?\\${base}\\State\\CON\\engine.key`,
      reads: "Nothing"
    },
    { given: `\\\\.\\pipe\\${pipe}`, answer: `\\\\.\\pipe\\${pipe}`, refused: "noDisk" },
    { given: `//./pipe/${pipe}`, answer: `\\\\.\\pipe\\${pipe}`, refused: "noDisk" },
    { given: `\\\\?\\pipe\\${pipe}`, answer: `\\\\?\\pipe\\${pipe}`, asked: false, refused: "noDisk" },
    { given: `\\??\\pipe\\${pipe}`, answer: `${drive}\\??\\pipe\\${pipe}`, asked: false, refused: "notFull" },
    {
      given: `\\\\?\\GLOBALROOT\\Device\\NamedPipe\\${pipe}`,
      answer: `\\\\?\\GLOBALROOT\\Device\\NamedPipe\\${pipe}`,
      asked: false,
      refused: "noDisk"
    },
    { given: `\\\\localhost\\pipe\\${pipe}`, answer: `\\\\localhost\\pipe\\${pipe}`, refused: "share", share: "pipe" },
    { given: `//localhost/pipe/${pipe}`, answer: `\\\\localhost\\pipe\\${pipe}`, refused: "share", share: "pipe" },
    { given: `\\\\LOCALHOST\\PIPE\\${pipe}`, answer: `\\\\LOCALHOST\\PIPE\\${pipe}`, refused: "share", share: "PIPE" },
    {
      given: `\\\\localhost\\pipe.\\${pipe}`,
      answer: `\\\\localhost\\pipe.\\${pipe}`,
      opened: `\\\\?\\UNC\\localhost\\pipe.\\${pipe}`,
      reads: "Unread"
    },
    {
      given: `\\\\localhost\\pipe \\${pipe}`,
      answer: `\\\\localhost\\pipe \\${pipe}`,
      opened: `\\\\?\\UNC\\localhost\\pipe \\${pipe}`,
      reads: "Unread"
    },
    { given: `\\\\127.0.0.1\\pipe\\${pipe}`, answer: `\\\\127.0.0.1\\pipe\\${pipe}`, refused: "share", share: "pipe" },
    {
      given: `\\\\?\\UNC\\localhost\\pipe\\${pipe}`,
      answer: `\\\\?\\UNC\\localhost\\pipe\\${pipe}`,
      asked: false,
      refused: "share",
      share: "pipe"
    },
    {
      given: `\\\\.\\UNC\\localhost\\pipe\\${pipe}`,
      answer: `\\\\.\\UNC\\localhost\\pipe\\${pipe}`,
      refused: "share",
      share: "pipe"
    },
    { given: `\\\\localhost\\IPC$\\${pipe}`, answer: `\\\\localhost\\IPC$\\${pipe}`, refused: "share", share: "IPC$" },
    { given: `\\\\.\\mailslot\\xrio-probe`, answer: `\\\\.\\mailslot\\xrio-probe`, refused: "noDisk" },
    {
      given: `\\\\localhost\\mailslot\\xrio-probe`,
      answer: `\\\\localhost\\mailslot\\xrio-probe`,
      refused: "share",
      share: "mailslot"
    },
    { given: `\\\\.\\${drive}`, answer: `\\\\.\\${drive}`, refused: "noDisk" },
    { given: `\\\\?\\${drive}`, answer: `\\\\?\\${drive}`, asked: false, refused: "noDisk" },
    { given: `\\\\.\\NUL`, answer: `\\\\.\\NUL`, refused: "noDisk" },
    { given: `\\\\.\\CONIN$`, answer: `\\\\.\\CONIN$`, refused: "noDisk" },
    {
      given: `${base}\\State\\..\\State\\engine.key`,
      answer: `${base}\\State\\engine.key`,
      opened: `\\\\?\\${base}\\State\\engine.key`,
      reads: { file: "key of \"State\"" }
    },
    {
      given: `${base}\\x\\..\\engine.key`,
      answer: `${base}\\engine.key`,
      opened: `\\\\?\\${base}\\engine.key`,
      reads: { file: "file \"engine.key\"" }
    },
    {
      given: `${base}\\.\\engine.key`,
      answer: `${base}\\engine.key`,
      opened: `\\\\?\\${base}\\engine.key`,
      reads: { file: "file \"engine.key\"" }
    },
    {
      given: `${base}\\\\engine.key`,
      answer: `${base}\\engine.key`,
      opened: `\\\\?\\${base}\\engine.key`,
      reads: { file: "file \"engine.key\"" }
    },
    {
      given: `${slashed}/engine.key`,
      answer: `${base}\\engine.key`,
      opened: `\\\\?\\${base}\\engine.key`,
      reads: { file: "file \"engine.key\"" }
    },
    {
      given: `\\\\?\\${base}\\x\\..\\y`,
      answer: `\\\\?\\${base}\\y`,
      asked: false,
      opened: `\\\\?\\${base}\\x\\..\\y`,
      reads: "Unread"
    },
    { given: `\\\\?\\${slashed}/y`, answer: `\\\\?\\${base}\\y`, asked: false, refused: "noDisk" },
    {
      given: `\\\\?\\${base}\\\\y`,
      answer: `\\\\?\\${base}\\y`,
      asked: false,
      opened: `\\\\?\\${base}\\\\y`,
      reads: "Unread"
    },
    {
      given: `\\\\?\\${base}\\.\\y`,
      answer: `\\\\?\\${base}\\y`,
      asked: false,
      opened: `\\\\?\\${base}\\.\\y`,
      reads: "Unread"
    },
    {
      given: `\\\\.\\${base}\\x\\..\\y`,
      answer: `\\\\.\\${base}\\y`,
      opened: `\\\\?\\${base}\\y`,
      reads: { file: "file \"y\"" }
    },
    {
      given: `\\\\?\\${base}\\State.\\engine.key`,
      answer: `\\\\?\\${base}\\State\\engine.key`,
      asked: false,
      opened: `\\\\?\\${base}\\State.\\engine.key`,
      reads: { file: "key of \"State.\"" }
    },
    {
      given: `\\??\\${base}\\engine.key`,
      answer: `${drive}\\??\\${base}\\engine.key`,
      asked: false,
      refused: "notFull"
    },
    { given: `${drive}\\`, answer: `${drive}\\`, opened: `\\\\?\\${drive}\\`, reads: "Folder" },
    { given: `${drive}/`, answer: `${drive}\\`, opened: `\\\\?\\${drive}\\`, reads: "Folder" },
    {
      given: `\\\\?\\${drive}\\`,
      answer: `\\\\?\\${drive}\\`,
      asked: false,
      opened: `\\\\?\\${drive}\\`,
      reads: "Folder"
    },
    { given: `\\\\.\\${drive}\\`, answer: `\\\\.\\${drive}\\`, opened: `\\\\?\\${drive}\\`, reads: "Folder" },
    { throughShare: true, given: share, answer: share, opened: `\\\\?\\UNC\\localhost\\${shareName}`, reads: "Folder" },
    {
      throughShare: true,
      given: `${share}\\`,
      answer: `${share}\\`,
      opened: `\\\\?\\UNC\\localhost\\${shareName}\\`,
      reads: "Folder"
    },
    {
      throughShare: true,
      given: `\\\\?\\UNC\\localhost\\${shareName}`,
      answer: `\\\\?\\UNC\\localhost\\${shareName}`,
      asked: false,
      opened: `\\\\?\\UNC\\localhost\\${shareName}`,
      reads: "Folder"
    },
    {
      throughShare: true,
      given: `\\\\?\\UNC\\localhost\\${shareName}\\`,
      answer: `\\\\?\\UNC\\localhost\\${shareName}\\`,
      asked: false,
      opened: `\\\\?\\UNC\\localhost\\${shareName}\\`,
      reads: "Folder"
    },
    {
      throughShare: true,
      given: `\\\\.\\UNC\\localhost\\${shareName}\\`,
      answer: `\\\\.\\UNC\\localhost\\${shareName}\\`,
      opened: `\\\\?\\UNC\\localhost\\${shareName}\\`,
      reads: "Folder"
    },
    {
      throughShare: true,
      given: `${share}${rest}\\engine.key`,
      answer: `${share}${rest}\\engine.key`,
      opened: `\\\\?\\UNC\\localhost\\${shareName}${rest}\\engine.key`,
      reads: { file: "file \"engine.key\"" }
    },
    {
      throughShare: true,
      given: `\\\\?\\UNC\\localhost\\${shareName}${rest}\\engine.key`,
      answer: `\\\\?\\UNC\\localhost\\${shareName}${rest}\\engine.key`,
      asked: false,
      opened: `\\\\?\\UNC\\localhost\\${shareName}${rest}\\engine.key`,
      reads: { file: "file \"engine.key\"" }
    },
    { given: `${drive}engine.key`, answer: `${base}\\engine.key`, asked: false, refused: "notFull" },
    { given: `${rest}\\engine.key`, answer: `${base}\\engine.key`, asked: false, refused: "notFull" },
    { given: `engine.key`, answer: `${base}\\engine.key`, asked: false, refused: "notFull" },
    {
      given: `${long}\\long.key`,
      answer: `${long}\\long.key`,
      opened: `\\\\?\\${long}\\long.key`,
      reads: { file: "file \"long.key\"" }
    },
    {
      given: `${base}\\engine.key::$DATA`,
      answer: `${base}\\engine.key::$DATA`,
      opened: `\\\\?\\${base}\\engine.key::$DATA`,
      reads: { file: "file \"engine.key\"" }
    }
  ]
}
