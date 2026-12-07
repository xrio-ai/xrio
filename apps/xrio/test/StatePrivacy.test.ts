// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { AccessList, Storage } from "@xrio-dev/engine"
import { icacls } from "@xrio-dev/engine/test/Icacls"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { ConfigProvider, Effect, FileSystem, Layer, type Path, Redacted } from "effect"
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { join, win32 } from "node:path"
import { problemOf } from "xrio-contract/windows"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as Folders from "../src/Folders.ts"
import * as KeyFile from "../src/KeyFile.ts"

/**
 * The state directory, its database, the key file and the Engine's record
 * are this user's alone on every system: by their modes, and on Windows,
 * which keeps none, by their access lists. Each case opens an entry to
 * other users the way a user would on its system, by a mode or by a grant
 * to the Users group, and sees it refused or made private again; on
 * Windows, where `xrio` changes no folder that was already there, refused.
 */

const onWindows = process.platform === "win32"

/** The Users group, every account of the machine. */
const users = "S-1-5-32-545"

/** LocalService, an account of Windows' own that is neither this user, the system nor an administrator. */
const localService = "S-1-5-19"

/**
 * Gives every user of the machine `rights` on `path`, and on what a folder
 * there holds: by a mode, or on Windows by a grant to Users, whose flags for
 * what a folder passes on `icacls` takes for a folder alone.
 */
const openTo = (path: string, rights: "R" | "M") => {
  const isFolder = statSync(path).isDirectory()
  if (onWindows) icacls(path, "/grant", `*${users}:${isFolder ? "(OI)(CI)" : ""}(${rights})`)
  else chmodSync(path, (isFolder ? 0o111 : 0) | (rights === "R" ? 0o644 : 0o666))
}

/** Lets every user of the machine read `path`, and what a folder there holds. */
const openToReading = (path: string) => openTo(path, "R")

/** What a refusal of a file `openToReading` opened says of it: its access list on Windows, its mode elsewhere. */
const openedToReading = onWindows ? "other users may read it" : "the group or other users have rights to it (mode 0644)"

/** Lets every user of the machine change `path`, and what a folder there holds. */
const openToChanging = (path: string) => openTo(path, "M")

/** Whether only this user may read or change `path`: by its mode, or on Windows its access list. */
const isPrivate = (path: string) =>
  onWindows
    ? Effect.map(
      Effect.all([AccessList.read(path), AccessList.user]),
      ([list, user]) => problemOf(list, user) === undefined
    )
    : Effect.succeed((statSync(path).mode & 0o077) === 0)

/** A new folder, resolved as the system reads it, removed when the scope closes. */
const folder = Effect.flatMap(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()),
  systemPath
)

/** Why the door refuses a state directory that is a link or a junction on Windows. */
const linkAtEnd = "it is a link or a junction, so what the resolve opens at its end is what it leads to, which is not "
  + "read before the path is resolved: name the folder it leads to"

