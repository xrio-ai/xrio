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
  /**
   * Creates a file named `name`, UTF-16 as Windows holds it, in the
   * directory open as `parent`, relative to that handle, never opening an
   * entry already at that name, and closes it; whether it created one.
   */
  readonly create: (parent: bigint, name: Buffer) => boolean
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
 * The launcher's file of the directory open as `directory`, whose names are
 * `names`, opened through `calls` relative to that handle: the entry of
 * exactly the name `marker`, as the launcher creates it, and only where it
 * is a file, as its handle shows; its handle, which shares no removal, or
 * undefined, the handle closed otherwise, should a call throw too. An entry
 * of the same name but its case, which a directory with
 * names of case of their own can hold beside it, or which a directory
 * without them gives for that name, is no launcher's file.
 */
const launcherFileIn = (
  calls: WalkCalls,
  directory: bigint,
  names: ReadonlyArray<Buffer>,
  marker: Buffer
): bigint | undefined => {
  if (!names.some((name) => name.equals(marker))) return undefined
  const handle = calls.open(directory, marker)
  if (handle === undefined) return undefined
  let handedOn = false
  try {
    handedOn = calls.kindOf(handle) === "file"
    return handedOn ? handle : undefined
  } finally {
    if (!handedOn) calls.close(handle)
  }
}

/**
 * Whether the directory open as `directory` holds its launcher's file,
 * named `marker` (`launcherFileIn`), read through `calls`: what shows it a
 * launch's.
 */
export const holdsLauncherFile = (calls: WalkCalls, directory: bigint, marker: Buffer): boolean => {
  const handle = launcherFileIn(calls, directory, namesIn(calls, directory), marker)
  if (handle === undefined) return false
  calls.close(handle)
  return true
}

/**
 * How a launch's directory's removal went (`removedLaunchDirectory`):
 * - `removed`: emptied, and Windows agreed to remove the directory itself;
 * - `unmarked`: it holds no launcher's file, and nothing in it was touched;
 * - `notEmptied`: an entry was left, or its listing ended early, and its
 *   launcher's file kept;
 * - `refused`: emptied, but Windows refused to remove the directory itself,
 *   as where an entry was put in it after it was listed, and its launcher's
 *   file was created again;
 * - `refusedUnmarked`: the same, but the launcher's file could not be
 *   created again.
 */
export type LaunchRemoval = "removed" | "unmarked" | "notEmptied" | "refused" | "refusedUnmarked"

/**
 * Removes a launch's directory, open as `directory`, through `calls`, in one
 * step that no other work of its caller's thread comes into: first its
 * launcher's file, named `marker` (`launcherFileIn`), is opened and held,
 * and where there is none, nothing is touched; then every other entry its
 * listing gives goes (`removedAll`); then that very file, through the handle
 * held since; then the directory itself, through its own handle, Windows
 * removing it as that handle closes, and only once it is empty, so that an
 * entry put in it after it was listed, as by a writer that finishes late, is
 * never removed unread. Where Windows refuses that, the launcher's file is
 * created again in it, relative to its handle, so that a later launch knows
 * it as a launch's and finishes it. A removal refused for an entry some
 * process still holds keeps the launcher's file, for the same reason. Says
 * how it went (`LaunchRemoval`).
 */
export const removedLaunchDirectory = (calls: WalkCalls, directory: bigint, marker: Buffer): LaunchRemoval => {
  const names = namesIn(calls, directory)
  const held = launcherFileIn(calls, directory, names, marker)
  if (held === undefined) return "unmarked"
  let emptied = false
  try {
    emptied = removedAll(calls, directory, names.filter((name) => !name.equals(marker))) && calls.remove(held)
  } finally {
    calls.close(held)
  }
  if (!emptied) return "notEmptied"
  if (calls.remove(directory)) return "removed"
  return calls.create(directory, marker) ? "refused" : "refusedUnmarked"
}
