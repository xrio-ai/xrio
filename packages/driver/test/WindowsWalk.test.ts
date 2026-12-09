// SPDX-License-Identifier: AGPL-3.0-only
// The walk that removes a launch's directory on Windows, through a stand-in
// for Windows' calls that holds a tree in memory, so that it runs on every
// system; the Windows job runs the walk through Windows' own calls
// (`WindowsAbandoned.test.ts`).
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { openEntry } from "../src/WindowsDirectory.ts"
import {
  directoryNames,
  type EntryKind,
  holdsLauncherFile,
  removedAll,
  removedLaunchDirectory,
  type WalkCalls
} from "../src/WindowsWalk.ts"

/** Where, in a `FILE_FULL_DIR_INFO` record, its name's length in bytes, then the name itself, are. */
const nameLengthAt = 60
const nameAt = 68

/**
 * One part of a directory's listing as Windows writes it: a
 * `FILE_FULL_DIR_INFO` record for each name, each starting on 8 bytes, with
 * `padding[i]` times 8 bytes more after the `i`th, and the offset of the next
 * at its start, 0 for the last; the other fields hold bytes no reader uses.
 */
const listingOf = (names: ReadonlyArray<Buffer>, padding: ReadonlyArray<number> = []) => {
  const sizes = names.map((name, index) => Math.ceil((nameAt + name.byteLength) / 8) * 8 + 8 * (padding[index] ?? 0))
  const listing = Buffer.alloc(sizes.reduce((total, size) => total + size, 0), 0xa5)
  let at = 0
  names.forEach((name, index) => {
    const size = sizes[index] ?? 0
    listing.writeUInt32LE(index === names.length - 1 ? 0 : size, at)
    listing.writeUInt32LE(name.byteLength, at + nameLengthAt)
    name.copy(listing, at + nameAt)
    at += size
  })
  return listing
}

const wide = (name: string) => Buffer.from(name, "utf16le")

// Any name Windows can hold, UTF-16 units of any value, an unpaired surrogate's too, but `.` and `..`.
const Unit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }))
const Name = Schema.Array(Unit).check(Schema.isMinLength(1), Schema.isMaxLength(255))
const Names = Schema.Array(Name).check(Schema.isMinLength(1), Schema.isMaxLength(40))
const Cuts = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 40 }))).check(Schema.isMaxLength(5))
const Padding = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))).check(
  Schema.isMaxLength(40)
)

const nameOf = (units: ReadonlyArray<number>) => {
  const name = Buffer.alloc(units.length * 2)
  units.forEach((unit, index) => name.writeUInt16LE(unit, index * 2))
  return name
}

describe("directoryNames", () => {
  it.prop(
    "reads every name of a listing as Windows holds it, byte for byte, however the listing is cut into parts and padded",
    [Names, Cuts, Padding],
    ([units, cuts, padding]) => {
      const names = units.map(nameOf).filter((name) => !name.equals(wide(".")) && !name.equals(wide("..")))
      if (names.length === 0) return
      const bounds = [...new Set([0, ...cuts.filter((cut) => cut < names.length), names.length])].toSorted((a, b) =>
        a - b
      )
      const parts = bounds.slice(1).map((end, index) => names.slice(bounds[index], end)).filter((part) =>
        part.length > 0
      )
      const read = parts.flatMap((part) => directoryNames(listingOf(part, padding)))
      assert.deepStrictEqual(read.map((name) => name.toString("hex")), names.map((name) => name.toString("hex")))
    }
  )

  it("leaves out . and .., wherever they are", () => {
    const listing = listingOf([wide("."), wide("a"), wide(".."), wide("..b")])
    assert.deepStrictEqual(directoryNames(listing).map((name) => name.toString("utf16le")), ["a", "..b"])
  })
})

/** An entry of the stand-in's tree: a directory's entries by name, as Windows holds it, in hex. */
interface Entry {
  readonly kind: EntryKind
  readonly entries: Map<string, Entry>
}

const directory = (): Entry => ({ kind: "directory", entries: new Map() })
const file = (): Entry => ({ kind: "file", entries: new Map() })

/**
 * Windows' calls as the walk asks them, over a tree in memory, as Windows
 * gives them: each open by a name in a directory open as a handle; a
 * directory's names in one part of a listing, with `.` and `..`; a removal
 * that Windows refuses for a directory that is not empty, and for a name
 * `refuses` holds, the root's being empty, and that takes the entry once its
 * handle closes; and a file's creation, never over an entry already at its
 * name, which it refuses where `refusesCreation`. It counts the handles it
 * gave and those closed, and records the names it removed, in order.
 */
