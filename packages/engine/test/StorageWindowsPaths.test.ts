// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Result } from "effect"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { lstat, realpath } from "node:fs/promises"
import { release, tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { setTimeout } from "node:timers/promises"
import {
  entriesAt,
  placeOf,
  reasonOf,
  recordedRelease,
  type Refusal,
  type Spelling,
  spellingsAt
} from "xrio-contract/test/Spellings"
import * as AccessList from "../src/AccessList.ts"
import * as Storage from "../src/Storage.ts"
import * as WindowsPaths from "../src/WindowsPaths.ts"
import * as WindowsSecurity from "../src/WindowsSecurity.ts"
import { icacls } from "./Icacls.ts"
import { absoluteLink } from "./ReparseLinks.ts"
import { servedPipe } from "./ServedPipe.ts"

/**
 * On Windows, Storage holds the path of a state directory or a browser
 * directory, and of each part of it it reads, to how Windows reads it and
 * how Node opens it, before anything opens it: Node's `realpath` and
 * `readlink` open a path, and opening a pipe's name connects to whatever
 * process serves it. These cases hold each of Storage's ways in to that
 * rule, with a pipe of the test's own that no case may connect to, and the
 * contract's table of spellings to it through Windows' own functions.
 */

const onWindows = process.platform === "win32"

/** Storage's ways in that take a folder's path a user gives, each run to its end or its refusal. */
const waysIn = {
  findStateDirectory: (path: string) => Effect.asVoid(Storage.findStateDirectory(path)),
  findOwnFolder: (path: string) => Effect.asVoid(Storage.findOwnFolder(path)),
  openStateDirectory: (path: string) => Effect.asVoid(Storage.openStateDirectory(path)),
  ownFolderPath: (path: string) => Effect.asVoid(Storage.ownFolderPath(path)),
  systemPath: (path: string) => Effect.asVoid(Storage.systemPath(path))
}

/** Why a way in that opens a folder refuses a path whose end is a link or a junction, which the door follows not. */
const linkAtEnd = "it is a link or a junction, so what the resolve opens at its end is what it leads to, which is not "
  + "read before the path is resolved: name the folder it leads to"

/**
 * Why `systemPath`, the way in of a file a setting names, refuses a path whose end is a link or a junction, which its
 * door follows not either.
 */
const fileLinkAtEnd = "it is a link or a junction, so what the resolve opens at its end is what it leads to, which is "
  + "not read before the path is resolved: name what it leads to"

/** Why the walk refuses a link or a junction at `part` that appeared after the door read the path, following it not. */
const appeared = (part: string) =>
  `${part} became a link or a junction after the path was read, so what the resolve opens there is what it leads to, `
  + "which is not read before the path is resolved: name what it leads to"

/** The ways in of a folder of `xrio`'s own, which read the folder that holds it before anything resolves the path. */
const foldersOpened = {
  findStateDirectory: waysIn.findStateDirectory,
  findOwnFolder: waysIn.findOwnFolder,
  openStateDirectory: waysIn.openStateDirectory,
  ownFolderPath: waysIn.ownFolderPath
}

/** Whether `spelling` is one the folder's rule refuses: all the read refuses but a separator at the end, which a folder may have. */
const refusedAsFolder = (spelling: Spelling): spelling is Spelling & Refusal =>
  "refused" in spelling && spelling.refused !== "separator"

/** A new folder, removed with all it holds when the scope closes, by the extended form, which reaches every name made. */
const folder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "storage-windows-paths-"))),
  (made) => Effect.sync(() => rmSync(win32.toNamespacedPath(made), { recursive: true, force: true }))
)

/** Windows' own `subst.exe`, by its full path. */
const subst = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "subst.exe")

/**
 * A drive of its own whose root is `target`, a folder this case made private, so that the root passes the rule on the
 * folder that holds a path, as the runner's own drives' roots, where Users may add folders, do not: a letter read as
 * free, mapped by Windows' own `subst.exe` and unmapped when the scope closes, however the case ends. Gives the drive,
 * as `Z:`.
 */
const privateDrive = (target: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const letter = "ZYXWVUTSRQPONMLKJIHG".split("").find((candidate) => !existsSync(`${candidate}:\\`))
      assert.isDefined(letter, "a free drive letter")
      const drive = `${letter}:`
      execFileSync(subst, [drive, target])
      return drive
    }),
    (drive) => Effect.sync(() => execFileSync(subst, [drive, "/D"]))
  )

