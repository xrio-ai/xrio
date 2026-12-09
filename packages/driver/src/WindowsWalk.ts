// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What an entry opened as itself is: a directory, a link or a junction, or
 * anything else, a file.
 */
export type EntryKind = "directory" | "link" | "file"

/**
 * What the walk asks of Windows, each through a handle, never by a path. The
 * driver gives Windows' own calls (`UserDataDir`); a test gives stand-ins.
 */
export interface WalkCalls {
  /**
   * Opens the entry named `name`, UTF-16 as Windows holds it, in the
   * directory open as `parent`, relative to that handle, as itself, never
   * through a link or a junction, sharing no removal, so that while the
   * handle is open no other process can rename, remove or replace it. Gives
   * its handle, or undefined where it cannot be opened.
   */
  readonly open: (parent: bigint, name: Buffer) => bigint | undefined
  /** What the entry open as `handle` is, read through it; undefined where that cannot be read. */
  readonly kindOf: (handle: bigint) => EntryKind | undefined
  /**
   * Reads into `listing` the next of the entries of the directory open as
   * `handle`, from its first where `restart`, as `FILE_FULL_DIR_INFO`
   * records (`directoryNames`); false at the listing's end, or on a failure,
   * which Windows gives no way here to tell from it.
   */
  readonly list: (handle: bigint, restart: boolean, listing: Buffer) => boolean
  /** Asks Windows to remove the entry open as `handle` once the handle closes; whether it agreed. */
  readonly remove: (handle: bigint) => boolean
  /** Closes `handle`. */
  readonly close: (handle: bigint) => void
}

/** Where, in a `FILE_FULL_DIR_INFO` record, its name's length in bytes, then the name itself, are. */
const NAME_LENGTH_AT = 60
const NAME_AT = 68

/** Room for many entries a call, and for the longest name Windows allows, 255 UTF-16 units. */
const LISTING_SIZE = 64 * 1024

const DOT = Buffer.from(".", "utf16le")
const DOT_DOT = Buffer.from("..", "utf16le")

/**
 * The names in one part of a directory's listing, `listing`, as Windows
 * writes it: `FILE_FULL_DIR_INFO` records, each with the offset of the next
 * at its start, 0 for the last, and its name's length in bytes, then the
 * name, further in. Each name is copied out as Windows holds it, UTF-16 never
 * decoded, so that a name a decoding would change, as one with an unpaired
 * surrogate, which Node's own listing of a directory gives with U+FFFD in its
 * place, is kept as itself; `.` and `..` are left out.
 */
export const directoryNames = (listing: Buffer): Array<Buffer> => {
  const names: Array<Buffer> = []
  for (let at = 0;;) {
    const length = listing.readUInt32LE(at + NAME_LENGTH_AT)
    const name = Buffer.from(listing.subarray(at + NAME_AT, at + NAME_AT + length))
    if (!name.equals(DOT) && !name.equals(DOT_DOT)) names.push(name)
    const next = listing.readUInt32LE(at)
    if (next === 0) return names
    at += next
  }
}

/**
 * The names the directory open as `handle` holds, read through `calls`
 * (`directoryNames`). A failure ends the listing early, as its end does
 * (`WalkCalls.list`): what it did not give is never removed, and the
 * directory's own removal, which Windows refuses while anything is in it,
 * fails.
 */
const namesIn = (calls: Pick<WalkCalls, "list">, handle: bigint): Array<Buffer> => {
  const names: Array<Buffer> = []
  const listing = Buffer.alloc(LISTING_SIZE)
  for (let restart = true; calls.list(handle, restart, listing); restart = false) {
    names.push(...directoryNames(listing))
  }
  return names
}

/**
 * A directory the walk is in (`removedAll`): the one open as `directory`,
 * its names, the next of them to remove, and whether each so far went; with
 * its own handle, to remove and close once it is empty, but for the
 * directory the walk started in, which its caller holds.
 */
interface Frame {
  readonly directory: bigint
  names: ReadonlyArray<Buffer>
  next: number
  all: boolean
  readonly own: boolean
}

/**
 * Removes the entries named `names` of the directory open as `directory`,
 * through `calls`, each opened by its name relative to its parent's handle,
 * as itself (`WalkCalls.open`): a file, a link or a junction at once, never
 * followed; a directory once each entry its listing gives (`namesIn`) is
 * removed, the same way. Each directory the walk is in stays open, its
 * handle sharing no removal, until it is removed, so that nothing on the way
 * to an entry can be moved away or replaced, and no entry is ever reached by
 * a path. The walk keeps its own stack, so that a tree of any depth is
 * walked, and closes every handle it opened, should a call throw too. Says
 * whether every entry went: one that does not is left, with the directories
 * above it, and the others still go.
 */
export const removedAll = (calls: WalkCalls, directory: bigint, names: ReadonlyArray<Buffer>): boolean => {
  const stack: Array<Frame> = [{ directory, names, next: 0, all: true, own: false }]
  try {
    for (;;) {
      const frame = stack.at(-1)
      if (frame === undefined) return false
      const name = frame.names[frame.next]
      if (name !== undefined) {
        frame.next += 1
        const child = calls.open(frame.directory, name)
        if (child === undefined) {
          frame.all = false
          continue
        }
        let entered = false
        try {
          const kind = calls.kindOf(child)
          if (kind === "directory") {
            // On the stack before its listing, so that a listing that throws still closes it.
            const inner: Frame = { directory: child, names: [], next: 0, all: true, own: true }
            stack.push(inner)
            entered = true
            inner.names = namesIn(calls, child)
          } else if (kind === undefined || !calls.remove(child)) {
            frame.all = false
          }
        } finally {
          if (!entered) calls.close(child)
        }
        continue
      }
      stack.pop()
      if (!frame.own) return frame.all
      try {
        const parent = stack.at(-1)
        if (parent !== undefined && (!frame.all || !calls.remove(frame.directory))) parent.all = false
      } finally {
        calls.close(frame.directory)
      }
    }
  } finally {
    for (const frame of stack) if (frame.own) calls.close(frame.directory)
  }
}

/**
 * Empties a launch's directory, open as `directory`, through `calls`
 * (`removedAll`): every entry its listing gives but its launcher's file,
 * named `marker`, then that file, last, once everything else has gone, so
 * that a removal cut short, or refused for an entry some process still
 * holds, keeps it. The file is the entry of exactly that name, as the
 * launcher creates it: another of the same name but its case, which a
 * directory with names of case of their own can hold beside it, is an
 * ordinary entry, removed before it. Says whether it emptied the directory:
 * false where an entry was left, or where the listing gave no such file,
 * which shows it ended early.
 */
export const emptiedLaunchDirectory = (calls: WalkCalls, directory: bigint, marker: Buffer): boolean => {
  const names = namesIn(calls, directory)
  const markers = names.filter((name) => name.equals(marker))
  if (markers.length === 0) return false
  return removedAll(calls, directory, names.filter((name) => !name.equals(marker))) &&
    removedAll(calls, directory, markers)
}