const standIn = (root: Entry, refuses: ReadonlySet<string> = new Set(), refusesCreation = false) => {
  const open = new Map<bigint, { readonly entry: Entry; readonly parent: Entry | undefined; readonly name: string }>()
  const removing = new Set<bigint>()
  const removed: Array<string> = []
  let next = 1n
  let given = 0
  let closed = 0
  const rootHandle = next++
  open.set(rootHandle, { entry: root, parent: undefined, name: "" })
  const calls: WalkCalls = {
    open: (parent, name) => {
      const held = open.get(parent)
      const entry = held?.entry.entries.get(name.toString("hex"))
      if (held === undefined || entry === undefined) return undefined
      const handle = next++
      given += 1
      open.set(handle, { entry, parent: held.entry, name: name.toString("hex") })
      return handle
    },
    kindOf: (handle) => open.get(handle)?.entry.kind,
    list: (handle, restart, listing) => {
      const held = open.get(handle)
      if (!restart || held === undefined) return false
      const names = [wide("."), wide(".."), ...[...held.entry.entries.keys()].map((hex) => Buffer.from(hex, "hex"))]
      listingOf(names).copy(listing)
      return true
    },
    remove: (handle) => {
      const held = open.get(handle)
      if (held === undefined || held.entry.entries.size > 0 || refuses.has(held.name)) return false
      removing.add(handle)
      return true
    },
    close: (handle) => {
      const held = open.get(handle)
      if (held === undefined) throw new Error(`closed twice, or never given: ${handle}`)
      open.delete(handle)
      closed += 1
      if (removing.delete(handle)) {
        held.parent?.entries.delete(held.name)
        removed.push(Buffer.from(held.name, "hex").toString("utf16le"))
      }
    },
    create: (parent, name) => {
      const held = open.get(parent)
      if (refusesCreation || held === undefined || held.entry.entries.has(name.toString("hex"))) return false
      held.entry.entries.set(name.toString("hex"), file())
      return true
    }
  }
  return { calls, rootHandle, removed, counts: () => ({ given, closed }) }
}

const hex = (name: string) => wide(name).toString("hex")