/** Time for the pipe's server to take a connection any way in made. */
const connectionTime = Effect.promise(() => setTimeout(1_000))

/** `given` refused at each of Storage's ways in, by its path and with the reason `reasonAt` gives for that way in. */
const refusedAtEachWayIn = (given: string, reasonAt: (wayIn: string) => string | undefined) =>
  Effect.gen(function*() {
    for (const [name, wayIn] of Object.entries(waysIn)) {
      const reason = reasonAt(name)
      assert.isDefined(reason, `${name}: ${given}`)
      const refused = yield* Effect.flip(wayIn(given))
      assert.strictEqual(refused.path, given, name)
      assert.strictEqual(refused.reason, reason, `${name}: ${given}`)
    }
  })

/** Words of the refusals the look makes before it resolves a path: of Windows' reading, Node's, a link's and the holding folder's. */
const doorWords = [
  "it is not fully qualified",
  "names no drive and no share",
  "is in the share",
  "Windows could not read it as a path",
  "reading the full path Windows reads it as failed",
  "Node, which opens it",
  "the folder it is in",
  "no folder above it is there"
]

/**
 * Whether `resolved`, a path as Node resolves it, is a file, as `lstat` of its
 * extended form reads it; not where `lstat` refuses it with `EISDIR`, as `C:`,
 * which a hosted runner's `realpath` gave for one of the table's spellings,
 * so that such a path is held as a folder is. Any other failure fails the
 * case.
 */
const isFile = (resolved: string) => {
  try {
    return lstatSync(win32.toNamespacedPath(resolved)).isFile()
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EISDIR") return false
    throw error
  }
}

/**
 * The refusal the look gives a file at `resolved`, a path as the system
 * resolves it, once it has resolved it: by the first part of the path that
 * ends in a period or a space, which comes first, or as no folder.
 */
const afterResolve = (resolved: string) => {
  const part = resolved.slice(win32.parse(resolved).root.length).split(win32.sep).find((name) => /[. ]$/u.test(name))
  return part === undefined
    ? "it is not a folder"
    : `its part ${JSON.stringify(part)} ends in a period or a space, which Windows drops from a name it reads by an `
      + "ordinary path, so that its access list could be read of another folder: name a folder whose path has no such "
      + "part"
}

/**
 * What Node's own calls give for `path`, as the look makes them: `lstat`,
 * which reads a link at its end without following it, and then `realpath`;
 * the path it resolves to, or the error the first that fails fails with, but
 * for `lstat` finding nothing, after which `realpath` is still asked.
 */
const resolvedByNode = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => undefined,
      (error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? undefined : { code: error.code, message: error.message }
    ).then((failed) =>
      failed ?? realpath(path).then(
        (resolved) => ({ resolved }),
        (error: NodeJS.ErrnoException) => ({ code: error.code, message: error.message })
      )
    )
  )