describe("the Engine's private files", () => {
  it.effect("makes a state directory this user made private on Linux, and on Windows once this user has made it private", () =>
    Effect.gen(function*() {
      const given = join(yield* folder, "state")
      mkdirSync(given)
      if (onWindows) {
        // Made as a user makes a folder, it takes its list from the folder above, and is left as it is.
        const before = yield* AccessList.read(given)
        const refused = yield* Effect.flip(Storage.openStateDirectory(given))
        assert.strictEqual(refused.path, given)
        assert.include(refused.reason, "no OWNER RIGHTS entry keeps it out")
        assert.include(refused.reason, "name a folder that does not exist yet, and xrio makes it private")
        assert.include(refused.reason, "a private folder's access list gives this user every right")
        assert.deepStrictEqual(yield* AccessList.read(given), before)
        // Its user makes it private, by the form the refusal describes.
        icacls(
          given,
          "/inheritance:r",
          "/grant:r",
          `*${yield* AccessList.user}:(OI)(CI)F`,
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-3-4:(OI)(CI)(RC)"
        )
      }
      const directory = yield* Storage.openStateDirectory(given)
      assert.isTrue(yield* isPrivate(directory))
      if (onWindows) yield* AccessList.requirePrivate(directory)
      yield* Layer.build(Storage.layer(directory))
      assert.isTrue(yield* isPrivate(join(directory, Storage.databaseFile)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("makes a state directory other users may read private on Linux, and on Windows refuses it and leaves it", () =>
    Effect.gen(function*() {
      const given = join(yield* folder, "state")
      mkdirSync(given)
      openToReading(given)
      assert.isFalse(yield* isPrivate(given))
      if (onWindows) {
        // Another account may already have read what it holds, so it is left for the user to make private.
        const before = yield* AccessList.read(given)
        const refused = yield* Effect.flip(Storage.openStateDirectory(given))
        assert.include(refused.reason, `${users} (Users)`)
        assert.include(refused.reason, "name a folder that does not exist yet")
        assert.deepStrictEqual(yield* AccessList.read(given), before)
        return
      }
      const directory = yield* Storage.openStateDirectory(given)
      assert.isTrue(yield* isPrivate(directory))
      yield* Layer.build(Storage.layer(directory))
      assert.isTrue(yield* isPrivate(join(directory, Storage.databaseFile)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a folder other users may change, as found and as opened to hold builds, and leaves it so", () =>
    Effect.gen(function*() {
      const shared = join(yield* folder, "browsers")
      mkdirSync(shared)
      openToChanging(shared)
      const found = yield* Effect.flip(Storage.findOwnFolder(shared))
      assert.include(found.reason, onWindows ? `${users} (Users)` : "so what it holds may not be this user's")
      const opened = yield* Effect.flip(Storage.openStateDirectory(shared, { refuseShared: true }))
      assert.strictEqual(opened.reason, found.reason)
      assert.isFalse(yield* isPrivate(shared))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads a key file only this user may read, and refuses one other users may read, keeping it", () =>
    Effect.gen(function*() {
      const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
      const key = yield* KeyFile.ensure(directory)
      assert.strictEqual(Redacted.value(yield* KeyFile.read(directory)), Redacted.value(key))
      const file = join(directory, KeyFile.fileName)
      const kept = readFileSync(file, "utf8")
      openToReading(file)
      assert.isFalse(yield* isPrivate(file))
      const refused = yield* Effect.flip(KeyFile.read(directory))
      assert.strictEqual(refused.path, file)
      assert.include(refused.reason, openedToReading)
      if (onWindows) assert.include(refused.reason, `${users} (Users)`)
      assert.strictEqual(readFileSync(file, "utf8"), kept)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses, as an Engine starts, a key file other users could read, rather than make it private and keep its key", () =>
    Effect.gen(function*() {
      const given = join(yield* folder, "state")
      const directory = yield* Storage.openStateDirectory(given)
      yield* KeyFile.ensure(directory)
      const file = join(directory, KeyFile.fileName)
      openToReading(file)
      // As xrio serve starts: the state directory opened, then the key file ensured.
      const refused = yield* Effect.flip(
        Effect.flatMap(Storage.openStateDirectory(given), (opened) => KeyFile.ensure(opened))
      )
      assert.include(refused.reason, openedToReading)
      assert.isFalse(yield* isPrivate(file))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.runIf(onWindows)(
    "refuses, as an Engine starts, a key file other users could read by a grant from above, and leaves its list",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const given = join(parent, "state")
        const directory = yield* Storage.openStateDirectory(given)
        yield* KeyFile.ensure(directory)
        const file = join(directory, KeyFile.fileName)
        // As a copy of the folder, or icacls /reset /T, leaves it: it and the key take what the parent passes on.
        icacls(parent, "/grant", `*${users}:(OI)(CI)(R)`)
        icacls(directory, "/reset", "/T")
        const kept = yield* AccessList.read(file)
        assert.isFalse(yield* isPrivate(file))
        const refused = yield* Effect.flip(
          Effect.flatMap(Storage.openStateDirectory(given), (opened) => KeyFile.ensure(opened))
        )
        assert.strictEqual(refused.path, directory)
        assert.include(refused.reason, `${users} (Users)`)
        assert.include(refused.reason, "xrio changes no folder that was already there")
        assert.deepStrictEqual(yield* AccessList.read(file), kept)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "reads the key file at its name, and refuses a symbolic link and a junction there, each to a private key, unfollowed",
    () =>
      Effect.gen(function*() {
        const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
        const key = `${Redacted.value(yield* KeyFile.ensure(directory))}\n`
        const file = join(directory, KeyFile.fileName)
        // xrio's read, and an Engine's as it starts.
        const reads = [KeyFile.read(directory), KeyFile.ensure(directory)]
        for (const read of reads) assert.strictEqual(`${Redacted.value(yield* read)}\n`, key)
        const refusedEach = Effect.forEach(reads, (read) =>
          Effect.map(Effect.flip(read), (refused) => {
            assert.strictEqual(refused.path, file)
            assert.include(refused.reason, "it is a symbolic link, not a file")
          }))
        // The key moved aside, private as the folder passes its list on, and a link to it put at its name.
        const kept = join(directory, "kept.key")
        renameSync(file, kept)
        symlinkSync(kept, file, "file")
        yield* refusedEach
        rmSync(file)
        // A junction at its name, to a private folder that holds a key file.
        const inner = join(directory, "inner")
        mkdirSync(inner)
        writeFileSync(join(inner, KeyFile.fileName), key)
        symlinkSync(inner, file, "junction")
        yield* refusedEach
        assert.strictEqual(readFileSync(kept, "utf8"), key)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses a state directory whose database is a hard link to a private file outside it, and leaves both lists",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const outside = join(parent, "outside.db")
        writeFileSync(outside, "")
        // Private, by a list of its own, so that only its second name tells it from a database the folder made.
        icacls(
          outside,
          "/inheritance:r",
          "/grant:r",
          `*${yield* AccessList.user}:F`,
          "*S-1-5-18:F",
          "*S-1-3-4:(RC)",
          "*S-1-5-32-544:(R)"
        )
        assert.isTrue(yield* isPrivate(outside))
        const kept = yield* AccessList.read(outside)
        const directory = yield* Storage.openStateDirectory(join(parent, "state"))
        const database = join(directory, Storage.databaseFile)
        linkSync(outside, database)
        const list = yield* AccessList.read(directory)
        // Its names share one list, which an account that may change the other name's list may change.
        const refused = yield* Effect.flip(Storage.openStateDirectory(directory))
        assert.strictEqual(refused.path, directory)
        assert.include(refused.reason, `${database} within it is also a file of another name, a hard link`)
        assert.deepStrictEqual(yield* AccessList.read(outside), kept)
        assert.deepStrictEqual(yield* AccessList.read(directory), list)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("makes a missing folder to hold builds under a parent others may change on Linux, and on Windows refuses it, making nothing", () =>
    Effect.gen(function*() {
      const parent = yield* folder
      openToChanging(parent)
      const given = join(parent, "browsers")
      if (onWindows) {
        // Another account could make it first, or put a folder of its own in its place.
        const refused = yield* Effect.flip(Storage.openStateDirectory(given, { refuseShared: true }))
        assert.include(refused.reason, `the folder it is in, ${win32.toNamespacedPath(parent)}: `)
        assert.include(refused.reason, `${users} (Users) add, rename or delete what it holds`)
        assert.deepStrictEqual(readdirSync(parent), [])
        return
      }
      const browsers = yield* Storage.openStateDirectory(given, { refuseShared: true })
      assert.isTrue(yield* isPrivate(browsers))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.runIf(onWindows)(
    "refuses to a look a private state directory in a folder others may change, as an Engine's start refuses it",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const directory = yield* Storage.openStateDirectory(join(parent, "state"))
        openToChanging(parent)
        // Its own list, which takes nothing from above, is still private.
        yield* AccessList.requirePrivate(directory)
        const refused = yield* Effect.flip(Storage.findStateDirectory(directory))
        assert.strictEqual(refused.path, directory)
        assert.include(refused.reason, `the folder it is in, ${win32.toNamespacedPath(parent)}: `)
        assert.include(refused.reason, `${users} (Users) add, rename or delete what it holds`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses to the lookup of builds a private folder of builds in a folder others may change",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const browsers = yield* Storage.openStateDirectory(join(parent, "browsers"), { refuseShared: true })
        openToChanging(parent)
        yield* AccessList.requirePrivate(browsers)
        const refused = yield* Effect.flip(Storage.findOwnFolder(browsers))
        assert.strictEqual(refused.path, browsers)
        assert.include(refused.reason, `the folder it is in, ${win32.toNamespacedPath(parent)}: `)
        assert.include(refused.reason, `${users} (Users) add, rename or delete what it holds`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses a state directory and a folder for builds in a folder another account owns, made or found, making nothing",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        // Its list lets only this user and the system change what it holds, so only its owner can say that another
        // account could change that list, and so put a folder of its own in the state directory's place.
        const owned = join(parent, "owned")
        mkdirSync(owned)
        icacls(
          owned,
          "/inheritance:r",
          "/grant:r",
          `*${yield* AccessList.user}:(OI)(CI)F`,
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-3-4:(OI)(CI)(RC)"
        )
        const found = join(owned, "found")
        mkdirSync(found)
        icacls(owned, "/setowner", `*${localService}`)
        const before = yield* AccessList.read(owned)
        const refusals: ReadonlyArray<
          Effect.Effect<unknown, Storage.StorageUnavailable, FileSystem.FileSystem | Path.Path>
        > = [
          Storage.openStateDirectory(join(owned, "state")),
          Storage.openStateDirectory(join(owned, "browsers"), { refuseShared: true }),
          Storage.openStateDirectory(found),
          Storage.findStateDirectory(found),
          Storage.findOwnFolder(found)
        ]
        for (const refusal of refusals) {
          const refused = yield* Effect.flip(refusal)
          assert.include(
            refused.reason,
            `the folder it is in, ${
              win32.toNamespacedPath(owned)
            }: it is owned by ${localService}, another account, which may change its `
              + "access list whatever the list says"
          )
        }
        assert.deepStrictEqual(readdirSync(owned), ["found"])
        assert.deepStrictEqual(yield* AccessList.read(owned), before)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses a private state directory another account owns, to an Engine and to a look, and leaves it as it is",
    () =>
      Effect.gen(function*() {
        const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
        yield* KeyFile.ensure(directory)
        icacls(directory, "/setowner", `*${localService}`)
        // A change of owner leaves its OWNER RIGHTS entry holding for the folder no longer, as a hosted runner showed,
        // so the entry is given again: its list is then the one private form, which only its owner read can refuse.
        assert.include(
          (yield* Effect.flip(AccessList.requirePrivate(directory))).reason,
          "no OWNER RIGHTS entry keeps it out"
        )
        icacls(directory, "/grant:r", "*S-1-3-4:(OI)(CI)(RC)")
        yield* AccessList.requirePrivate(directory)
        const list = yield* AccessList.read(directory)
        const refusals: ReadonlyArray<
          Effect.Effect<unknown, Storage.StorageUnavailable, FileSystem.FileSystem | Path.Path>
        > = [
          Storage.openStateDirectory(directory),
          Storage.openStateDirectory(directory, { refuseShared: true }),
          Storage.findStateDirectory(directory),
          Storage.findOwnFolder(directory)
        ]
        for (const refusal of refusals) {
          const refused = yield* Effect.flip(refusal)
          assert.strictEqual(refused.path, directory)
          assert.include(refused.reason, `it is owned by ${localService}, another account`)
          assert.include(refused.reason, "xrio leaves it as it is")
        }
        assert.deepStrictEqual(yield* AccessList.read(directory), list)
        assert.strictEqual((yield* AccessList.readEntry(directory))?.owner, localService)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses to both looks a private folder that passes on a deny of reading to this user, as an open refuses it",
    () =>
      Effect.gen(function*() {
        const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
        const identifier = yield* AccessList.user
        icacls(directory, "/deny", `*${identifier}:(OI)(IO)(R)`)
        const list = yield* AccessList.read(directory)
        const refusals: ReadonlyArray<
          Effect.Effect<unknown, Storage.StorageUnavailable, FileSystem.FileSystem | Path.Path>
        > = [
          Storage.findStateDirectory(directory),
          Storage.findOwnFolder(directory),
          Storage.openStateDirectory(directory)
        ]
        for (const refusal of refusals) {
          const refused = yield* Effect.flip(refusal)
          assert.strictEqual(refused.path, directory)
          assert.include(refused.reason, "its access list holds an entry that denies")
          assert.include(refused.reason, "name a folder that does not exist yet")
        }
        assert.deepStrictEqual(yield* AccessList.read(directory), list)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses a junction to nothing as a state directory and as the folder that holds one, at the door, making nothing",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const gone = join(parent, "gone")
        mkdirSync(gone)
        const junction = join(parent, "state")
        symlinkSync(gone, junction, "junction")
        rmSync(gone, { recursive: true })
        // The door follows no link: as the state directory, and as the folder that holds one, it is refused as a
        // junction before anything resolves the path, so it is never found in the way of a make.
        const refused = yield* Effect.flip(Storage.openStateDirectory(junction))
        assert.deepStrictEqual([refused.path, refused.reason], [junction, linkAtEnd])
        const inner = join(junction, "inner")
        const held = yield* Effect.flip(Storage.openStateDirectory(inner))
        assert.strictEqual(held.path, inner)
        assert.include(held.reason, `the folder it is in, ${win32.toNamespacedPath(junction)}, is a link or a junction`)
        assert.deepStrictEqual(readdirSync(parent), ["state"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000
  )

  it.effect.runIf(onWindows)(
    "refuses a junction to a private folder as the state directory at the door, at each way in, leaving the folder",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        // The door follows no link: what the resolve would open at the end is what the junction leads to, which the
        // door does not read, so a junction is refused whatever it leads to. Its target is named instead.
        const target = join(parent, "target")
        assert.isTrue(yield* AccessList.makePrivateFolder(target))
        const junction = join(parent, "state")
        symlinkSync(target, junction, "junction")
        const list = yield* AccessList.read(target)
        const refusals: ReadonlyArray<
          Effect.Effect<unknown, Storage.StorageUnavailable, FileSystem.FileSystem | Path.Path>
        > = [
          Storage.openStateDirectory(junction),
          Storage.findStateDirectory(junction),
          Storage.findOwnFolder(junction)
        ]
        for (const refusal of refusals) {
          const refused = yield* Effect.flip(refusal)
          assert.deepStrictEqual([refused.path, refused.reason], [junction, linkAtEnd])
        }
        assert.deepStrictEqual(readdirSync(target), [])
        assert.deepStrictEqual(yield* AccessList.read(target), list)
        assert.strictEqual(yield* Storage.openStateDirectory(target), yield* systemPath(target))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "makes each missing part of a state directory's path private in the call that makes it",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const directory = yield* Storage.openStateDirectory(join(parent, "work", "state"))
        for (const part of [join(parent, "work"), directory]) {
          assert.isUndefined(AccessList.folderListProblem(yield* AccessList.read(part), yield* AccessList.user), part)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses a state directory that holds an entry named with a last period or space, by its name",
    () =>
      Effect.gen(function*() {
        const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
        yield* KeyFile.ensure(directory)
        // Made through the extended form, which keeps a last period, beside the key an ordinary path would read.
        const entry = join(directory, `${KeyFile.fileName}.`)
        writeFileSync(win32.toNamespacedPath(entry), "x")
        icacls(win32.toNamespacedPath(entry), "/grant", `*${users}:(R)`)
        const refused = yield* Effect.flip(Storage.openStateDirectory(directory))
        assert.strictEqual(refused.path, directory)
        assert.include(refused.reason, `${entry} within it has a name that ends in a period or a space`)
        rmSync(win32.toNamespacedPath(entry))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses at the door a junction to a folder whose name ends in a period, beside one without, reading no list",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        // A private folder of the name an ordinary path reads, and one of the name as written that Users may read,
        // made through the extended form, which keeps a last period; the junction leads to the latter.
        const plain = yield* Storage.openStateDirectory(join(parent, "state"))
        const dotted = join(parent, "state.")
        mkdirSync(win32.toNamespacedPath(dotted))
        icacls(win32.toNamespacedPath(dotted), "/grant", `*${users}:(OI)(CI)(R)`)
        const junction = join(parent, "link")
        symlinkSync(dotted, junction, "junction")
        const list = yield* AccessList.read(plain)
        const refusals: ReadonlyArray<
          Effect.Effect<unknown, Storage.StorageUnavailable, FileSystem.FileSystem | Path.Path>
        > = [
          Storage.openStateDirectory(junction),
          Storage.openStateDirectory(junction, { refuseShared: true }),
          Storage.findStateDirectory(junction),
          Storage.findOwnFolder(junction)
        ]
        // Refused as a junction, before anything resolves it or reads a list of what it leads to.
        for (const refusal of refusals) {
          const refused = yield* Effect.flip(refusal)
          assert.deepStrictEqual([refused.path, refused.reason], [junction, linkAtEnd])
        }
        // Under the junction, the folder that holds the path is the junction itself, refused first as one.
        const inner = join(junction, "inner")
        const held = yield* Effect.flip(Storage.openStateDirectory(inner))
        assert.strictEqual(held.path, inner)
        assert.include(held.reason, `the folder it is in, ${win32.toNamespacedPath(junction)}, is a link or a junction`)
        assert.deepStrictEqual(readdirSync(win32.toNamespacedPath(dotted)), [])
        assert.deepStrictEqual(yield* AccessList.read(plain), list)
        rmSync(junction)
        rmSync(win32.toNamespacedPath(dotted), { recursive: true })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses a state directory not made yet whose name ends in a period or a space, written either way, making nothing",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        // An ordinary path drops the end, and the extended form keeps it, so a make by the one would leave the other
        // missing; each open ends, refused, well before the case's limit. Windows reads an ordinary path without the
        // end, and Node's file calls keep it, so the door refuses that as two entries; one in the extended form,
        // which Windows reads as written, is refused by its part's name.
        for (
          const [given, words] of [
            [win32.toNamespacedPath(join(parent, "state.")), "ends in a period or a space"],
            [join(parent, "state."), "another entry: name it as Windows reads it, without a period or a space"],
            [join(parent, "state "), "another entry: name it as Windows reads it, without a period or a space"],
            [join(parent, "work.", "state"), "another entry: name it as Windows reads it, without a period or a space"]
          ] as const
        ) {
          const refused = yield* Effect.flip(Storage.openStateDirectory(given))
          assert.strictEqual(refused.path, given)
          assert.include(refused.reason, words, given)
          assert.deepStrictEqual(readdirSync(parent), [], given)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000
  )

  it.effect.runIf(onWindows)(
    "opens a state directory through a . among the parts not made yet, and through a .., as Windows reads each",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        // Written out, since path.join would read the . and the .. itself.
        const throughDot = yield* Storage.openStateDirectory(`${parent}\\new\\.\\state`)
        assert.strictEqual(throughDot, join(parent, "new", "state"))
        yield* AccessList.requirePrivate(throughDot)
        // Windows reads a .. by the path's text, before it looks up any entry, so up from a folder not made yet.
        const throughUp = yield* Storage.openStateDirectory(`${parent}\\gone\\..\\other`)
        assert.strictEqual(throughUp, join(parent, "other"))
        // Where the folder it leads to by the text is missing too, the .. is among the parts still missing, refused.
        const upFromMissing = `${parent}\\missing\\gone\\..\\other`
        const refused = yield* Effect.flip(Storage.openStateDirectory(upFromMissing))
        assert.strictEqual(refused.path, upFromMissing)
        assert.include(refused.reason, `it goes up from ${join(parent, "missing", "gone")}, which does not exist`)
        assert.deepStrictEqual(readdirSync(parent).toSorted(), ["new", "other"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000
  )

  it.effect.runIf(onWindows)(
    "refuses by name a . or a .. in a path given in its extended form, which Windows reads as a name, making nothing",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        // Each ends, refused, well before the case's limit.
        // Written with either separator, as the path module splits on both. Refused first by the rule on Windows'
        // reading and Node's, which the open holds the path to before it reads the folder that holds it, in words that
        // name Node's reading, without the part.
        for (const [part, separator] of [[".", "\\"], ["..", "\\"], [".", "/"], ["..", "/"]] as const) {
          const given = `${win32.toNamespacedPath(parent)}\\new${separator}${part}${separator}state`
          const refused = yield* Effect.flip(Storage.openStateDirectory(given))
          assert.strictEqual(refused.path, given)
          assert.include(refused.reason, `Node, which opens it, reads it as ${win32.toNamespacedPath(given)}`, part)
          assert.deepStrictEqual(readdirSync(parent), [], part)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000
  )

  it.effect.runIf(onWindows)(
    "holds an entry named outside the console's code page to the list its own kind is passed on",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const directory = yield* Storage.openStateDirectory(join(parent, "state"))
        // A name in a script the hosted runner's console code page lacks, which is read as Windows holds it.
        const file = join(directory, "\u0437\u0430\u043c\u0435\u0442\u043a\u0438")
        writeFileSync(file, "x")
        yield* Storage.openStateDirectory(directory)
        // A folder whose list is what a file takes, made in a folder whose entries go no further than what it holds,
        // then moved in: it passes on nothing to what is made in it, which the folder's own list would.
        const identifier = yield* AccessList.user
        const elsewhere = yield* Storage.openStateDirectory(join(parent, "elsewhere"))
        // A grant that goes no further is given beside one that does, so the folder's own are removed first.
        icacls(elsewhere, "/remove:g", `*${identifier}`, "*S-1-5-18", "*S-1-3-4")
        icacls(
          elsewhere,
          "/grant",
          `*${identifier}:(OI)(CI)(NP)F`,
          "*S-1-5-18:(OI)(CI)(NP)F",
          "*S-1-3-4:(OI)(CI)(NP)(RC)"
        )
        const made = join(elsewhere, "\u043a\u044d\u0448")
        mkdirSync(made)
        // The very list a file made in the state directory takes, so that only its kind tells it from one.
        assert.deepStrictEqual(
          (yield* AccessList.read(made)).entries,
          AccessList.passedOn((yield* AccessList.read(directory)).entries ?? [], "File")
        )
        assert.deepStrictEqual((yield* AccessList.read(made)).entries, (yield* AccessList.read(file)).entries)
        const moved = join(directory, "\u043a\u044d\u0448")
        renameSync(made, moved)
        const refused = yield* Effect.flip(Storage.openStateDirectory(directory))
        assert.strictEqual(refused.path, directory)
        assert.include(refused.reason, `${moved} within it: its access list`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "takes a file made in a state directory, and refuses by name a database moved in from another folder, before it is opened",
    () =>
      Effect.gen(function*() {
        const parent = yield* folder
        const directory = yield* Storage.openStateDirectory(join(parent, "state"))
        // Made in place, a file takes exactly the list the folder passes on.
        writeFileSync(join(directory, "notes"), "x")
        yield* Storage.openStateDirectory(directory)
        // Made in a folder private as the state directory is but for a deny of reading to this user it passes on, then
        // moved in on the same volume, it keeps the entries it took there, marked inherited, and gives no other account
        // a right: the Engine could not read it.
        const identifier = yield* AccessList.user
        const elsewhere = yield* Storage.openStateDirectory(join(parent, "elsewhere"))
        // Passed on to the files made in it alone, so that the folder itself stays readable and is removed after.
        icacls(elsewhere, "/deny", `*${identifier}:(OI)(IO)(RD)`)
        const made = join(elsewhere, Storage.databaseFile)
        writeFileSync(made, "")
        const database = join(directory, Storage.databaseFile)
        renameSync(made, database)
        // The open of the state directory, before SQLite opens the database.
        const refused = yield* Effect.flip(Layer.build(Storage.layer(directory)))
        assert.strictEqual(refused._tag, "StorageUnavailable")
        if (refused._tag !== "StorageUnavailable") return
        assert.strictEqual(refused.path, directory)
        assert.include(refused.reason, `${database} within it: its access list holds an entry that denies`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "opens the default folder for builds and the location database's default folder, each private, neither in the other",
    () =>
      Effect.gen(function*() {
        const local = yield* folder
        const fromEnv = ConfigProvider.fromEnv({ env: { LOCALAPPDATA: local } })
        const [browsers, database] = yield* Effect.all([
          Folders.defaultBrowserDirectory("win32", local),
          Folders.defaultLocationDatabase("win32", local)
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, fromEnv))
        assert.isTrue(browsers.startsWith(local))
        // As xrio browser update opens them: the folder for builds, the database's folder as its fetch opens it, then
        // the folder for builds again, each refused if it held the other, made private with a list of its own.
        for (const opened of [browsers, win32.dirname(database), browsers]) {
          yield* Storage.openStateDirectory(opened, { refuseShared: true })
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "places the key file by one move that does not replace, so that it has one name if a start stops or starts race",
    () =>
      Effect.gen(function*() {
        const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
        const file = join(directory, KeyFile.fileName)
        // A start that stops once its key is in place, before it removes anything, as each removal is skipped.
        const stopped = yield* Effect.flatMap(FileSystem.FileSystem, (live) =>
          KeyFile.ensure(directory).pipe(
            Effect.provideService(FileSystem.FileSystem, { ...live, remove: () => Effect.void })
          ))
        assert.deepStrictEqual(readdirSync(directory), [KeyFile.fileName])
        assert.strictEqual(statSync(file).nlink, 1)
        yield* Storage.openStateDirectory(directory)
        assert.strictEqual(Redacted.value(yield* KeyFile.ensure(directory)), Redacted.value(stopped))
        // Starts at once, with no key file, end with one key, in a file of one name, which the next open takes.
        rmSync(file)
        const keys = yield* Effect.all(Array.from({ length: 8 }, () => KeyFile.ensure(directory)), {
          concurrency: "unbounded"
        })
        assert.strictEqual(new Set(keys.map((key) => Redacted.value(key))).size, 1)
        assert.deepStrictEqual(readdirSync(directory), [KeyFile.fileName])
        assert.strictEqual(statSync(file).nlink, 1)
        yield* Storage.openStateDirectory(directory)
        assert.strictEqual(Redacted.value(yield* KeyFile.read(directory)), Redacted.value(keys[0] ?? stopped))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(onWindows)(
    "refuses to hold builds in a folder one of whose builds' files others may change",
    () =>
      Effect.gen(function*() {
        const browsers = yield* Storage.openStateDirectory(join(yield* folder, "browsers"), { refuseShared: true })
        const build = join(browsers, "156.0.8078.80")
        mkdirSync(build)
        const library = join(build, "chrome.dll")
        writeFileSync(library, "")
        openToChanging(library)
        const refused = yield* Effect.flip(Storage.openStateDirectory(browsers, { refuseShared: true }))
        assert.include(refused.reason, `${library} within it: others may change it`)
        assert.isFalse(yield* isPrivate(library))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses an Engine's record other users may change, since it decides where the key goes", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
      yield* EngineRecord.hold(directory)
      const file = join(directory, EngineRecord.recordFileName)
      yield* fileSystem.writeFileString(file, JSON.stringify({ pid: 4242, url: "http://127.0.0.1:43517" }))
      openToChanging(file)
      assert.isFalse(yield* isPrivate(file))
      const refused = yield* Effect.flip(EngineRecord.look(directory))
      assert.strictEqual(refused.path, file)
      assert.include(refused.reason, "others may change it")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses an Engine's record other users may read on Windows, where its folder does not keep them out", () =>
    Effect.gen(function*() {
      const directory = yield* Storage.openStateDirectory(join(yield* folder, "state"))
      yield* EngineRecord.hold(directory)
      const record = { pid: 4242, url: "http://127.0.0.1:43517" }
      yield* EngineRecord.publish(directory, record)
      const file = join(directory, EngineRecord.recordFileName)
      assert.isTrue(yield* isPrivate(file))
      openToReading(file)
      assert.isFalse(yield* isPrivate(file))
      if (onWindows) {
        const refused = yield* Effect.flip(EngineRecord.look(directory))
        assert.strictEqual(refused.path, file)
        assert.include(refused.reason, `other users may read it (its access list lets ${users} (Users) read it)`)
      } else {
        // On Linux the private folder around it keeps others out of it, whatever its mode.
        assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "Running", record })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("finds a state directory others may read on Linux, and on Windows refuses it to a look and to an Engine alike", () =>
    Effect.gen(function*() {
      const given = join(yield* folder, "state")
      mkdirSync(given)
      openToReading(given)
      const resolved = yield* systemPath(given)
      if (onWindows) {
        // Another account may already have read what it holds, so the look says how the user makes it private.
        const refused = yield* Effect.flip(Storage.findStateDirectory(given))
        assert.include(refused.reason, `${users} (Users)`)
        assert.include(refused.reason, "name a folder that does not exist yet")
        yield* Effect.flip(Storage.openStateDirectory(given))
        assert.include((yield* Effect.flip(Storage.findStateDirectory(given))).reason, `${users} (Users)`)
        return
      }
      // On Linux a look checks the folder's owner, which is this user.
      assert.strictEqual(yield* Storage.findStateDirectory(given), resolved)
      yield* Storage.openStateDirectory(given)
      assert.strictEqual(yield* Storage.findStateDirectory(given), resolved)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