describe("removedLaunchDirectory", () => {
  it("removes the launcher's file last, by its exact name, an entry of the same name but its case before it, then the directory", () => {
    const root = directory()
    root.entries.set(hex("XRIO-LAUNCHER"), file())
    root.entries.set(hex("xrio-launcher"), file())
    root.entries.set(hex("user-data"), directory())
    const { calls, counts, removed, rootHandle } = standIn(root)

    assert.strictEqual(removedLaunchDirectory(calls, rootHandle, wide("xrio-launcher")), "removed")
    assert.strictEqual(removed.at(-1), "xrio-launcher")
    assert.sameMembers(removed, ["XRIO-LAUNCHER", "xrio-launcher", "user-data"])
    const { given, closed } = counts()
    assert.strictEqual(closed, given, "every handle it opened is closed")
  })

  it("keeps the launcher's file where an entry of the same name but its case is refused", () => {
    const root = directory()
    root.entries.set(hex("XRIO-LAUNCHER"), file())
    root.entries.set(hex("xrio-launcher"), file())
    const { calls, removed, rootHandle } = standIn(root, new Set([hex("XRIO-LAUNCHER")]))

    assert.strictEqual(removedLaunchDirectory(calls, rootHandle, wide("xrio-launcher")), "notEmptied")
    assert.deepStrictEqual(removed, [])
    assert.isTrue(root.entries.has(hex("xrio-launcher")), "the launcher's file stays")
  })

  it("touches nothing where the listing gives no launcher's file, but one of the same name and another case", () => {
    const root = directory()
    root.entries.set(hex("XRIO-LAUNCHER"), file())
    root.entries.set(hex("user-data"), directory())
    const { calls, removed, rootHandle } = standIn(root)

    assert.strictEqual(removedLaunchDirectory(calls, rootHandle, wide("xrio-launcher")), "unmarked")
    assert.isFalse(holdsLauncherFile(calls, rootHandle, wide("xrio-launcher")))
    assert.deepStrictEqual(removed, [])
  })

  it("touches nothing where the entry at the launcher's file's name is a directory, and keeps what is in it", () => {
    const root = directory()
    const marker = directory()
    marker.entries.set(hex("kept"), file())
    root.entries.set(hex("xrio-launcher"), marker)
    root.entries.set(hex("user-data"), directory())
    const { calls, counts, removed, rootHandle } = standIn(root)

    assert.strictEqual(removedLaunchDirectory(calls, rootHandle, wide("xrio-launcher")), "unmarked")
    assert.isFalse(holdsLauncherFile(calls, rootHandle, wide("xrio-launcher")))
    assert.deepStrictEqual(removed, [])
    assert.isTrue(marker.entries.has(hex("kept")), "what is in it stays")
    const { given, closed } = counts()
    assert.strictEqual(closed, given, "every handle it opened is closed")
  })

  it("closes the launcher's file's handle when reading what it is throws", () => {
    const root = directory()
    root.entries.set(hex("xrio-launcher"), file())
    const { calls, counts, rootHandle } = standIn(root)
    const throwing: WalkCalls = {
      ...calls,
      kindOf: () => {
        throw new Error("a stand-in's failure")
      }
    }

    assert.throws(() => removedLaunchDirectory(throwing, rootHandle, wide("xrio-launcher")), "a stand-in's failure")
    const { given, closed } = counts()
    assert.strictEqual(given, 1, "the launcher's file was opened")
    assert.strictEqual(closed, given, "and closed")
  })

  it("closes an entry's handle, opened by its path, when reading what it is throws", () => {
    const closed: Array<bigint> = []
    const kernel = {
      CreateFileW: () => 7n,
      GetFileInformationByHandleEx: () => {
        throw new Error("a stand-in's failure")
      },
      CloseHandle: (handle: bigint) => {
        closed.push(handle)
        return 1
      }
    }

    assert.throws(() => openEntry(kernel, wide("C:\\launch")), "a stand-in's failure")
    assert.deepStrictEqual(closed, [7n], "the handle it was given is closed")
  })

  it("creates the launcher's file again where Windows refuses the directory's own removal, and says when it cannot", () => {
    for (const refusesCreation of [false, true]) {
      const root = directory()
      root.entries.set(hex("xrio-launcher"), file())
      root.entries.set(hex("user-data"), directory())
      const { calls, rootHandle } = standIn(root, new Set([""]), refusesCreation)

      assert.strictEqual(
        removedLaunchDirectory(calls, rootHandle, wide("xrio-launcher")),
        refusesCreation ? "refusedUnmarked" : "refused"
      )
      assert.deepStrictEqual(
        [...root.entries.keys()],
        refusesCreation ? [] : [hex("xrio-launcher")],
        "emptied, with its launcher's file created again where it could be"
      )
    }
  })
})

describe("removedAll", () => {
  it("removes a tree 8,192 directories deep, and closes every handle it opened", () => {
    const root = directory()
    let deepest = root
    for (let level = 0; level < 8192; level++) {
      const inner = directory()
      deepest.entries.set(hex("d"), inner)
      deepest = inner
    }
    deepest.entries.set(hex("f"), file())
    const { calls, counts, rootHandle } = standIn(root)

    assert.isTrue(removedAll(calls, rootHandle, [wide("d")]))
    assert.strictEqual(root.entries.size, 0, "all of it removed")
    const { given, closed } = counts()
    assert.strictEqual(given, 8193)
    assert.strictEqual(closed, given, "every handle closed")
  })

  it("leaves an entry Windows refuses, with the directories above it, removes the rest, and closes every handle", () => {
    const root = directory()
    const kept = directory()
    kept.entries.set(hex("held"), file())
    kept.entries.set(hex("other"), file())
    root.entries.set(hex("kept"), kept)
    root.entries.set(hex("gone"), file())
    const { calls, counts, removed, rootHandle } = standIn(root, new Set([hex("held")]))

    assert.isFalse(removedAll(calls, rootHandle, [wide("kept"), wide("gone")]))
    assert.sameMembers(removed, ["other", "gone"])
    assert.deepStrictEqual([...kept.entries.keys()], [hex("held")])
    assert.strictEqual(counts().closed, counts().given)
  })

  it("closes every handle it opened when a call throws midway", () => {
    const root = directory()
    const inner = directory()
    inner.entries.set(hex("f"), file())
    root.entries.set(hex("d"), inner)
    const { calls, counts, rootHandle } = standIn(root)
    const throwing: WalkCalls = {
      ...calls,
      remove: (handle) => {
        if (calls.kindOf(handle) === "file") throw new Error("the call failed")
        return calls.remove(handle)
      }
    }

    assert.throws(() => removedAll(throwing, rootHandle, [wide("d")]), "the call failed")
    assert.strictEqual(counts().closed, counts().given)
  })
})