describe.runIf(onWindows)(
  "Storage, on a path Windows does not read, or Node would not open, as on a drive or a share",
  () => {
    it.effect(
      "refuses a pipe named as the folder, in the pipe namespace and through this machine's share of pipes, at each way in, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const place = placeOf(join(yield* folder, "norm"), pipe)
          // The table's two, refused by Windows' reading.
          const pipes = spellingsAt(place).filter(refusedAsFolder).filter((spelling) =>
            [`\\\\.\\pipe\\${pipe}`, `\\\\localhost\\pipe\\${pipe}`].includes(spelling.given)
          )
          assert.strictEqual(pipes.length, 2)
          for (const spelling of pipes) yield* refusedAtEachWayIn(spelling.given, () => reasonOf(spelling))
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a path that holds a NUL at each way in, naming the NUL, before Windows' reading of what comes before it",
      () =>
        Effect.gen(function*() {
          // Windows reads the path up to the NUL, a folder that is there, and a part ending in a period before it
          // would be refused as one, by another reason, were the NUL not refused first.
          const base = yield* folder
          for (const given of [`${base}\\\0\\state`, `${base}\\state.\0`, `${base}\0`]) {
            yield* refusedAtEachWayIn(given, () => "it holds a NUL character, which no path may hold")
            assert.strictEqual(
              yield* Storage.windowsProblemOf(given),
              "it holds a NUL character, which no path may hold"
            )
          }
          assert.deepStrictEqual(readdirSync(base), [])
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a pipe reached by a .. in the extended form, which Windows reads as written on a drive or a share and Node out of it, at each way in, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-up-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const place = placeOf(join(yield* folder, "norm"), pipe)
          const byNode = [
            `\\\\?\\${place.drive}\\..\\pipe\\${pipe}`,
            `\\\\?\\UNC\\localhost\\${place.shareName}\\..\\pipe\\${pipe}`
          ]
          // Refused in the words of the rule (`WindowsPaths.problemOf`), which name Node's own reading of it, at each
          // way in's door, which reads the path whole before anything opens it.
          const reading = yield* WindowsSecurity.reading(place.base)
          for (const given of byNode) {
            const rule = WindowsPaths.problemOf(given, reading)
            assert.include(rule, `Node, which opens it, reads it as ${win32.toNamespacedPath(given)}`, given)
            yield* refusedAtEachWayIn(given, () => rule)
          }
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a link at the folder's path that leads to a pipe, by its name or through this machine's share of pipes, at each way in, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-link-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const parent = yield* folder
          // A symbolic link to a file's name, which `realpath` opens as the pipe it names, as a hosted runner showed,
          // refused as a link at each way in's door, which follows none, and reads nothing it leads to.
          for (
            const [name, target] of [
              ["by-name", `\\\\.\\pipe\\${pipe}`],
              ["by-share", `\\\\localhost\\pipe\\${pipe}`]
            ] as const
          ) {
            const link = join(parent, name)
            symlinkSync(target, link, "file")
            yield* refusedAtEachWayIn(link, (wayIn) => (wayIn === "systemPath" ? fileLinkAtEnd : linkAtEnd))
          }
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a folder whose holding folder another account may change, before anything resolves it, at each way in that opens a folder, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-holder-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          // A folder Users may change, holding a link to the pipe at the folder's path, which a resolve would open as
          // the pipe: such an account could put that link there between the read of the path and the resolve.
          const holder = join(yield* folder, "shared")
          mkdirSync(holder)
          icacls(holder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
          const given = join(holder, "state")
          symlinkSync(`\\\\.\\pipe\\${pipe}`, given, "file")
          for (const [name, wayIn] of Object.entries(foldersOpened)) {
            const refused = yield* Effect.flip(wayIn(given))
            assert.strictEqual(refused.path, given, name)
            assert.include(
              refused.reason,
              `the folder it is in, ${
                win32.toNamespacedPath(holder)
              }: its access list lets S-1-5-32-545 (Users) add, rename or delete what `,
              name
            )
          }
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "takes the holding folder above Windows' reading of the path, not above its text, at each way in that opens a folder",
      () =>
        Effect.gen(function*() {
          // Windows reads `<holder>\state\.` as `<holder>\state`, so the folder that holds it is `<holder>`, which Users
          // may change, and not `state` itself, which the path's text would give.
          const holder = join(yield* folder, "shared")
          mkdirSync(holder)
          icacls(holder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
          mkdirSync(join(holder, "state"))
          const given = `${holder}\\state\\.`
          for (const [name, wayIn] of Object.entries(foldersOpened)) {
            const refused = yield* Effect.flip(wayIn(given))
            assert.strictEqual(refused.path, given, name)
            assert.include(
              refused.reason,
              `the folder it is in, ${
                win32.toNamespacedPath(holder)
              }: its access list lets S-1-5-32-545 (Users) add, rename or delete what `,
              name
            )
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a folder whose holding folder is a junction, to a folder Users may change, at each way in that opens a folder, making nothing",
      () =>
        Effect.gen(function*() {
          // The junction's own list is this user's, but the folder the path is then in is the one it leads to.
          const parent = yield* folder
          const shared = join(parent, "shared")
          mkdirSync(shared)
          icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
          const junction = join(parent, "junction")
          symlinkSync(shared, junction, "junction")
          const given = join(junction, "state")
          for (const [name, wayIn] of Object.entries(foldersOpened)) {
            const refused = yield* Effect.flip(wayIn(given))
            assert.deepStrictEqual(
              [refused.path, refused.reason],
              [
                given,
                `the folder it is in, ${
                  win32.toNamespacedPath(junction)
                }, is a link or a junction, so the folder that holds it is the one it leads to, which is not read `
                + "before the path is resolved: name the path through the folder it leads to"
              ],
              name
            )
          }
          assert.isFalse(existsSync(join(shared, "state")))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a folder given as a symbolic link or a junction to a folder in one Users may change, at each way in that opens a folder, reading nothing it leads to",
      () =>
        Effect.gen(function*() {
          // Another account could replace `state` with a link to a pipe of its own between the door and the resolve,
          // which follows the link by its name again; the door follows none, so each is refused as a link.
          const parent = yield* folder
          const shared = join(parent, "shared")
          const target = join(shared, "state")
          mkdirSync(target, { recursive: true })
          icacls(shared, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
          const junction = join(parent, "junction")
          symlinkSync(target, junction, "junction")
          const link = join(parent, "link")
          symlinkSync(target, link, "dir")
          for (const given of [junction, link]) {
            for (const [name, wayIn] of Object.entries(foldersOpened)) {
              const refused = yield* Effect.flip(wayIn(given))
              assert.deepStrictEqual([refused.path, refused.reason], [given, linkAtEnd], `${name}: ${given}`)
            }
          }
          assert.deepStrictEqual(readdirSync(target), [])
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a link stored as the pipe's path in Windows' object manager, at each way in, connecting to none",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-nt-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          // Stored as Windows keeps an absolute link, which `readlink` gives as it is, with one separator at its start.
          const link = join(yield* folder, "nt-link")
          const target = `\\Device\\NamedPipe\\${pipe}`
          absoluteLink(link, target)
          yield* refusedAtEachWayIn(link, (wayIn) => (wayIn === "systemPath" ? fileLinkAtEnd : linkAtEnd))
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a missing folder under a name Windows reads as the null device, by that part, before it is opened",
      () =>
        Effect.gen(function*() {
          const device = join(yield* folder, "NUL")
          const given = join(device, "state")
          const reason = reasonOf({ given: device, answer: "\\\\.\\NUL", refused: "noDisk" })
          // Windows reads the folder that holds it, by the full path, as the entry named `NUL`, which is missing, so
          // the folder above is read in its place; then the state directory's open refuses the part by Windows'
          // reading of it alone, as the walk to the missing folder reaches it, and the ways in of a path a setting
          // names refuse the path itself by that part, before the walk, so that the setting is refused with it.
          const refused = yield* Effect.flip(waysIn.openStateDirectory(given))
          assert.deepStrictEqual([refused.path, refused.reason], [device, reason])
          for (const wayIn of [waysIn.systemPath, waysIn.ownFolderPath]) {
            const refusedAsSetting = yield* Effect.flip(wayIn(given))
            assert.deepStrictEqual(
              [refusedAsSetting.path, refusedAsSetting.reason],
              [given, `its part ${device}: ${reason}`]
            )
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses a link or a junction that appears at a missing part after the door read the path, following neither, connecting to none",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const pipe = `xrio-storage-appeared-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const parent = realpathSync.native(yield* folder)
          const target = join(parent, "target")
          mkdirSync(target)
          // Each link is made once, as the walk reads the missing part, after the door found nothing there.
          const appearing = (part: string, make: () => void): FileSystem.FileSystem => {
            let made = false
            return {
              ...fileSystem,
              readLink: (at) =>
                Effect.suspend(() => {
                  if (at === part && !made) {
                    made = true
                    make()
                  }
                  return fileSystem.readLink(at)
                })
            }
          }
          const cases = [
            ["junction", (part: string) => symlinkSync(target, part, "junction")],
            ["to-pipe", (part: string) => symlinkSync(`\\\\.\\pipe\\${pipe}`, part, "file")]
          ] as const
          for (const [name, make] of cases) {
            const part = join(parent, `${name}-file`)
            const resolved = yield* Effect.flip(
              Storage.systemPath(join(part, "x")).pipe(
                Effect.provideService(FileSystem.FileSystem, appearing(part, () => make(part)))
              )
            )
            assert.deepStrictEqual([resolved._tag, resolved.reason], ["RefusedAtDoor", appeared(part)], name)
            const folderPart = join(parent, `${name}-folder`)
            const opened = yield* Effect.flip(
              Storage.openStateDirectory(join(folderPart, "state")).pipe(
                Effect.provideService(FileSystem.FileSystem, appearing(folderPart, () => make(folderPart)))
              )
            )
            assert.deepStrictEqual([opened.path, opened.reason], [folderPart, appeared(folderPart)], name)
          }
          assert.deepStrictEqual(readdirSync(target), [])
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "refuses at each way in that opens a folder a path whose part ends in a period, which Windows and Node read as two folders",
      () =>
        Effect.gen(function*() {
          // `State` and `State.` are two folders: Windows reads `State.\child` as `State\child`, whose holder the door
          // would judge, and Node's `realpath` would open `State.\child`.
          const parent = yield* folder
          for (const made of ["State", "State."]) {
            mkdirSync(win32.toNamespacedPath(join(parent, made, "child")), { recursive: true })
          }
          const given = join(parent, "State.", "child")
          for (const [name, wayIn] of Object.entries(foldersOpened)) {
            const refused = yield* Effect.flip(wayIn(given))
            assert.strictEqual(refused.path, given, name)
            assert.include(refused.reason, ", another entry: name it as Windows reads it", name)
          }
          assert.deepStrictEqual(readdirSync(win32.toNamespacedPath(join(parent, "State.", "child"))), [])
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "takes a path given in the extended form, on a drive and through a share, whose parts are its own, reading no root as a part",
      () =>
        Effect.gen(function*() {
          // Node's `dirname` walks past a share's root, and gives a drive's root in the extended form as Node reads
          // the volume: neither is a part of the path, and neither refuses it.
          const parent = realpathSync.native(yield* folder)
          mkdirSync(join(parent, "inside"))
          const onShare = `\\\\?\\UNC\\localhost\\${parent[0]}$\\${parent.slice(3)}\\inside`
          for (const given of [win32.toNamespacedPath(join(parent, "inside")), onShare]) {
            for (const wayIn of [waysIn.systemPath, waysIn.ownFolderPath]) {
              const found = yield* Effect.result(wayIn(given))
              assert.isTrue(Result.isSuccess(found), `${given}: ${Result.isFailure(found) ? found.failure.reason : ""}`)
            }
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "takes a file not made yet whose first part is missing, given in the extended form on a drive and through a share, as written",
      () =>
        Effect.gen(function*() {
          // The walk to the part that is there reaches the root itself, which Node gives on a drive as `\\?\D:\`, the
          // volume to `realpath`, and on a share without its separator: the root is taken as there, not resolved.
          const drive = realpathSync.native(yield* folder).slice(0, 2)
          const missing = `storage-windows-missing-${process.pid}-${Date.now()}`
          const onDrive = `\\\\?\\${drive}\\${missing}\\location.mmdb`
          const onShare = `\\\\?\\UNC\\localhost\\${drive.slice(0, 1)}$\\${missing}\\location.mmdb`
          for (const given of [onDrive, onShare]) {
            const found = yield* Effect.result(Storage.systemPath(given))
            assert.strictEqual(Result.isSuccess(found) ? found.success : found.failure.reason, given)
          }
          assert.isFalse(existsSync(`${drive}\\${missing}`))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "takes a browser directory not made yet at the root of a drive whose root passes the holding folder's rule, given in the extended form, as written",
      () =>
        Effect.gen(function*() {
          // The door passes the drive's root as the folder that holds it, so the walk to the part that is there reaches
          // the root, which Node gives as `\\?\Z:\`, the volume to `realpath`: the root is taken as there, not resolved.
          const target = join(realpathSync.native(yield* folder), "private")
          assert.isTrue(yield* AccessList.makePrivateFolder(target))
          const given = `\\\\?\\${yield* privateDrive(target)}\\browsers`
          assert.strictEqual(yield* Storage.ownFolderPath(given), given)
          assert.isFalse(existsSync(join(target, "browsers")))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "makes a state directory not made yet at the root of a drive whose root passes the holding folder's rule, given in the extended form",
      () =>
        Effect.gen(function*() {
          // As above: the walk reaches the drive's root, which is taken as there, and the folder is made in it.
          const target = join(realpathSync.native(yield* folder), "private")
          assert.isTrue(yield* AccessList.makePrivateFolder(target))
          const given = `\\\\?\\${yield* privateDrive(target)}\\state`
          assert.strictEqual(yield* Storage.openStateDirectory(given), join(target, "state"))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

    it.effect(
      "holds each spelling of the contract's table to the rule as a state directory, and reaches what Node reaches for one it takes, connecting to no pipe",
      () =>
        Effect.gen(function*() {
          const pipe = `xrio-storage-spellings-${process.pid}-${Date.now()}`
          const served = yield* servedPipe(pipe)
          const place = placeOf(join(yield* folder, "norm"), pipe)
          // Made by the extended form, which keeps every name as written.
          const entries = entriesAt(place)
          for (const made of entries.folders) mkdirSync(win32.toNamespacedPath(made))
          for (const [file, text] of entries.files) writeFileSync(win32.toNamespacedPath(file), text)
          const spellings = spellingsAt(place)
          assert.strictEqual(spellings.length, 80)
          // Named here, not asked of the rule: the spellings in the extended form that Node reads otherwise than as
          // written, and the drive's root in the extended and the device form, which Node reads as the volume.
          const { base, drive } = place
          const byNode = new Set([
            `\\\\?\\${base}\\x\\..\\y`,
            `\\\\?\\${base}\\\\y`,
            `\\\\?\\${base}\\.\\y`,
            `\\\\?\\${drive}\\`,
            `\\\\.\\${drive}\\`
          ])
          // Through a share this machine does not serve, whose folder the look cannot read before it resolves the path.
          const unserved = new Set([`\\\\localhost\\pipe.\\${pipe}`, `\\\\localhost\\pipe \\${pipe}`])
          // Named here, not worked out by the comparison the door makes: the six spellings whose part ends in a period
          // or a space, which Windows' reading drops and Node's keeps, so that the two name two entries, each refused at
          // the door before anything is opened (`refuseAnotherEntry`).
          const twoEntries = new Set([
            `${base}\\State.\\engine.key`,
            `${base}\\State.`,
            `${base}\\State `,
            `${base}\\key.`,
            `${base}\\key `,
            `${base}\\key. .`
          ])
          let refusedAsTwo = 0
          // A device's name is read as each release reads it, so its rows hold only on the release they were recorded on.
          const recordedHere = release() === recordedRelease
          for (const spelling of spellings) {
            const { given } = spelling
            if (spelling.byRelease === true && !recordedHere) continue
            const found = yield* Effect.result(Storage.findStateDirectory(given))
            const refusal = Result.isFailure(found) ? found.failure : undefined
            if (refusedAsFolder(spelling)) {
              assert.deepStrictEqual([refusal?.path, refusal?.reason], [given, reasonOf(spelling)], given)
              continue
            }
            if (byNode.has(given)) {
              assert.strictEqual(refusal?.path, given, given)
              assert.include(
                refusal?.reason,
                `Node, which opens it, reads it as ${win32.toNamespacedPath(given)}`,
                given
              )
              continue
            }
            if (unserved.has(given)) {
              assert.strictEqual(refusal?.path, given, given)
              continue
            }
            if (twoEntries.has(given)) {
              assert.strictEqual(refusal?.path, given, given)
              assert.include(refusal?.reason, ", another entry: name it as Windows reads it", given)
              refusedAsTwo += 1
              continue
            }
            // Taken: the look reaches what Node's own lstat and realpath reach. A folder found is given, or refused by its
            // resolved path, as one not private or no folder is; nothing there is none; and Node's failure is the look's.
            const reached = yield* resolvedByNode(given)
            if ("resolved" in reached) {
              // A file is refused by its resolved path, once resolved, as no folder, or first by a part of that path that
              // ends in a period or a space: either way nothing before the resolve refused it.
              if (isFile(reached.resolved)) {
                assert.deepStrictEqual(
                  [refusal?.path, refusal?.reason],
                  [reached.resolved, afterResolve(reached.resolved)],
                  given
                )
                continue
              }
              if (Result.isSuccess(found)) assert.strictEqual(found.success, reached.resolved, given)
              else assert.strictEqual(refusal?.path, reached.resolved, `${given}: ${refusal?.reason}`)
              // Where the path resolved is the path given, its refusal is not one of those that come before the resolve.
              if (refusal !== undefined && reached.resolved === given) {
                for (const words of doorWords) assert.notInclude(refusal.reason, words, given)
              }
            } else if (reached.code === "ENOENT") {
              assert.isTrue(Result.isSuccess(found) && found.success === undefined, given)
            } else {
              assert.deepStrictEqual([refusal?.path, refusal?.reason], [given, reached.message], given)
            }
          }
          // Each of the six is in the table and was held to the door's refusal.
          assert.strictEqual(refusedAsTwo, twoEntries.size)
          // A private folder beside them, made as `xrio` makes one, is taken by the look whole.
          const made = join(base, "private")
          assert.isTrue(yield* AccessList.makePrivateFolder(made))
          assert.strictEqual(yield* Storage.findStateDirectory(made), yield* Effect.promise(() => realpath(made)))
          yield* connectionTime
          assert.strictEqual(served.connections(), 0)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )
  }
)
