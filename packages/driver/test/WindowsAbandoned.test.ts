// SPDX-License-Identifier: AGPL-3.0-only
// How a launch on Windows judges a launch's directory abandoned: it is this
// user's, holds the file its launcher created and held, and Windows lets it
// rename it, which Windows refuses while any process keeps a file in it open.
// No case here stops a process by its id, which Windows may by then have
// given another process: a launcher ends by a line on its standard input, a
// holder once its standard input closes, and a stand-in browser once a file
// appears or by Node's handle on it.
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Logger,
  Option,
  PlatformError,
  References,
  Schedule,
  Scope
} from "effect"
import { execFileSync, spawn } from "node:child_process"
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { basename, dirname, join, win32 } from "node:path"
import { functionsOf } from "xrio-contract/windows"
import * as Browser from "../src/Browser.ts"
import * as UserDataDir from "../src/UserDataDir.ts"
import type { WindowsFunctions } from "../src/WindowsDirectory.ts"
import * as WindowsDirectoryCalls from "../src/WindowsDirectoryCalls.ts"
import * as Launcher from "./Launcher.ts"
import { heldRemovalChannel, letGo } from "./SlowDirectoryCalls.ts"
import { nodeProgram, standInBrowser } from "./StandInBrowser.ts"

/** The file a launcher creates and holds in its directory on Windows. */
const launcherHold = "xrio-launcher"

/**
 * This clock, `by` later: what a launch made a while after the directories
 * the case made reads, without the case waiting that long. Its sleeps are
 * the clock's own.
 */
const later = (clock: Clock.Clock, by: Duration.Duration): Clock.Clock => {
  const millis = Duration.toMillis(by)
  return {
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + millis,
    currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + millis),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n,
    currentTimeNanos: Effect.map(clock.currentTimeNanos, (now) => now + BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration)
  }
}

/**
 * `clock`, which runs `first` the first time its time is read as an effect,
 * as a sweep reads it to judge a placeholder's age, before giving the time.
 */
const readingFirst = (clock: Clock.Clock, first: Effect.Effect<void>): Clock.Clock => {
  let ran = false
  return {
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
    currentTimeMillis: Effect.andThen(
      Effect.suspend(() => {
        if (ran) return Effect.void
        ran = true
        return first
      }),
      clock.currentTimeMillis
    ),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration)
  }
}

/**
 * A launch's sweep of `directory`, as one made a minute and more after the
 * case's directories runs it, so that no case holds only because its
 * directories are young.
 */
const sweep = (directory: string) =>
  Clock.clockWith((clock) =>
    UserDataDir.removeAbandoned(directory).pipe(
      Effect.provideService(Clock.Clock, later(clock, Duration.seconds(61)))
    )
  )

/** `effect`, as a launch made a day and more after the case's directories runs it, past a placeholder's life. */
const dayLater = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Clock.clockWith((clock) => effect.pipe(Effect.provideService(Clock.Clock, later(clock, Duration.hours(25)))))

/** A directory in `directory` named as a launch's, with a profile's folder in it, and its launcher's file, closed, where `held` says so. */
const launchDirectoryIn = Effect.fn("launchDirectoryIn")(function*(directory: string, held: boolean) {
  const fileSystem = yield* FileSystem.FileSystem
  const launchDirectory = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-browser-" })
  yield* fileSystem.makeDirectory(join(launchDirectory, "user-data"))
  if (held) yield* fileSystem.writeFileString(join(launchDirectory, launcherHold), "")
  return launchDirectory
})

/**
 * A launcher's directory once the launcher has ended at once, as a kill
 * leaves it. Its browser has ended with it: Node puts a child it does not
 * detach, as the driver's spawner does not on Windows, in a job that Windows
 * ends with its parent.
 */
const endedLaunch = Effect.fn("endedLaunch")(function*(environment: Readonly<Record<string, string | undefined>>) {
  const launched = yield* Launcher.start(yield* standInBrowser(), environment)
  yield* launched.endAtOnce
  // As Windows ends the job, a moment after the launcher itself.
  yield* Launcher.untilEnded(launched.browser, "5 seconds")
  yield* untilReleased(launched.launchDirectory)
  return launched
})

/**
 * Waits, at most 10 s, until `directory` can be moved aside and back, each
 * rename tried again on its own until it succeeds: Windows lets go of an
 * ended process's files a moment after its exit, and until then refuses the
 * directory's rename, as it does a live one's.
 */
const untilReleased = Effect.fn("untilReleased")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const aside = `${directory}-released`
  const untilDone = (from: string, to: string) =>
    fileSystem.rename(from, to).pipe(Effect.retry(Schedule.spaced("100 millis")))
  yield* untilDone(directory, aside).pipe(
    Effect.andThen(untilDone(aside, directory)),
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.die("the directory was not let go within 10 s")
    })
  )
})

/**
 * `fileSystem`, the real one, but running `act` with the path the first time
 * an `xrio-removed-*` entry is looked at (`lstat`), before the look: right
 * after a sweep moves a launch's directory aside, as its first look at what
 * it moved. Windows moves it through `node:ffi`, which `fileSystem` does not
 * reach.
 */
const actingOnFirstMove = (
  fileSystem: FileSystem.FileSystem,
  act: (aside: string) => Effect.Effect<void, PlatformError.PlatformError>
): FileSystem.FileSystem => {
  let acted = false
  return {
    ...fileSystem,
    lstat: (path) =>
      Effect.suspend(() => {
        if (acted || !basename(path).startsWith("xrio-removed-")) return fileSystem.lstat(path)
        acted = true
        return Effect.andThen(act(path), fileSystem.lstat(path))
      })
  }
}

/**
 * What a watcher (`Watcher`) does, as a file is about to be created, that
 * tries, as each launcher's file is about to be created in a directory, once `armed` says so, to move that
 * directory away and put a junction to `target` at its path, as another
 * process could; `refused` records, for each try, whether Windows refused
 * the move.
 */
const swappingAtMarker =
  (target: string, refused: Array<boolean>, armed: () => boolean = () => true) => (path: string) => {
    if (basename(path) !== launcherHold || !armed()) return
    const directory = dirname(path)
    const wasRefused = renameRefused(directory, `${directory}-swapped`)
    if (!wasRefused) symlinkSync(target, directory, "junction")
    refused.push(wasRefused)
  }

/**
 * `fileSystem`, the real one, but running `act` with the launch's path the
 * first time a placeholder is written, before the write: right after a
 * launch's close moves its directory aside, through `node:ffi` on Windows,
 * and before the placeholder takes its path.
 */
const actingBeforePlaceholder = (
  fileSystem: FileSystem.FileSystem,
  act: (path: string) => Effect.Effect<void, PlatformError.PlatformError>
): FileSystem.FileSystem => {
  let acted = false
  return {
    ...fileSystem,
    writeFileString: (path, data, options) =>
      Effect.suspend(() => {
        if (acted || data !== UserDataDir.placeholderText) return fileSystem.writeFileString(path, data, options)
        acted = true
        return Effect.andThen(act(path), fileSystem.writeFileString(path, data, options))
      })
  }
}

/** A failure of `method` on `path` as Windows gives one for an entry a process holds: refused. */
const refusedOn = (method: string, path: string) =>
  PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method, pathOrDescriptor: path })

/**
 * What a watcher (`Watcher`) does as a handle closes that, once a launch's
 * launcher's file in `directory` is closed, the first time, and before its
 * close moves its directory aside, moves that directory on to `replaced` and
 * puts a file of another's at its path, as another process could; `replace`
 * is given the launch's path.
 */
const replacingAtClose = (directory: string, replace: (path: string) => void) => {
  let done = false
  return (path: string) => {
    const launchDirectory = dirname(path)
    if (done || basename(path) !== launcherHold || !basename(launchDirectory).startsWith("xrio-browser-")) return
    done = true
    replace(launchDirectory)
    renameSync(launchDirectory, join(directory, "replaced"))
    writeFileSync(launchDirectory, "another's")
  }
}

/**
 * What a launch on Windows does through its calls of `kernel32.dll` and
 * `ntdll.dll`, by the path each is about, as `watchingCalls` tells it, for a
 * case to act at that
 * moment, as another process could: an entry about to be opened; a file
 * about to be created, never opened, as the launcher's file is; an entry
 * opened; a directory's listing read to its end; a handle closed; and an
 * entry removed, once the handle through which its removal was asked has
 * closed. `refusesRemoval` makes Windows refuse the removal of an entry it
 * names, as Windows does one a process holds; `refusesCreation`, the
 * creation of a file it names, as Windows does where it is denied; and
 * `refusesRemovalOfReadOnly`, the one call that removes a read-only entry,
 * as a Windows or a file system that does not offer it does; and
 * `refusesReadOnlyAttribute`, setting an entry's read-only attribute, as
 * Windows does where an entry's access list denies writing its attributes.
 */
interface Watcher {
  readonly opening?: (path: string) => void
  readonly creating?: (path: string) => void
  readonly opened?: (path: string) => void
  readonly listed?: (path: string) => void
  readonly closed?: (path: string) => void
  readonly removed?: (path: string) => void
  readonly refusesRemoval?: (path: string) => boolean
  readonly refusesCreation?: (path: string) => boolean
  readonly refusesRemovalOfReadOnly?: boolean
  readonly refusesReadOnlyAttribute?: boolean
}

/** `FileDispositionInfo` and `FileDispositionInfoEx`, by which a removal through a handle is asked. */
const removalClasses = new Set([4, 21])

/** `FileDispositionInfoEx`, by which one call removes a read-only entry too. */
const removalOfReadOnlyClass = 21

/** `FileBasicInfo`, by which an entry's attributes are set, where in its record they are, and the read-only one. */
const basicInformationClass = 0
const basicAttributesAt = 32
const readOnlyAttribute = 0x1

/** `NtCreateFile`'s disposition that creates an entry, and never opens one, and its status where Windows denies it. */
const FILE_CREATE = 2
const STATUS_ACCESS_DENIED = 0xc0000022

/** `FileFullDirectoryRestartInfo` and `FileFullDirectoryInfo`, by which a directory's names are read. */
const listingClasses = new Set([15, 14])

/**
 * A path as a call gives it, UTF-16, ended by a NUL or not, as Node writes
 * it: without the extended form's start, or the object manager's.
 */
const pathOf = (wide: Buffer) => {
  const text = wide.toString("utf16le").replace(/\0$/u, "")
  return text.startsWith("\\\\?\\") || text.startsWith("\\??\\") ? text.slice(4) : text
}

/**
 * The root and the name an `OBJECT_ATTRIBUTES` that `UserDataDir` gives
 * `NtCreateFile` holds: the root's handle at 8, and the name's
 * `UNICODE_STRING`, then its characters, after the 48 bytes of the record
 * itself, in the same buffer.
 */
const objectNameOf = (attributes: Buffer) => ({
  root: attributes.readBigUInt64LE(8),
  name: attributes.subarray(64, 64 + attributes.readUInt16LE(48))
})

/**
 * A launch's calls about its directory, made in this thread
 * (`WindowsDirectoryCalls.inThisThread`), through Windows' own functions, but
 * telling `watcher` what each does (`Watcher`), by the path it opened its
 * handle by: for an open relative to a directory's handle, that directory's
 * path and the name.
 */
const watchingCalls = (watcher: Watcher) => {
  const paths = new Map<bigint, string>()
  const removing = new Set<bigint>()
  return WindowsDirectoryCalls.inThisThread((kernel: WindowsFunctions): WindowsFunctions => ({
    ...kernel,
    NtCreateFile: (
      handle,
      access,
      attributes,
      ioStatus,
      size,
      fileAttributes,
      share,
      disposition,
      options,
      ea,
      eaSize
    ) => {
      const { root, name } = objectNameOf(attributes)
      const path = root === 0n ? pathOf(name) : `${paths.get(root) ?? ""}\\${name.toString("utf16le")}`
      watcher.opening?.(path)
      if (disposition === FILE_CREATE) watcher.creating?.(path)
      if (disposition === FILE_CREATE && watcher.refusesCreation?.(path) === true) return STATUS_ACCESS_DENIED
      const status = kernel.NtCreateFile(
        handle,
        access,
        attributes,
        ioStatus,
        size,
        fileAttributes,
        share,
        disposition,
        options,
        ea,
        eaSize
      )
      if (status === 0) {
        paths.set(handle.readBigUInt64LE(0), path)
        watcher.opened?.(path)
      }
      return status
    },
    CreateFileW: (path, access, share, security, disposition, flags, template) => {
      const name = pathOf(path)
      watcher.opening?.(name)
      const handle = kernel.CreateFileW(path, access, share, security, disposition, flags, template)
      if (handle !== 0n && BigInt.asUintN(64, handle) !== 0xffffffffffffffffn) {
        paths.set(handle, name)
        watcher.opened?.(name)
      }
      return handle
    },
    GetFileInformationByHandleEx: (handle, informationClass, information, size) => {
      const read = kernel.GetFileInformationByHandleEx(handle, informationClass, information, size)
      const path = paths.get(handle)
      // The call that gives nothing more ends the listing.
      if (read === 0 && listingClasses.has(informationClass) && path !== undefined) watcher.listed?.(path)
      return read
    },
    SetFileInformationByHandle: (handle, informationClass, information, size) => {
      const path = paths.get(handle)
      const removal = removalClasses.has(informationClass)
      if (removal && path !== undefined && watcher.refusesRemoval?.(path) === true) return 0
      if (informationClass === removalOfReadOnlyClass && watcher.refusesRemovalOfReadOnly === true) return 0
      const setsReadOnly = informationClass === basicInformationClass
        && (information.readUInt32LE(basicAttributesAt) & readOnlyAttribute) !== 0
      if (setsReadOnly && watcher.refusesReadOnlyAttribute === true) return 0
      const set = kernel.SetFileInformationByHandle(handle, informationClass, information, size)
      if (removal && set !== 0) removing.add(handle)
      return set
    },
    CloseHandle: (handle) => {
      const closed = kernel.CloseHandle(handle)
      const path = paths.get(handle)
      paths.delete(handle)
      if (path !== undefined) watcher.closed?.(path)
      if (removing.delete(handle) && path !== undefined) watcher.removed?.(path)
      return closed
    }
  }))
}

/** Whether `rename` from `from` to `to` was refused, as Windows refuses to move an entry a handle holds. */
const renameRefused = (from: string, to: string) => {
  try {
    renameSync(from, to)
    return false
  } catch {
    return true
  }
}

/** What a case calls of `kernel32.dll` to make a directory a junction in place (`junctionInPlace`). */
interface JunctionCalls {
  readonly CreateFileW: (
    path: Buffer,
    access: number,
    share: number,
    security: bigint,
    disposition: number,
    flags: number,
    template: bigint
  ) => bigint
  readonly DeviceIoControl: (
    handle: bigint,
    code: number,
    input: Buffer,
    inputSize: number,
    output: bigint,
    outputSize: number,
    returned: Buffer,
    overlapped: bigint
  ) => number
  readonly CloseHandle: (handle: bigint) => number
}

/** `node:ffi`'s `dlopen`, as a case opens `kernel32.dll` with it for `JunctionCalls`. */
type JunctionOpen = (path: string, signatures: object) => { readonly functions: JunctionCalls }

/** Whether `value`, `node:ffi`'s `dlopen` as read, is a function, which `junctionInPlace` calls as `JunctionOpen`. */
const isJunctionOpen = (value: unknown): value is JunctionOpen => typeof value === "function"

/**
 * Makes the directory at `folder`, which must be empty, a junction to
 * `target` in place, as another process of this user could, without moving
 * it: a mount point's reparse data set on it (`FSCTL_SET_REPARSE_POINT`),
 * through a handle that shares every access with the handles already open on
 * it. Says whether Windows did.
 */
const junctionInPlace = (folder: string, target: string) => {
  const dlopen: unknown = Reflect.get(process.getBuiltinModule("node:ffi") ?? {}, "dlopen")
  if (!isJunctionOpen(dlopen)) return false
  const { functions } = dlopen("kernel32.dll", {
    CreateFileW: {
      arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"],
      return: "pointer"
    },
    DeviceIoControl: {
      arguments: ["pointer", "uint32", "buffer", "uint32", "uint64", "uint32", "buffer", "uint64"],
      return: "int32"
    },
    CloseHandle: { arguments: ["pointer"], return: "int32" }
  })
  const substitute = Buffer.from(`\\??\\${target}`, "utf16le")
  // REPARSE_DATA_BUFFER for a mount point: its tag, its data's length, then the substitute name, NUL, an empty
  // print name, NUL.
  const data = Buffer.alloc(8 + 8 + substitute.byteLength + 4)
  data.writeUInt32LE(0xa0000003, 0)
  data.writeUInt16LE(8 + substitute.byteLength + 4, 4)
  data.writeUInt16LE(0, 8)
  data.writeUInt16LE(substitute.byteLength, 10)
  data.writeUInt16LE(substitute.byteLength + 2, 12)
  data.writeUInt16LE(0, 14)
  substitute.copy(data, 16)
  const handle = functions.CreateFileW(
    Buffer.from(`${win32.toNamespacedPath(folder)}\0`, "utf16le"),
    0x40000000,
    0x7,
    0n,
    3,
    0x02000000 | 0x00200000,
    0n
  )
  if (handle === 0n || BigInt.asUintN(64, handle) === 0xffffffffffffffffn) return false
  try {
    return functions.DeviceIoControl(handle, 0x000900a4, data, data.byteLength, 0n, 0, Buffer.alloc(4), 0n) !== 0
  } finally {
    functions.CloseHandle(handle)
  }
}

/**
 * Calls made on a worker that holds each removal of a launch's directory
 * until the case lets it go (`SlowDirectoryCalls.ts`), as a call a real-time
 * scanner holds would; and `entered`, which waits until the worker holds one
 * and gives what lets it go. It listens from when it is made, until the
 * scope closes.
 */
const heldRemovals = Effect.fn("heldRemovals")(function*() {
  let gate: Int32Array | undefined
  let waiting: ((gate: Int32Array) => void) | undefined
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const channel = new BroadcastChannel(heldRemovalChannel)
      channel.addEventListener("message", (event) => {
        if (!(event instanceof MessageEvent) || !(event.data instanceof Int32Array)) return
        gate = event.data
        waiting?.(event.data)
      })
      return channel
    }),
    (channel) => Effect.sync(() => channel.close())
  )
  const entered = Effect.callback<() => void>((resume) => {
    const given = (held: Int32Array) => resume(Effect.succeed(() => letGo(held)))
    if (gate !== undefined) return given(gate)
    waiting = given
  })
  return {
    calls: WindowsDirectoryCalls.throughWorker(new URL("./SlowDirectoryCalls.ts", import.meta.url)),
    entered
  }
})

/** Windows' own functions, as `node:ffi` opens them, for a case to make what Node cannot. */
const caseKernel = functionsOf("a case's own calls", process.getBuiltinModule("node:ffi"), "this Node has no node:ffi")
  .pipe(Effect.map((functions) => functions.kernel), Effect.orDie)

/**
 * Moves the entry at `from` into `directory`, under a name that holds an
 * unpaired surrogate of UTF-16, `a`, U+D800, then `b`, which Windows keeps as
 * it is, and which Node's listing of a directory gives with U+FFFD in the
 * surrogate's place, so that the path it lists names no entry. Fails the
 * case where it cannot, or where Node lists it otherwise.
 */
const toUnpairedName = Effect.fn("toUnpairedName")(function*(from: string, directory: string) {
  const kernel = yield* caseKernel
  const to = Buffer.concat([
    Buffer.from(`${win32.toNamespacedPath(directory)}\\a`, "utf16le"),
    Buffer.from([0x00, 0xd8]),
    Buffer.from("b\0", "utf16le")
  ])
  assert.notStrictEqual(kernel.MoveFileExW(Buffer.from(`${win32.toNamespacedPath(from)}\0`, "utf16le"), to, 0), 0)
  const listed = readdirSync(directory).find((name) => name.startsWith("a") && name.endsWith("b")) ?? ""
  assert.include(listed, "\uFFFD", "listed with U+FFFD in its place")
  assert.isFalse(existsSync(join(directory, listed)), "the path Node lists names no entry")
})

/**
 * A stand-in browser that this process starts itself, detached, so that
 * nothing ends it but the case, in a launch's directory of its own in
 * `directory`, which its launcher held and let go. It keeps its profile's
 * `lockfile` open, as Chromium does, and once its pipes are closed runs until
 * the case lets it end, which `letEnd` does, waiting for its exit. When the
 * scope closes, from its start on, its pipes are closed and it is let end
 * too, ended by Node's handle on it should it not end within 10 s, and
 * waited for 5 s more, past which the case fails. `started` is given the
 * process as it starts. `program`, where given, runs in place of the
 * stand-in.
 */
const runningBrowser = Effect.fn("runningBrowser")(function*(
  directory: string,
  started: (browser: ReturnType<typeof spawn>) => void = () => {},
  given?: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const stop = join(yield* fileSystem.makeTempDirectoryScoped(), "stop")
  const program = given ?? (yield* standInBrowser({ until: stop }))
  const launchDirectory = yield* launchDirectoryIn(directory, true)
  const browser = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const process = spawn(program, [`--user-data-dir=${join(launchDirectory, "user-data")}`], {
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
        detached: true
      })
      started(process)
      return process
    }),
    (process) =>
      Effect.sync(() => closePipes(process)).pipe(
        Effect.andThen(Effect.ignore(fileSystem.writeFileString(stop, ""))),
        Effect.andThen(endedWithin(process, 10_000)),
        Effect.flatMap((ended) =>
          ended ? Effect.succeed(true) : Effect.sync(() => process.kill()).pipe(
            Effect.andThen(endedWithin(process, 5_000))
          )
        ),
        Effect.flatMap((ended) => ended ? Effect.void : Effect.die("the stand-in browser did not end"))
      )
  )
  // Its first line comes once it holds its lockfile; an exit or a failed start before it fails the case.
  const ready = yield* Effect.callback<string>((resume) => {
    browser.stderr?.once("data", () => resume(Effect.succeed("ready")))
    browser.once("exit", (code) => resume(Effect.succeed(`exited with ${code}`)))
    browser.once("error", (error) => resume(Effect.succeed(`did not start: ${error.message}`)))
  }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed("said nothing within 10 s") }))
  assert.strictEqual(ready, "ready", "the stand-in browser started")
  closePipes(browser)
  const letEnd = fileSystem.writeFileString(stop, "").pipe(
    Effect.andThen(endedWithin(browser, 10_000)),
    Effect.flatMap((ended) => ended ? Effect.void : Effect.die("the stand-in browser did not end within 10 s"))
  )
  return { launchDirectory, letEnd }
})

/**
 * A process that runs in `folder`, which Windows then lets no one remove, as
 * it does a folder in which a process keeps a file open without sharing its
 * removal, until the scope closes. Its scope's close ends it by closing its
 * standard input, and waits for its exit, ending it by Node's handle on it
 * should it not end within 10 s, and failing the case should it not end
 * within 5 s more. Given once it runs; a holder that cannot start, or that
 * ends or says nothing within 10 s, fails the case. `script`, where given,
 * is the Node script it runs in place of one that says it runs and then
 * runs until its standard input closes.
 */
const holderIn = Effect.fn("holderIn")(function*(
  folder: string,
  script: string = "console.log('running'); process.stdin.resume()"
) {
  const holder = yield* Effect.acquireRelease(
    Effect.sync(() =>
      spawn(process.execPath, ["-e", script], {
        cwd: folder,
        stdio: ["pipe", "pipe", "ignore"]
      })
    ),
    (child) =>
      Effect.sync(() => child.stdin?.end()).pipe(
        Effect.andThen(endedWithin(child, 10_000)),
        Effect.flatMap((ended) =>
          ended ? Effect.succeed(true) : Effect.sync(() => child.kill()).pipe(Effect.andThen(endedWithin(child, 5_000)))
        ),
        Effect.flatMap((ended) => ended ? Effect.void : Effect.die("the holder did not end"))
      )
  )
  // Its working folder is opened as it starts to run, after Node's spawn event; its line comes once it runs.
  yield* Effect.callback<void>((resume) => {
    holder.stdout?.once("data", () => resume(Effect.void))
    holder.once("exit", (code) => resume(Effect.die(`the holder exited with ${code}`)))
    holder.once("error", (error) => resume(Effect.die(`the holder did not start: ${error.message}`)))
  }).pipe(
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder said nothing within 10 s") })
  )
  return holder
})

/** A launch of Browser's own, with a stand-in browser, in this process. */
const launchOptions = (executablePath: string): Browser.LaunchOptions => ({
  executablePath,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

/** Windows' own `icacls`, from the system folder. */
const icacls = win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe")

/**
 * The access list of the entry at `path`, as `icacls /save` writes it: in
 * Windows' security descriptor language, which names well-known accounts by
 * the same code in every language, Authenticated Users as `AU`.
 */
const accessListOf = Effect.fn("accessListOf")(function*(path: string) {
  const saved = join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), "list")
  execFileSync(icacls, [path, "/save", saved])
  return readFileSync(saved, "utf16le")
})

/** Whether an access list `accessListOf` gave has an entry for Authenticated Users. */
const letsAuthenticatedUsers = (list: string) => list.includes(";AU)")

/**
 * Whether every entry of `directory` is a placeholder named as a launch's
 * directory (`UserDataDir.placeholderText`), as a launch leaves at its
 * directory's path on Windows once it is removed.
 */
const onlyPlaceholders = Effect.fn("onlyPlaceholders")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  for (const name of yield* fileSystem.readDirectory(directory)) {
    if (!name.startsWith("xrio-browser-")) return false
    const text = yield* fileSystem.readFileString(join(directory, name)).pipe(Effect.option)
    if (Option.getOrUndefined(text) !== UserDataDir.placeholderText) return false
  }
  return true
})

/** Closes the DevTools pipes of a stand-in browser this process started, as a launcher that ends closes them. */
const closePipes = (browser: ReturnType<typeof spawn>) => {
  for (const pipe of [browser.stdio[3], browser.stdio[4]]) pipe?.destroy()
}

/** Whether `child` has ended within `millis` milliseconds, as Node's handle on it says. */
const endedWithin = (child: ReturnType<typeof spawn>, millis: number) =>
  Effect.callback<boolean>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.succeed(true))
    const timer = setTimeout(() => resume(Effect.succeed(false)), millis)
    child.once("exit", () => {
      clearTimeout(timer)
      resume(Effect.succeed(true))
    })
  })

layer(NodeServices.layer, { excludeTestServices: true })("removeAbandoned on Windows", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "removes a directory whose launcher has ended, and its browser with it, as after a kill, at once",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory, environment } = yield* Launcher.temporaryDirectory()
        const launched = yield* endedLaunch(environment)
        assert.isTrue(yield* fileSystem.exists(launched.launchDirectory), "left behind by the ended launcher")

        // A launch right after, with no time passed.
        yield* UserDataDir.removeAbandoned(directory)
        assert.strictEqual(
          (yield* fileSystem.stat(launched.launchDirectory)).type,
          "File",
          "a placeholder in its place"
        )
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(launched.launchDirectory)])
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose launch has not yet opened its file, however old",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // As `make` leaves it between creating it and opening its file.
        const starting = yield* launchDirectoryIn(directory, false)

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(starting))
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch whose launcher cannot create its file, and removes its directory as it fails",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but the launcher's file cannot be created.
        const failing = watchingCalls({ refusesCreation: (path) => basename(path) === launcherHold })
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        const made = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, failing),
          Effect.exit
        )
        assert.isTrue(Exit.isFailure(made), "the launch fails")
        assert.include(String(made), "Windows agreed to remove it", "the failure says the directory went")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [], "its directory is gone")

        yield* Scope.close(launch, Exit.void)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [], "nothing left by its close")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "never removes an empty directory put at its launch's path once its own is gone, when its launcher cannot create its file",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The launcher's file cannot be created; and once the handle that created the launch's directory closes,
        // which removes it, another process puts an empty directory of its own at its path.
        let replacement = ""
        const failing = watchingCalls({
          refusesCreation: (path) => basename(path) === launcherHold,
          closed: (path) => {
            if (replacement !== "" || !basename(path).startsWith("xrio-browser-")) return
            replacement = path
            mkdirSync(path)
          }
        })
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        const made = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, failing),
          Effect.exit
        )
        assert.isTrue(Exit.isFailure(made), "the launch fails")
        yield* Scope.close(launch, Exit.void)
        yield* sweep(directory)

        assert.notStrictEqual(replacement, "", "replaced once its own was gone")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(replacement)])
        assert.deepStrictEqual(yield* fileSystem.readDirectory(replacement), [], "left as it was")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "creates its launcher's file in the directory it created, so that a directory swapped in at its path once it is created keeps what is in it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // Once the handle that created the launch's directory closes, another process tries to move the directory
        // on and put a directory of its own at its path, with an entry of its own in it.
        const refused: Array<boolean> = []
        let replacement = ""
        const swapping = watchingCalls({
          closed: (path) => {
            if (refused.length > 0 || !basename(path).startsWith("xrio-browser-")) return
            const wasRefused = renameRefused(path, join(directory, "moved-on"))
            refused.push(wasRefused)
            if (wasRefused) return
            replacement = path
            mkdirSync(path)
            writeFileSync(join(path, "kept"), "another's")
          }
        })
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, swapping),
          Effect.ignore
        )
        yield* Scope.close(launch, Exit.void)
        yield* sweep(directory)

        if (replacement !== "") {
          const kept = (yield* fileSystem.readDirectory(directory)).filter((name) => name !== "moved-on")
          assert.lengthOf(kept, 1, "the swapped-in directory is left, at its path or where its close moved it")
          assert.strictEqual(
            readFileSync(join(directory, kept[0] ?? "", "kept"), "utf8"),
            "another's",
            "and what is in it"
          )
        }
        assert.deepStrictEqual(refused, [true], "the move refused while its launcher's file holds it")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory that is no launch's, though named as one, however old",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const backup = join(directory, "xrio-browser-backup")
        yield* fileSystem.makeDirectory(backup)
        yield* fileSystem.writeFileString(join(backup, "kept"), "a user's own")

        yield* sweep(directory)
        assert.strictEqual(yield* fileSystem.readFileString(join(backup, "kept")), "a user's own")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose browser still runs, with no launcher, and removes it once the browser has ended",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const { launchDirectory, letEnd } = yield* runningBrowser(directory)

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(launchDirectory), "kept while its browser runs")

        yield* letEnd
        yield* sweep(directory)
        assert.strictEqual((yield* fileSystem.stat(launchDirectory)).type, "File", "a placeholder in its place")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose launcher holds it, and one in which a process keeps a file open, however old",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(launch, Exit.void))
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        // As a launch's directory whose launcher has gone, with a file still open in a folder of its profile.
        const opened = yield* launchDirectoryIn(directory, true)
        const holder = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
        yield* fileSystem.open(join(opened, "user-data", "Cookies"), { flag: "w" }).pipe(Scope.provide(holder))

        yield* sweep(directory)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [basename(launchDirectory), basename(opened)].toSorted()
        )

        // Each goes once let go: the open file by a later launch, behind a placeholder, the launcher's own with its
        // scope.
        yield* Scope.close(holder, Exit.void)
        yield* sweep(directory)
        assert.strictEqual((yield* fileSystem.stat(opened)).type, "File", "a placeholder in its place")
        yield* Scope.close(launch, Exit.void)
        assert.isTrue(yield* onlyPlaceholders(directory), "both gone, a placeholder in the place of each")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [basename(opened), basename(launchDirectory)].toSorted()
        )
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes a directory already moved aside that holds its launcher's file, and leaves those that hold none or a folder at its name",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // As a removal cut short leaves it: the launcher's file goes last.
        const removing = yield* fileSystem.makeTempDirectory({ directory, prefix: "xrio-removed-" })
        yield* fileSystem.writeFileString(join(removing, launcherHold), "")
        yield* fileSystem.writeFileString(join(removing, "Local State"), "{}")
        // A user's own, named as one: one without the file, and, of each prefix, one with a folder at its name.
        const unrelated = ["xrio-removed-backup", "xrio-removed-folder", "xrio-browser-folder"].map((name) =>
          join(directory, name)
        )
        for (const [index, folder] of unrelated.entries()) {
          yield* fileSystem.makeDirectory(folder)
          yield* fileSystem.writeFileString(join(folder, "kept"), "a user's own")
          if (index > 0) yield* fileSystem.makeDirectory(join(folder, launcherHold))
        }

        yield* sweep(directory)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          unrelated.map((folder) => basename(folder)).toSorted()
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "keeps the launcher's file of a directory whose removal was refused, and removes the rest once let go",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { launchDirectory, userDataDir } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        const holding = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holding, Exit.void))
        yield* holderIn(userDataDir).pipe(Scope.provide(holding))
        yield* Scope.close(launch, Exit.void)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(launchDirectory)).toSorted(),
          [launcherHold, "user-data"].toSorted(),
          "the launcher's file stays beside what could not go"
        )

        // Windows refused to move it aside while the holder ran in it, so it is still at its own path, which the sweep
        // leaves a placeholder at.
        yield* Scope.close(holding, Exit.void)
        yield* UserDataDir.removeAbandoned(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(launchDirectory)])
        assert.strictEqual(
          yield* fileSystem.readFileString(launchDirectory),
          UserDataDir.placeholderText,
          "a placeholder in its place"
        )
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "keeps the launcher's file of a directory in which an entry was put after its removal listed it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but a folder appears in a directory moved aside once listed.
        const late = watchingCalls({
          listed: (path) => {
            if (basename(path).startsWith("xrio-removed-")) mkdirSync(join(path, "late"))
          }
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, late)
        )
        yield* Scope.close(launch, Exit.void)
        const aside = (yield* fileSystem.readDirectory(directory)).find((name) => name.startsWith("xrio-removed-"))
        assert.isDefined(aside, "moved aside")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(join(directory, aside ?? ""))).toSorted(),
          [launcherHold, "late"].toSorted(),
          "the launcher's file stays beside the late entry"
        )

        yield* UserDataDir.removeAbandoned(directory)
        assert.isTrue(yield* onlyPlaceholders(directory), "removed, a placeholder at the launch's path")
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "warns, naming the directory, when the launcher's file cannot be created again beside a late entry",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but a folder appears in a directory moved aside once listed, and the launcher's file cannot
        // be created in it.
        const appearing = watchingCalls({
          listed: (path) => {
            if (basename(path).startsWith("xrio-removed-")) mkdirSync(join(path, "late"))
          },
          refusesCreation: (path) =>
            basename(path) === launcherHold && basename(dirname(path)).startsWith("xrio-removed-")
        })
        const warned: Array<string> = []
        const logger = Logger.make((entry) => {
          const named = entry.fiber.getRef(References.CurrentLogAnnotations)["directory"]
          if (entry.logLevel === "Warn") warned.push(`${String(entry.message)} ${String(named)}`)
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, appearing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        yield* Scope.close(launch, Exit.void)
        const aside = (yield* fileSystem.readDirectory(directory)).find((name) => name.startsWith("xrio-removed-"))
        assert.include(
          warned,
          `Could not create the launcher's file again in a launch's directory that is not empty ${
            join(directory, aside ?? "")
          }`
        )
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "gives its launcher's file to a directory put back and held at its path as it was removed, and removes it once let go",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const holding = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holding, Exit.void))
        // The real file system, but once the directory is moved aside, a writer that finishes late puts its profile
        // back at its path and keeps running in it.
        let putBack = false
        const late = actingOnFirstMove(fileSystem, () =>
          Effect.suspend(() => {
            putBack = true
            return fileSystem.makeDirectory(join(released, "user-data", "Default"), { recursive: true }).pipe(
              Effect.andThen(holderIn(join(released, "user-data")).pipe(Scope.provide(holding)))
            )
          }))

        yield* sweep(directory).pipe(Effect.provideService(FileSystem.FileSystem, late))
        assert.isTrue(putBack, "put back as it was removed")
        assert.include(yield* fileSystem.readDirectory(released), launcherHold, "given its launcher's file")

        yield* Scope.close(holding, Exit.void)
        yield* sweep(directory)
        assert.strictEqual(
          yield* fileSystem.readFileString(released),
          UserDataDir.placeholderText,
          "a placeholder in its place"
        )
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "gives its launcher's file to a directory put back as it was removed and moved aside again, should its removal fail",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const again = `${join(directory, basename(released).replace("xrio-browser-", "xrio-removed-"))}-1`
        // The real file system, but once the directory is moved aside, a writer puts its profile back at its path,
        // without holding it; and the real calls, but Windows refuses to remove what is moved aside after that.
        let putBack = false
        const late = actingOnFirstMove(fileSystem, () =>
          Effect.suspend(() => {
            putBack = true
            return fileSystem.makeDirectory(join(released, "user-data", "Default"), { recursive: true })
          }))
        const refusing = watchingCalls({ refusesRemoval: (path) => path.startsWith(again) })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, late),
          Effect.provideService(WindowsDirectoryCalls.Calls, refusing)
        )
        assert.isTrue(putBack, "put back as it was removed")
        assert.include(yield* fileSystem.readDirectory(again), launcherHold, "given its launcher's file")

        yield* sweep(directory)
        assert.isFalse(yield* fileSystem.exists(again), "removed by a later sweep")
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "warns, naming the directory, when a file of its launcher's file's name in another case holds that name in a directory put back as it was removed",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const again = `${Launcher.removalOf(released)}-1`
        // The real file system, but once the directory is moved aside, a writer puts a directory back at its path with
        // a file of the launcher's file's name in another case, which takes that name where names have no case of their
        // own, and which no sweep takes as the launcher's file.
        const other = launcherHold.toUpperCase()
        const late = actingOnFirstMove(fileSystem, () =>
          fileSystem.makeDirectory(released).pipe(
            Effect.andThen(fileSystem.writeFileString(join(released, other), ""))
          ))
        const warned: Array<string> = []
        const logger = Logger.make((entry) => {
          const named = entry.fiber.getRef(References.CurrentLogAnnotations)["directory"]
          if (entry.logLevel === "Warn") {
            warned.push(`${String(entry.message)} ${String(named)}`)
          }
        })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, late),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        assert.include(warned, `Could not give a directory put back at a launch's path its launcher's file ${again}`)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(again), [other], "left where it was moved, as it was")
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "warns, naming the directory, when it cannot give its launcher's file to a directory put back and held",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const holding = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holding, Exit.void))
        // As the put-back case, but the launcher's file cannot be created at the launch's path.
        let putBack = false
        const late = actingOnFirstMove(fileSystem, () =>
          Effect.suspend(() => {
            putBack = true
            return fileSystem.makeDirectory(join(released, "user-data", "Default"), { recursive: true }).pipe(
              Effect.andThen(holderIn(join(released, "user-data")).pipe(Scope.provide(holding)))
            )
          }))
        const refusing = watchingCalls({ refusesCreation: (path) => path === join(released, launcherHold) })
        const warned: Array<string> = []
        const logger = Logger.make((entry) => {
          const named = entry.fiber.getRef(References.CurrentLogAnnotations)["directory"]
          if (entry.logLevel === "Warn") warned.push(`${String(entry.message)} ${String(named)}`)
        })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, late),
          Effect.provideService(WindowsDirectoryCalls.Calls, refusing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        assert.isTrue(putBack, "put back as it was removed")
        assert.include(warned, `Could not give a directory put back at a launch's path its launcher's file ${released}`)
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "gives its launcher's file to its own launch's directory put back before the close's placeholder, and a later launch removes it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real file system, but once the close moves the directory aside, a writer puts its profile back first.
        let putBack = ""
        const late = actingBeforePlaceholder(fileSystem, (path) =>
          Effect.suspend(() => {
            putBack = path
            return fileSystem.makeDirectory(join(path, "user-data", "Default"), { recursive: true })
          }))
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, late)
        )
        yield* Scope.close(launch, Exit.void)
        assert.strictEqual(putBack, launchDirectory, "put back as it closed")
        assert.include(yield* fileSystem.readDirectory(launchDirectory), launcherHold, "given its launcher's file")

        yield* sweep(directory)
        assert.strictEqual(yield* fileSystem.readFileString(launchDirectory), UserDataDir.placeholderText)
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a placeholder where its own launch's directory was, which a writer that finishes late cannot put back",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        yield* Scope.close(launch, Exit.void)

        // As a process of its browser's that outlived its close makes the directories of the file it writes.
        const late = yield* fileSystem.makeDirectory(join(launchDirectory, "user-data", "Default"), { recursive: true })
          .pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(late), "nothing can be made at its path")
        assert.strictEqual(
          yield* fileSystem.readFileString(launchDirectory),
          UserDataDir.placeholderText,
          "a placeholder in its place"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes the placeholder a launch left at its directory's path once it is a day old, and leaves a younger one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        yield* Scope.close(launch, Exit.void)

        // A launch a minute later leaves it; one a day later removes it.
        yield* sweep(directory)
        assert.strictEqual(
          yield* fileSystem.readFileString(launchDirectory),
          UserDataDir.placeholderText,
          "left while young"
        )
        yield* Clock.clockWith((clock) =>
          UserDataDir.removeAbandoned(directory).pipe(
            Effect.provideService(Clock.Clock, later(clock, Duration.hours(25)))
          )
        )
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [], "removed once a day old")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "never takes, however old, a file that holds anything but a placeholder's text, an empty one too, or a folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const kept = join(directory, "xrio-browser-notes")
        yield* fileSystem.writeFileString(kept, "a user's own")
        const empty = join(directory, "xrio-browser-empty")
        yield* fileSystem.writeFileString(empty, "")
        // Of the placeholder's very size, so that only its text tells it apart.
        const sameSize = join(directory, "xrio-browser-same-size")
        const sameSizeText = `x${UserDataDir.placeholderText.slice(1)}`
        yield* fileSystem.writeFileString(sameSize, sameSizeText)
        const folder = join(directory, "xrio-browser-folder")
        yield* fileSystem.makeDirectory(folder)
        // Beside a launch's own placeholder, which goes.
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        yield* Scope.close(launch, Exit.void)

        yield* Clock.clockWith((clock) =>
          UserDataDir.removeAbandoned(directory).pipe(
            Effect.provideService(Clock.Clock, later(clock, Duration.days(30)))
          )
        )
        assert.isFalse(yield* fileSystem.exists(launchDirectory), "the placeholder goes")
        assert.strictEqual(yield* fileSystem.readFileString(kept), "a user's own")
        assert.strictEqual(yield* fileSystem.readFileString(empty), "", "an empty file of a user's own stays")
        assert.strictEqual(yield* fileSystem.readFileString(sameSize), sameSizeText, "one of the same size stays")
        assert.isTrue(yield* fileSystem.exists(folder))
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes a junction put where its launch's directory was moved aside as itself, and leaves what it points to",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        const replaced = join(directory, "replaced")
        // The real file system, but the directory moved aside is moved on at once, a junction to the target in its place.
        const replacing = actingBeforePlaceholder(fileSystem, (path) =>
          fileSystem.rename(Launcher.removalOf(path), replaced).pipe(
            Effect.andThen(Effect.sync(() =>
              symlinkSync(target, Launcher.removalOf(path), "junction")
            ))
          ))
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, replacing)
        )
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"])
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [basename(target), "replaced", basename(launchDirectory)].toSorted(),
          "the junction is gone"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "puts back a file another process puts at its launch's path once its launcher's file is closed, before the close moves it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but once the launcher's file is closed, and before the close moves its directory aside, a
        // file of another's takes the directory's place.
        let replaced = ""
        const replacing = watchingCalls({ closed: replacingAtClose(directory, (path) => (replaced = path)) })
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, replacing)
        )
        yield* Scope.close(launch, Exit.void)

        assert.strictEqual(replaced, launchDirectory, "replaced as it closed")
        assert.strictEqual(yield* fileSystem.readFileString(launchDirectory), "another's", "put back as it was")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("xrio-removed-")),
          [],
          "nothing left under a name to remove"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "holds a directory put back at its launch's path while it gives it its launcher's file, so that no junction can take its place",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // The real file system, but once the close moves its directory aside, a writer puts its profile back at its
        // path; and the real calls, but as the launcher's file is created there, once the launch is made, another
        // process tries to swap in a junction.
        const refused: Array<boolean> = []
        let made = false
        const late = actingBeforePlaceholder(
          fileSystem,
          (path) => fileSystem.makeDirectory(join(path, "user-data", "Default"), { recursive: true })
        )
        const swapping = watchingCalls({ creating: swappingAtMarker(target, refused, () => made) })
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, late),
          Effect.provideService(WindowsDirectoryCalls.Calls, swapping)
        )
        made = true
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(refused, [true], "the move refused while the directory is held")
        assert.include(yield* fileSystem.readDirectory(launchDirectory), launcherHold, "given its launcher's file")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "nothing written through a junction")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "holds a directory while it creates its launcher's file again beside a late entry, so that no junction can take its place",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // The real calls, but a folder appears in a directory moved aside once listed, so that it cannot go, and as
        // its launcher's file is created there again, another process tries to swap in a junction.
        const refused: Array<boolean> = []
        let made = false
        const late = watchingCalls({
          listed: (path) => {
            if (basename(path).startsWith("xrio-removed-")) mkdirSync(join(path, "late"))
          },
          creating: swappingAtMarker(target, refused, () => made)
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, late)
        )
        made = true
        yield* Scope.close(launch, Exit.void)

        const aside = (yield* fileSystem.readDirectory(directory)).find((name) => name.startsWith("xrio-removed-"))
        assert.isDefined(aside, "left, its late entry in it")
        assert.deepStrictEqual(refused, [true], "the move refused while the directory is held")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(join(directory, aside ?? ""))).toSorted(),
          [launcherHold, "late"].toSorted()
        )
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "nothing written through a junction")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "creates its launcher's file relative to the handle that holds a directory put back at its launch's path, so that a junction made of it in place gets none",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // The real file system, but once the close moves its directory aside, a writer puts an empty directory back
        // at its path; and once that directory is held, another process makes it, empty, a junction to the target in
        // place, without moving it.
        // Made a junction just before the launcher's file is made there, by whichever way the launch makes it.
        const converted: Array<boolean> = []
        let launchDirectory = ""
        const convert = (path: string) => {
          if (launchDirectory === "" || path !== join(launchDirectory, launcherHold) || converted.length > 0) return
          converted.push(junctionInPlace(launchDirectory, target))
        }
        const placing = actingBeforePlaceholder(fileSystem, (path) => fileSystem.makeDirectory(path))
        const late: FileSystem.FileSystem = {
          ...placing,
          writeFileString: (path, data, options) =>
            Effect.andThen(Effect.sync(() => convert(path)), placing.writeFileString(path, data, options))
        }
        const converting = watchingCalls({ creating: convert })
        const launch = yield* Scope.make()
        launchDirectory = (yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, late),
          Effect.provideService(WindowsDirectoryCalls.Calls, converting)
        )).launchDirectory
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "no file through the junction")
        assert.deepStrictEqual(converted, [true], "Windows made the held directory a junction in place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "creates its launcher's file again relative to the directory's handle, so that a junction made of it in place once emptied gets none",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // The real calls, but once the removal has emptied the directory its close moved aside, another process
        // makes it a junction to the target in place, and Windows refuses its removal.
        const converted: Array<boolean> = []
        const converting = watchingCalls({
          refusesRemoval: (path) => {
            if (!basename(path).startsWith("xrio-removed-")) return false
            if (converted.length === 0) converted.push(junctionInPlace(path, target))
            return true
          }
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, converting)
        )
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "no file through the junction")
        assert.deepStrictEqual(converted, [true], "Windows made the emptied directory a junction in place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes nothing in a directory that takes its launcher's file's place once its removal has listed it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // The real calls, but once the removal has listed a directory the sweep moved aside, another process puts a
        // directory of its own, with an entry in it, in the place of its launcher's file.
        let replaced = ""
        const replacing = watchingCalls({
          listed: (path) => {
            if (replaced !== "" || !basename(path).startsWith("xrio-removed-")) return
            replaced = path
            unlinkSync(join(path, launcherHold))
            mkdirSync(join(path, launcherHold))
            writeFileSync(join(path, launcherHold, "kept"), "another's")
          }
        })

        yield* sweep(directory).pipe(Effect.provideService(WindowsDirectoryCalls.Calls, replacing))
        assert.notStrictEqual(replaced, "", "replaced once listed")
        assert.strictEqual(readFileSync(join(replaced, launcherHold, "kept"), "utf8"), "another's", "left as it was")
        assert.isTrue(yield* fileSystem.exists(join(replaced, "user-data")), "and nothing beside it removed")
        assert.strictEqual(
          yield* fileSystem.readFileString(released),
          UserDataDir.placeholderText,
          "a placeholder at its launch's path"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory whose only file of its launcher's file's name is of another case, as no launch's",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const other = yield* launchDirectoryIn(directory, false)
        yield* fileSystem.writeFileString(join(other, launcherHold.toUpperCase()), "")

        yield* sweep(directory)
        assert.deepStrictEqual(
          yield* fileSystem.readDirectory(directory),
          [basename(other)],
          "neither moved nor replaced"
        )
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(other)).toSorted(),
          [launcherHold.toUpperCase(), "user-data"].toSorted(),
          "nothing in it touched"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves what its close moved aside where it was moved, with no placeholder at its path, when it cannot look at it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // As the case of a file put at the path before the close's move, but the look at what was moved is refused.
        let replaced = ""
        const replacing = watchingCalls({ closed: replacingAtClose(directory, (path) => (replaced = path)) })
        const refusing: FileSystem.FileSystem = {
          ...fileSystem,
          lstat: (path) =>
            basename(path).startsWith("xrio-removed-")
              ? Effect.fail(refusedOn("lstat", path))
              : fileSystem.lstat(path)
        }
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, refusing),
          Effect.provideService(WindowsDirectoryCalls.Calls, replacing)
        )
        yield* Scope.close(launch, Exit.void)

        assert.strictEqual(replaced, launchDirectory, "replaced as it closed")
        assert.isFalse(yield* fileSystem.exists(launchDirectory), "no placeholder at its path")
        assert.strictEqual(yield* fileSystem.readFileString(Launcher.removalOf(launchDirectory)), "another's")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "holds the directory it removes through its removal, so that no other directory takes its name before its launcher's file is created again",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but a folder appears in a directory moved aside once listed, so that it cannot go, and once
        // its launcher's file is removed, another process tries to move it on, to put a directory of its own at its
        // name.
        const refused: Array<boolean> = []
        let aside = ""
        const late = watchingCalls({
          listed: (path) => {
            if (basename(path).startsWith("xrio-removed-")) mkdirSync(join(path, "late"))
          },
          removed: (path) => {
            if (
              aside !== "" || basename(path) !== launcherHold || !basename(dirname(path)).startsWith("xrio-removed-")
            ) {
              return
            }
            aside = dirname(path)
            refused.push(renameRefused(aside, join(directory, "moved-on")))
          }
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, late)
        )
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(refused, [true], "the move refused while the directory is held")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(aside)).toSorted(),
          [launcherHold, "late"].toSorted(),
          "its launcher's file created again beside the late entry"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "neither removes nor gives its launcher's file to a directory put at the name its close moved to before its removal holds it, an empty one too",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but as the removal opens the directory its close moved aside, another process moves it on
        // first and puts an empty directory of its own at its name, which Windows would remove as readily.
        let replacement = ""
        const replacing = watchingCalls({
          opening: (path) => {
            if (replacement !== "" || !basename(path).startsWith("xrio-removed-")) return
            replacement = path
            renameSync(path, join(directory, "moved-on"))
            mkdirSync(path)
          }
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, replacing)
        )
        yield* Scope.close(launch, Exit.void)

        assert.notStrictEqual(replacement, "", "replaced before the removal's hold")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(replacement), [], "left as it was")
        yield* sweep(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(replacement), [], "left by a later sweep")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "holds the directory it removes through its listing, so that no junction can take its place",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.makeDirectory(join(target, "user-data"))
        yield* fileSystem.writeFileString(join(target, "user-data", "kept"), "another's")
        // The real calls, but once a directory moved aside is listed, another process tries to move it on and put a
        // junction to the target, which holds entries of the same names, at its path.
        const refused: Array<boolean> = []
        const swapping = watchingCalls({
          listed: (path) => {
            if (refused.length > 0 || !basename(path).startsWith("xrio-removed-")) return
            const wasRefused = renameRefused(path, join(directory, "moved-on"))
            if (!wasRefused) symlinkSync(target, path, "junction")
            refused.push(wasRefused)
          }
        })
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, swapping)
        )
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(refused, [true], "the move refused while the directory is held")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(join(target, "user-data")), ["kept"], "nothing removed")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "holds each directory it walks into through its removal, so that no junction can take its place, and removes nothing through one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.makeDirectory(join(target, "Default"))
        yield* fileSystem.writeFileString(join(target, "Default", "kept"), "another's")
        // The real calls, but once the removal has opened the profile's folder in a directory moved aside, another
        // process tries to move it on and put a junction to the target, which holds entries of the same names, at
        // its path, through which the profile's own entries would be opened.
        const refused: Array<boolean> = []
        const swapping = watchingCalls({
          opened: (path) => {
            if (
              refused.length > 0 || basename(path) !== "user-data" ||
              !basename(dirname(path)).startsWith("xrio-removed-")
            ) {
              return
            }
            const wasRefused = renameRefused(path, join(directory, "moved-on"))
            if (!wasRefused) symlinkSync(target, path, "junction")
            refused.push(wasRefused)
          }
        })
        const launch = yield* Scope.make()
        const { launchDirectory, userDataDir } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, swapping)
        )
        yield* fileSystem.makeDirectory(join(userDataDir, "Default"))
        yield* fileSystem.writeFileString(join(userDataDir, "Default", "kept"), "the profile's")
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(yield* fileSystem.readDirectory(join(target, "Default")), ["kept"], "nothing removed")
        assert.deepStrictEqual(refused, [true], "the move refused while the folder is held")
        assert.strictEqual(
          yield* fileSystem.readFileString(launchDirectory),
          UserDataDir.placeholderText,
          "its directory is gone, a placeholder in its place"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "opens each entry relative to its folder's handle, so that a folder made a junction in place as it walks removes nothing through it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "a"), "another's")
        yield* fileSystem.writeFileString(join(target, "b"), "another's")
        // The real calls, but once the removal has listed the profile's folder in a directory moved aside, another
        // process removes the entries the walk has yet to open, and makes the folder, empty, a junction to the
        // target, which holds entries of the same names, in place, without moving it.
        const converted: Array<boolean> = []
        const converting = watchingCalls({
          listed: (path) => {
            if (
              converted.length > 0 || basename(path) !== "user-data" ||
              !basename(dirname(path)).startsWith("xrio-removed-")
            ) {
              return
            }
            unlinkSync(join(path, "a"))
            unlinkSync(join(path, "b"))
            converted.push(junctionInPlace(path, target))
          }
        })
        const launch = yield* Scope.make()
        const { userDataDir } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, converting)
        )
        yield* fileSystem.writeFileString(join(userDataDir, "a"), "the profile's")
        yield* fileSystem.writeFileString(join(userDataDir, "b"), "the profile's")
        yield* Scope.close(launch, Exit.void)

        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(target)).toSorted(),
          ["a", "b"],
          "nothing removed through the junction"
        )
        assert.deepStrictEqual(converted, [true], "Windows made the held folder a junction in place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes, as a link, a junction at the name its close moved to, and leaves a file another process puts there once it looked",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // The real file system, but the directory moved aside is moved on at once, a junction to the target in its
        // place; and once the removal has looked at the junction, by whichever look it takes, another process tries
        // to move it on and put a file of its own at its name.
        const refused: Array<boolean> = []
        let junction = ""
        const swap = (path: string) => {
          if (path !== junction || refused.length > 0) return
          const wasRefused = renameRefused(path, join(directory, "junction-moved"))
          if (!wasRefused) writeFileSync(path, "a third's")
          refused.push(wasRefused)
        }
        const placing = actingBeforePlaceholder(fileSystem, (path) =>
          fileSystem.rename(Launcher.removalOf(path), join(directory, "replaced")).pipe(
            Effect.andThen(Effect.sync(() => {
              junction = Launcher.removalOf(path)
              symlinkSync(target, junction, "junction")
            }))
          ))
        const looking: FileSystem.FileSystem = {
          ...placing,
          lstat: (path) =>
            Effect.tap(fileSystem.lstat(path), () =>
              Effect.sync(() => swap(path)))
        }
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, looking),
          Effect.provideService(WindowsDirectoryCalls.Calls, watchingCalls({ opened: swap }))
        )
        yield* Scope.close(launch, Exit.void)

        assert.notStrictEqual(junction, "", "a junction at the name")
        if (refused[0] === false) assert.strictEqual(readFileSync(junction, "utf8"), "a third's", "the file is left")
        assert.deepStrictEqual(refused, [true], "the move refused while the junction is held")
        assert.isFalse(yield* fileSystem.exists(junction), "the junction is gone")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "and nothing it points to")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes its own launch's directory as it closes, with a folder whose name holds an unpaired surrogate and what is in it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        // Beside the profile, in the launch's directory itself, which the removal lists by name.
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        const folder = join(launchDirectory, "folder")
        yield* fileSystem.makeDirectory(folder)
        yield* fileSystem.writeFileString(join(folder, "file"), "the launch's")
        yield* toUnpairedName(folder, launchDirectory)

        yield* Scope.close(launch, Exit.void)
        assert.isTrue(yield* onlyPlaceholders(directory), "its directory is gone, a placeholder in its place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes its own launch's directory as it closes, with a read-only file and a read-only folder in it",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { userDataDir } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        const folder = join(userDataDir, "folder")
        mkdirSync(folder)
        writeFileSync(join(folder, "file"), "the profile's")
        // Node sets Windows' read-only attribute where no one may write.
        chmodSync(join(folder, "file"), 0o444)
        chmodSync(folder, 0o555)

        yield* Scope.close(launch, Exit.void)
        assert.isTrue(yield* onlyPlaceholders(directory), "its directory is gone, a placeholder in its place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes its own launch's directory as it closes, with a read-only file and a read-only folder in it, where Windows offers no removal of a read-only entry in one call",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real calls, but Windows refuses `FileDispositionInfoEx`, as one before Windows 10's 1809 release does.
        const older = watchingCalls({ refusesRemovalOfReadOnly: true })
        const launch = yield* Scope.make()
        const { userDataDir } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, older)
        )
        const folder = join(userDataDir, "folder")
        mkdirSync(folder)
        writeFileSync(join(folder, "file"), "the profile's")
        // Node sets Windows' read-only attribute where no one may write.
        chmodSync(join(folder, "file"), 0o444)
        chmodSync(folder, 0o555)

        yield* Scope.close(launch, Exit.void)
        assert.isTrue(yield* onlyPlaceholders(directory), "its directory is gone, a placeholder in its place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves, read-only, a file whose other name outlives the profile, and the profile, warning, where Windows offers no removal of a read-only entry in one call",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // Where Windows would set the attribute again, and where it would refuse to.
        for (const refusesReadOnlyAttribute of [false, true]) {
          const { directory } = yield* Launcher.temporaryDirectory()
          const outside = join(yield* fileSystem.makeTempDirectoryScoped(), "outside")
          writeFileSync(outside, "another's")
          // The real calls, but Windows refuses `FileDispositionInfoEx`, as one before Windows 10's 1809 release does.
          const older = watchingCalls({ refusesRemovalOfReadOnly: true, refusesReadOnlyAttribute })
          const launch = yield* Scope.make()
          const { userDataDir } = yield* UserDataDir.make(directory).pipe(
            Scope.provide(launch),
            Effect.provideService(WindowsDirectoryCalls.Calls, older)
          )
          // A second name of a file of another's, in the profile; Node sets Windows' read-only attribute, which is the
          // file's, on both names, where no one may write.
          linkSync(outside, join(userDataDir, "linked"))
          chmodSync(outside, 0o444)
          const warned: Array<string> = []
          const logger = Logger.make((entry) => {
            const named = entry.fiber.getRef(References.CurrentLogAnnotations)["directory"]
            if (entry.logLevel === "Warn") warned.push(`${String(entry.message)} ${String(named)}`)
          })

          yield* Scope.close(launch, Exit.void).pipe(
            Effect.provide(Logger.layer([logger])),
            Effect.provideService(References.MinimumLogLevel, "All")
          )
          assert.strictEqual(readFileSync(outside, "utf8"), "another's", "the other name is left")
          assert.strictEqual(statSync(outside).mode & 0o222, 0, "and still read-only")
          assert.isFalse(yield* onlyPlaceholders(directory), "the profile is left")
          assert.isTrue(
            warned.some((line) => line.startsWith(`Could not remove the launch's directory ${directory}`)),
            `a warning names the directory left: ${warned.join("; ")}`
          )
          chmodSync(outside, 0o644)
        }
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes a file whose access list allows its removal and denies writing its attributes or reading its data, by a close and by a sweep",
    () =>
      Effect.gen(function*() {
        const user = `${process.env["USERDOMAIN"] ?? ""}\\${process.env["USERNAME"] ?? ""}`
        for (const denied of ["WA", "RD"]) {
          const { directory } = yield* Launcher.temporaryDirectory()
          const denying = (file: string) => {
            writeFileSync(file, "the profile's")
            execFileSync(icacls, [file, "/deny", `${user}:(${denied})`])
          }
          const launch = yield* Scope.make()
          const { userDataDir } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
          denying(join(userDataDir, "file"))
          const released = yield* launchDirectoryIn(directory, true)
          denying(join(released, "user-data", "file"))

          yield* Scope.close(launch, Exit.void)
          yield* sweep(directory)
          assert.isTrue(
            yield* onlyPlaceholders(directory),
            `both gone, a placeholder in the place of each, ${denied} denied`
          )
        }
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes a large launch's directory as it closes",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { userDataDir } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        // As a profile of some size: 5,000 files in 300 folders.
        for (let index = 0; index < 5000; index++) {
          const folder = join(userDataDir, `folder${index % 300}`)
          if (index < 300) mkdirSync(folder)
          writeFileSync(join(folder, `file${index}`), "x".repeat(1024))
        }

        yield* Scope.close(launch, Exit.void)
        assert.isTrue(yield* onlyPlaceholders(directory), "its directory is gone, a placeholder in its place")
      }),
    { timeout: 120_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "keeps the event loop running while a call about its launch's directory is held on the driver's worker",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        // A worker that holds each removal until the case lets it go, as a call a real-time scanner holds would.
        const held = yield* heldRemovals()
        const launch = yield* Scope.make()
        yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, held.calls)
        )
        const closing = yield* Effect.forkChild(Scope.close(launch, Exit.void))
        const release = yield* held.entered

        // While the worker holds the removal, a timer of this thread fires, and the close waits.
        let fired = false
        yield* Effect.callback<void>((resume) => {
          setTimeout(() => {
            fired = true
            resume(Effect.void)
          }, 1)
        })
        assert.isTrue(fired, "a timer fired while the worker held the removal")
        assert.isUndefined(closing.pollUnsafe(), "the close waits for the held removal")
        release()
        yield* Fiber.join(closing)
        assert.isTrue(yield* onlyPlaceholders(directory), "its directory is gone, a placeholder in its place")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "finishes a removal a sweep was interrupted in once it was asked of the driver's worker, and closes every handle it holds",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        yield* fileSystem.makeDirectory(join(released, "user-data", "Default"))
        yield* fileSystem.writeFileString(join(released, "user-data", "Default", "file"), "the profile's")
        const held = yield* heldRemovals()
        const sweeping = yield* Effect.forkChild(
          sweep(directory).pipe(Effect.provideService(WindowsDirectoryCalls.Calls, held.calls))
        )
        const release = yield* held.entered
        // Interrupted while the worker holds the removal: at once, so that the interruption is in before the worker
        // goes on.
        sweeping.interruptUnsafe()
        release()
        yield* Fiber.await(sweeping)

        // Its removal went on to its end; and Windows refuses to move a directory while a handle in it, or on it,
        // shares no removal, so whatever is left is held by nothing.
        const left = (yield* fileSystem.readDirectory(directory)).filter((name) => name.startsWith("xrio-removed-"))
        for (const name of left) {
          const path = join(directory, name)
          assert.isFalse(renameRefused(path, `${path}-moved`), "no handle holds it or anything in it")
          renameSync(`${path}-moved`, path)
        }
        yield* sweep(directory)
        assert.isTrue(yield* onlyPlaceholders(directory), "gone, by the interrupted sweep or the next")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes, in one sweep, an abandoned directory with a read-only file in it",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const file = join(released, "user-data", "file")
        writeFileSync(file, "the profile's")
        chmodSync(file, 0o444)

        yield* sweep(directory)
        assert.isTrue(yield* onlyPlaceholders(directory), "removed, a placeholder at its path")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes, in one sweep, an abandoned directory with a file whose name holds an unpaired surrogate",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // Beside the profile, in the launch's directory itself, which the removal lists by name.
        const file = join(released, "file")
        writeFileSync(file, "the launch's")
        yield* toUnpairedName(file, released)

        yield* sweep(directory)
        assert.isTrue(yield* onlyPlaceholders(directory), "removed, a placeholder at its path")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "never writes its launcher's file through a junction already at a launch's path, where it cannot move it on",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // Every further name to move aside to is held, so that the sweep cannot move on what comes to the path.
        const taken = [1, 2, 3, 4, 5, 6, 7, 8].map((index) => `${Launcher.removalOf(released)}-${index}`)
        for (const path of taken) yield* fileSystem.writeFileString(path, basename(path))
        // The real file system, but once the directory is first moved aside, a junction to the target takes its path,
        // before the launcher's file is written there.
        const replacing = actingOnFirstMove(fileSystem, () =>
          Effect.sync(() => symlinkSync(target, released, "junction")))

        yield* sweep(directory).pipe(Effect.provideService(FileSystem.FileSystem, replacing))
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "nothing written through it")
        for (const path of taken) {
          assert.strictEqual(yield* fileSystem.readFileString(path), basename(path))
        }
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "never writes its launcher's file through a junction swapped in at a launch's path as it writes, where it cannot move it on",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, "kept"), "another's")
        // Every further name to move aside to is held, so that the sweep cannot move on what comes to the path.
        const taken = [1, 2, 3, 4, 5, 6, 7, 8].map((index) => `${Launcher.removalOf(released)}-${index}`)
        for (const path of taken) yield* fileSystem.writeFileString(path, basename(path))
        // The real file system, but once the directory is first moved aside, a writer puts a folder back at its path;
        // and the real calls, but as the launcher's file is created there, another process tries to swap in a
        // junction to the target.
        const refused: Array<boolean> = []
        const replacing = actingOnFirstMove(fileSystem, () => fileSystem.makeDirectory(released))
        const swapping = watchingCalls({ creating: swappingAtMarker(target, refused) })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, replacing),
          Effect.provideService(WindowsDirectoryCalls.Calls, swapping)
        )
        assert.deepStrictEqual(refused, [true], "the move refused while the directory is held")
        assert.include(yield* fileSystem.readDirectory(released), launcherHold, "given its launcher's file")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), ["kept"], "nothing written through it")
        for (const path of taken) {
          assert.strictEqual(yield* fileSystem.readFileString(path), basename(path))
        }
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a file another process puts where its launch's directory was moved aside, and removes no other",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        // The real file system, but the directory moved aside is moved on at once, a file of another's in its place.
        const replacing = actingBeforePlaceholder(fileSystem, (path) =>
          fileSystem.rename(Launcher.removalOf(path), join(directory, "replaced")).pipe(
            Effect.andThen(fileSystem.writeFileString(Launcher.removalOf(path), "another's"))
          ))
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(FileSystem.FileSystem, replacing)
        )
        yield* Scope.close(launch, Exit.void)

        const aside = join(directory, basename(launchDirectory).replace("xrio-browser-", "xrio-removed-"))
        assert.strictEqual(yield* fileSystem.readFileString(aside), "another's", "the file is left as it was")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "puts back a file another process puts at a launch's path after its directory is moved aside, and removes it nowhere",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // The real file system, but once the directory is first moved aside, a file of another's comes to its path.
        let replaced = false
        const replacing = actingOnFirstMove(fileSystem, () =>
          Effect.suspend(() => {
            replaced = true
            return fileSystem.writeFileString(released, "another's")
          }))

        yield* sweep(directory).pipe(Effect.provideService(FileSystem.FileSystem, replacing))
        assert.isTrue(replaced, "moved aside once")
        assert.strictEqual(yield* fileSystem.readFileString(released), "another's", "put back as it was")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(released)], "nothing else left")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "never replaces a file at the name a launch's directory is moved aside to, should a file take the directory's place",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const aside = Launcher.removalOf(released)
        yield* fileSystem.writeFileString(aside, "a user's own")
        // The real calls, but once the sweep has found the launcher's file and let go of the directory, a file of
        // another's takes the directory's place.
        let replaced = false
        const replacing = watchingCalls({
          closed: (path) => {
            if (replaced || path !== released) return
            replaced = true
            renameSync(released, join(directory, "replaced"))
            writeFileSync(released, "another's")
          }
        })

        yield* sweep(directory).pipe(Effect.provideService(WindowsDirectoryCalls.Calls, replacing))
        assert.isTrue(replaced, "replaced once")
        assert.strictEqual(yield* fileSystem.readFileString(released), "another's", "left as it was")
        assert.strictEqual(yield* fileSystem.readFileString(aside), "a user's own", "never replaced")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "puts back a file at a launch's path in one move, never removing an entry that takes the name it was moved to",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const moved = `${Launcher.removalOf(released)}-1`
        // The real file system, but once the directory is first moved aside, a file of another's comes to its path,
        // and should that file be put back by a link, a second's takes the name it was moved to right after.
        const put = new Map<string, string>()
        const replacing: FileSystem.FileSystem = {
          ...actingOnFirstMove(fileSystem, () =>
            Effect.andThen(
              fileSystem.writeFileString(released, "another's"),
              Effect.sync(() => void put.set(released, "another's"))
            )),
          link: (from, to) =>
            Effect.andThen(
              fileSystem.link(from, to),
              from === moved
                ? fileSystem.remove(moved).pipe(
                  Effect.andThen(fileSystem.writeFileString(moved, "a second's")),
                  Effect.andThen(Effect.sync(() => void put.set(moved, "a second's")))
                )
                : Effect.void
            )
        }

        yield* sweep(directory).pipe(Effect.provideService(FileSystem.FileSystem, replacing))
        assert.strictEqual(put.get(released), "another's", "a file came to its path")
        for (const [path, text] of put) assert.strictEqual(yield* fileSystem.readFileString(path), text, path)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [...put.keys()].map((path) => basename(path)).toSorted(),
          "nothing else left"
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "moves a released directory aside to the next name where an entry holds its first, which it leaves",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const taken = Launcher.removalOf(released)
        yield* fileSystem.writeFileString(taken, "a user's own")

        yield* sweep(directory)
        assert.strictEqual(yield* fileSystem.readFileString(released), UserDataDir.placeholderText, "removed")
        assert.strictEqual(yield* fileSystem.readFileString(taken), "a user's own", "left as it was")
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(directory)).toSorted(),
          [basename(released), basename(taken)].toSorted()
        )
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a released directory whose first eight names to move aside to are all held, and each entry that holds one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        const taken = [0, 1, 2, 3, 4, 5, 6, 7].map((index) =>
          index === 0 ? Launcher.removalOf(released) : `${Launcher.removalOf(released)}-${index}`
        )
        for (const path of taken) yield* fileSystem.writeFileString(path, basename(path))

        yield* sweep(directory)
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(released)).toSorted(),
          [launcherHold, "user-data"].toSorted(),
          "left"
        )
        for (const path of taken) assert.strictEqual(yield* fileSystem.readFileString(path), basename(path))
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a folder another process puts in a day-old placeholder's place as the sweep judges its age, where it is",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        yield* Scope.close(launch, Exit.void)
        // As the sweep reads the time to judge the placeholder's age, a folder of another's takes its place.
        let replaced = false
        const replace = Effect.sync(() => {
          rmSync(launchDirectory)
          mkdirSync(launchDirectory)
          writeFileSync(join(launchDirectory, "kept"), "another's")
          replaced = true
        })

        yield* Clock.clockWith((clock) =>
          UserDataDir.removeAbandoned(directory).pipe(
            Effect.provideService(Clock.Clock, readingFirst(later(clock, Duration.hours(25)), replace))
          )
        )
        assert.isTrue(replaced, "replaced once")
        assert.deepStrictEqual(
          yield* fileSystem.readDirectory(directory),
          [basename(launchDirectory)],
          "left where it is, nothing moved"
        )
        assert.deepStrictEqual(yield* fileSystem.readDirectory(launchDirectory), ["kept"])
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a day-old placeholder another handle holds open, and a later sweep removes it once let go",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const launch = yield* Scope.make()
        const { launchDirectory } = yield* UserDataDir.make(directory).pipe(Scope.provide(launch))
        yield* Scope.close(launch, Exit.void)

        // Opened as Node opens a file, letting others read, write and remove it.
        const descriptor = openSync(launchDirectory, "r")
        yield* dayLater(UserDataDir.removeAbandoned(directory)).pipe(
          Effect.ensuring(Effect.sync(() => closeSync(descriptor)))
        )
        assert.strictEqual(
          yield* fileSystem.readFileString(launchDirectory),
          UserDataDir.placeholderText,
          "left while held"
        )
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [basename(launchDirectory)], "nothing moved")
        yield* dayLater(UserDataDir.removeAbandoned(directory))
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [], "removed once let go")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "warns, naming both paths, when an entry comes to a launch's path before it can put back a file another process put there, and leaves both",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // As the case above it, but once that file is moved aside in turn, a third's comes to the path before the
        // file can be put back.
        let looks = 0
        const replacing: FileSystem.FileSystem = {
          ...fileSystem,
          lstat: (path) =>
            Effect.suspend(() => {
              if (!basename(path).startsWith("xrio-removed-")) return fileSystem.lstat(path)
              looks += 1
              const first = looks === 1 ? fileSystem.writeFileString(released, "another's") : Effect.void
              const second = looks === 2 ? fileSystem.writeFileString(released, "a third's") : Effect.void
              return Effect.andThen(Effect.andThen(first, second), fileSystem.lstat(path))
            })
        }
        const warned: Array<{ readonly path: unknown; readonly moved: unknown }> = []
        const logger = Logger.make((entry) => {
          const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
          if (entry.logLevel === "Warn") warned.push({ path: annotations["path"], moved: annotations["moved"] })
        })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, replacing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        const moved = `${Launcher.removalOf(released)}-1`
        assert.isAtLeast(looks, 2, "moved aside twice")
        assert.strictEqual(yield* fileSystem.readFileString(moved), "another's", "left where it was moved")
        assert.strictEqual(yield* fileSystem.readFileString(released), "a third's", "left as it was")
        assert.deepStrictEqual(warned, [{ path: released, moved }])
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "logs no removal of a directory it moved aside when it leaves a file another process put in its place",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // The real file system, but once the directory moved aside is found a directory, a file of another's takes its place.
        let replaced = false
        const replacing: FileSystem.FileSystem = {
          ...fileSystem,
          lstat: (path) =>
            Effect.tap(fileSystem.lstat(path), () =>
              Effect.suspend(() => {
                if (replaced || !basename(path).startsWith("xrio-removed-")) return Effect.void
                replaced = true
                return fileSystem.rename(path, join(directory, "replaced")).pipe(
                  Effect.andThen(fileSystem.writeFileString(path, "another's"))
                )
              }))
        }
        const logged: Array<string> = []
        const logger = Logger.make((entry) => void logged.push(String(entry.message)))

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, replacing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        assert.isTrue(replaced, "replaced once")
        assert.include(logged, "Left a file at the path of a launch's directory being removed, which is no launch's")
        assert.notInclude(logged, "Removed a launch's directory that its launcher no longer holds")
        assert.strictEqual(yield* fileSystem.readFileString(Launcher.removalOf(released)), "another's")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "removes an abandoned directory in a temporary folder given in Windows' extended form",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const abandoned = yield* launchDirectoryIn(directory, true)

        yield* UserDataDir.removeAbandoned(`\\\\?\\${directory}`)
        assert.strictEqual((yield* fileSystem.stat(abandoned)).type, "File", "a placeholder in its place")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a placeholder where it removed a directory, so that a writer that finishes late creates nothing there",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)

        yield* sweep(directory)
        // As a writer of the browser's that finishes late makes the directories of its file.
        const late = yield* fileSystem.makeDirectory(join(released, "user-data", "Default"), { recursive: true }).pipe(
          Effect.exit
        )
        assert.isTrue(Exit.isFailure(late), "nothing can be made at the old path")
        assert.deepStrictEqual(yield* fileSystem.readFileString(released), UserDataDir.placeholderText)
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a directory it moved aside where it was moved, with no placeholder at its path, when its look at it is refused, and a later sweep removes it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // The real file system, but a look at a directory moved aside to be removed is refused.
        const refusing: FileSystem.FileSystem = {
          ...fileSystem,
          lstat: (path) =>
            basename(path).startsWith("xrio-removed-") ? Effect.fail(refusedOn("lstat", path)) : fileSystem.lstat(path)
        }
        const warned: Array<{ readonly path: unknown; readonly moved: unknown }> = []
        const logger = Logger.make((entry) => {
          const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
          if (entry.logLevel === "Warn") warned.push({ path: annotations["path"], moved: annotations["moved"] })
        })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, refusing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        const aside = Launcher.removalOf(released)
        assert.deepStrictEqual(warned, [{ path: released, moved: aside }])
        assert.isFalse(yield* fileSystem.exists(released), "no placeholder at its path")
        assert.include(yield* fileSystem.readDirectory(aside), launcherHold, "left where it was moved")

        yield* sweep(directory)
        assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [], "removed by a later sweep")
      })
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a file another process puts at a launch's path where the sweep moved it, with no placeholder at its path, when its first look at it fails",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const released = yield* launchDirectoryIn(directory, true)
        // The real file system, but as the sweep first tries its placeholder, another process moves the directory on
        // and puts a file of its own at its path, which the sweep then moves aside; and its first look at what it
        // moved fails.
        let looks = 0
        const replacing: FileSystem.FileSystem = {
          ...actingBeforePlaceholder(fileSystem, (path) =>
            fileSystem.rename(path, join(directory, "replaced")).pipe(
              Effect.andThen(fileSystem.writeFileString(path, "another's"))
            )),
          lstat: (path) =>
            Effect.suspend(() => {
              if (!basename(path).startsWith("xrio-removed-")) return fileSystem.lstat(path)
              looks += 1
              return looks === 1 ? Effect.fail(refusedOn("lstat", path)) : fileSystem.lstat(path)
            })
        }
        const warned: Array<{ readonly path: unknown; readonly moved: unknown }> = []
        const logger = Logger.make((entry) => {
          const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
          if (entry.logLevel === "Warn") warned.push({ path: annotations["path"], moved: annotations["moved"] })
        })

        yield* sweep(directory).pipe(
          Effect.provideService(FileSystem.FileSystem, replacing),
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "All")
        )
        const aside = Launcher.removalOf(released)
        assert.strictEqual(looks, 1, "looked at once")
        assert.deepStrictEqual(warned, [{ path: released, moved: aside }])
        assert.strictEqual(yield* fileSystem.readFileString(aside), "another's", "left where it was moved")
        assert.isFalse(yield* fileSystem.exists(released), "no placeholder at its path")
      })
  )

  it.effect("waits for a released directory through a refusal of the move back, and puts it back where it was", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped()
      const released = join(directory, "released")
      yield* fileSystem.makeDirectory(released)
      // The real file system, but the move back is refused once, as Windows refuses one while a file is still held.
      let refused = false
      const refusingOnce: FileSystem.FileSystem = {
        ...fileSystem,
        rename: (from, to) =>
          Effect.suspend(() => {
            if (to !== released || refused) return fileSystem.rename(from, to)
            refused = true
            return Effect.fail(refusedOn("rename", from))
          })
      }

      yield* untilReleased(released).pipe(Effect.provideService(FileSystem.FileSystem, refusingOnce))
      assert.isTrue(refused, "refused once")
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), ["released"])
    }))

  it.effect.skipIf(process.platform !== "win32")(
    "fails the case at once when its holder cannot start, saying so",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const held = yield* holderIn(join(directory, "missing")).pipe(Effect.scoped, Effect.exit)
        assert.include(Exit.isFailure(held) ? Cause.pretty(held.cause) : "", "the holder did not start")
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails the case at once when its holder ends before it runs, saying so",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const held = yield* holderIn(directory, "process.exit(3)").pipe(Effect.scoped, Effect.exit)
        assert.include(Exit.isFailure(held) ? Cause.pretty(held.cause) : "", "the holder exited with 3")
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "ends by force a holder that runs on once its input closes, and waits for its exit",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        const holder = yield* holderIn(
          directory,
          "console.log('running'); process.stdin.resume(); setInterval(() => {}, 60000)"
        ).pipe(Effect.scoped)
        assert.strictEqual(holder.signalCode, "SIGTERM", "ended by force, and waited for")
      }),
    { timeout: 30_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "ends a browser it started that never gets ready and ignores its stop, when the case is interrupted, and waits for its exit",
    () =>
      Effect.gen(function*() {
        const { directory } = yield* Launcher.temporaryDirectory()
        // Says nothing, so is never ready, and runs until it is ended by force.
        const program = yield* nodeProgram("setInterval(() => {}, 60000)")
        let browser: ReturnType<typeof spawn> | undefined
        yield* Effect.scoped(Effect.gen(function*() {
          const starting = yield* Effect.forkScoped(
            runningBrowser(directory, (process) => (browser = process), program)
          )
          yield* Effect.sync(() => browser).pipe(
            Effect.repeat({ schedule: Schedule.spaced("1 millis"), until: (found) => found !== undefined }),
            Effect.timeout("30 seconds")
          )
          yield* Fiber.interrupt(starting)
        }))
        assert.strictEqual(browser?.signalCode, "SIGTERM", "ended by force, and waited for")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "leaves a link named as a launch's directory, and what it points to",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const target = yield* fileSystem.makeTempDirectory({ directory, prefix: "target-" })
        yield* fileSystem.writeFileString(join(target, launcherHold), "")
        // A junction, which a user may make without the right to make symbolic links.
        symlinkSync(target, join(directory, "xrio-browser-link"), "junction")

        yield* sweep(directory)
        assert.isTrue(yield* fileSystem.exists(join(directory, "xrio-browser-link")))
        assert.isTrue(yield* fileSystem.exists(target))
      })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("a launch's folder on Windows", (it) => {
  it.effect.skipIf(process.platform !== "win32")(
    "makes its directory in this user's own temporary folder, with TEMP at a folder every account may change, and lets no other account in",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const made = yield* fileSystem.makeTempDirectoryScoped()
        // As a folder made at a drive's root passes on to what is made in it.
        const shared = join(made, "shared")
        yield* fileSystem.makeDirectory(shared)
        execFileSync(icacls, [shared, "/grant", "*S-1-5-11:(OI)(CI)M"])
        assert.isTrue(letsAuthenticatedUsers(yield* accessListOf(shared)), "every signed-in account may change it")
        const local = join(made, "local")
        yield* fileSystem.makeDirectory(join(local, "Temp"), { recursive: true })
        // A directory an earlier launch left in each, which a sweep there would take.
        const ownLeft = yield* launchDirectoryIn(join(local, "Temp"), true)
        const sharedLeft = yield* launchDirectoryIn(shared, true)
        for (const [name, value] of [["LOCALAPPDATA", local], ["TEMP", shared], ["TMP", shared]] as const) {
          yield* Launcher.withVariable(name, value)
        }

        const where = yield* Effect.scoped(Effect.gen(function*() {
          const { userDataDir } = yield* Browser.launch(launchOptions(yield* standInBrowser()))
          const launchDirectory = dirname(userDataDir)
          return {
            folder: yield* fileSystem.realPath(dirname(launchDirectory)),
            list: yield* accessListOf(launchDirectory)
          }
        }))
        assert.strictEqual(where.folder, yield* fileSystem.realPath(join(local, "Temp")))
        assert.isFalse(letsAuthenticatedUsers(where.list), "no other account may change it")
        assert.strictEqual((yield* fileSystem.stat(ownLeft)).type, "File", "the own folder is swept")
        assert.strictEqual((yield* fileSystem.stat(sharedLeft)).type, "Directory", "the shared folder is left")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA is relative, and leaves the Temp folder it would name in the working folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder of the case's own in the working folder, named by a relative LOCALAPPDATA.
        const relative = basename(
          yield* fileSystem.makeTempDirectoryScoped({ directory: process.cwd(), prefix: "xrio-local-" })
        )
        const temporary = join(process.cwd(), relative, "Temp")
        yield* fileSystem.makeDirectory(temporary)
        const left = yield* launchDirectoryIn(temporary, true)
        yield* Launcher.withVariable("LOCALAPPDATA", relative)

        const launched = yield* Effect.scoped(Browser.launch(launchOptions(yield* standInBrowser()))).pipe(Effect.exit)
        assert.include(Exit.isFailure(launched) ? Cause.pretty(launched.cause) : "", "LOCALAPPDATA")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(temporary), [basename(left)], "left as it was")
        assert.strictEqual((yield* fileSystem.stat(left)).type, "Directory")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA names a server alone, a device or a share of pipes, looking nothing up",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // The real file system, but every look at a path is recorded.
        const looked: Array<string> = []
        const recording: FileSystem.FileSystem = {
          ...fileSystem,
          realPath: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.realPath(path)),
          stat: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.stat(path))
        }
        const program = yield* standInBrowser()
        for (
          const named of [
            "\\\\server",
            "\\\\.\\pipe",
            "\\\\localhost\\pipe",
            "\\\\localhost\\IPC$",
            "\\\\.\\GLOBALROOT"
          ]
        ) {
          const launched = yield* Effect.scoped(Effect.gen(function*() {
            yield* Launcher.withVariable("LOCALAPPDATA", named)
            return yield* Effect.scoped(Browser.launch(launchOptions(program))).pipe(
              Effect.provideService(FileSystem.FileSystem, recording),
              Effect.exit
            )
          }))
          const failure = Exit.isFailure(launched) ? Cause.pretty(launched.cause) : ""
          assert.include(failure, "LOCALAPPDATA", named)
          if (named.endsWith("IPC$")) assert.include(failure, "through which a server gives its pipes and mailslots")
          assert.deepStrictEqual(looked, [], `nothing looked up: ${named}`)
        }
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA is in the extended form with a .. part, looking up neither the folder it names nor the one above",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A Temp folder above a folder of the case's own, which a reading that drops the .. part would take.
        const made = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.makeDirectory(join(made, "inner"))
        yield* fileSystem.makeDirectory(join(made, "Temp"))
        const named = `\\\\?\\${made}\\inner\\..`
        yield* Launcher.withVariable("LOCALAPPDATA", named)
        // The real file system, but every look at a path is recorded.
        const looked: Array<string> = []
        const recording: FileSystem.FileSystem = {
          ...fileSystem,
          realPath: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.realPath(path)),
          stat: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.stat(path))
        }

        const launched = yield* Effect.scoped(Browser.launch(launchOptions(yield* standInBrowser()))).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
          Effect.exit
        )
        assert.include(Exit.isFailure(launched) ? Cause.pretty(launched.cause) : "", "LOCALAPPDATA")
        assert.deepStrictEqual(looked.filter((path) => path.includes(basename(made))), [], "nothing looked up")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(join(made, "Temp")), [], "nothing made above it")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA is on a share, looking nothing up",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder of the case's own with a Temp folder in it, named through the administrative share of its drive.
        const made = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.makeDirectory(join(made, "Temp"))
        yield* Launcher.withVariable("LOCALAPPDATA", `\\\\localhost\\${made.slice(0, 1)}$${made.slice(2)}`)
        // The real file system, but every look at a path is recorded.
        const looked: Array<string> = []
        const recording: FileSystem.FileSystem = {
          ...fileSystem,
          realPath: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.realPath(path)),
          stat: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.stat(path))
        }

        const launched = yield* Effect.scoped(Browser.launch(launchOptions(yield* standInBrowser()))).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
          Effect.exit
        )
        const failure = Exit.isFailure(launched) ? Cause.pretty(launched.cause) : ""
        assert.include(failure, "LOCALAPPDATA")
        assert.include(failure, "is on a share")
        assert.deepStrictEqual(looked, [], "nothing looked up")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(join(made, "Temp")), [], "nothing made there")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA's Temp folder is a link to a share, looking nothing up there and making nothing there",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A local LOCALAPPDATA whose Temp is a symbolic link to a folder named through its drive's administrative share.
        const made = yield* fileSystem.makeTempDirectoryScoped()
        const target = join(made, "target")
        yield* fileSystem.makeDirectory(target)
        const local = join(made, "local")
        yield* fileSystem.makeDirectory(local)
        symlinkSync(`\\\\localhost\\${target.slice(0, 1)}$${target.slice(2)}`, join(local, "Temp"), "dir")
        yield* Launcher.withVariable("LOCALAPPDATA", local)
        // The real file system, but every stat is recorded: the link's resolution is the one look there.
        const looked: Array<string> = []
        const recording: FileSystem.FileSystem = {
          ...fileSystem,
          stat: (path) => Effect.andThen(Effect.sync(() => void looked.push(path)), fileSystem.stat(path))
        }

        const launched = yield* Effect.scoped(Browser.launch(launchOptions(yield* standInBrowser()))).pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
          Effect.exit
        )
        const failure = Exit.isFailure(launched) ? Cause.pretty(launched.cause) : ""
        assert.include(failure, "LOCALAPPDATA")
        assert.include(failure, "is on a share")
        assert.deepStrictEqual(looked, [], "nothing looked up there")
        assert.deepStrictEqual(yield* fileSystem.readDirectory(target), [], "nothing made there")
      }),
    { timeout: 60_000 }
  )

  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch where LOCALAPPDATA is not set, with an error that names it",
    () =>
      Effect.gen(function*() {
        yield* Launcher.withVariable("LOCALAPPDATA", undefined)
        const launched = yield* Effect.scoped(Browser.launch(launchOptions(yield* standInBrowser()))).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(launched), "the launch fails")
        assert.include(Exit.isFailure(launched) ? Cause.pretty(launched.cause) : "", "LOCALAPPDATA")
      }),
    { timeout: 60_000 }
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("make on Windows", (it) => {
  // A hard link, which any user may make to a file it can write, put at the
  // name of the launcher's file before the launcher opens it.
  it.effect.skipIf(process.platform !== "win32")(
    "fails a launch when an entry is already at its file's name, and leaves what it links to as it was",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { directory } = yield* Launcher.temporaryDirectory()
        const outside = join(yield* fileSystem.makeTempDirectoryScoped(), "outside")
        yield* fileSystem.writeFileString(outside, "kept")
        // The real calls, but the launch's directory comes with the link in it, put there once it is created.
        let linked = false
        const linking = watchingCalls({
          opened: (path) => {
            if (linked || !basename(path).startsWith("xrio-browser-")) return
            linked = true
            linkSync(outside, join(path, launcherHold))
          }
        })
        const launch = yield* Scope.make()
        const made = yield* UserDataDir.make(directory).pipe(
          Scope.provide(launch),
          Effect.provideService(WindowsDirectoryCalls.Calls, linking),
          Effect.exit
        )
        yield* Scope.close(launch, Exit.void)

        assert.isTrue(linked, "the link put in once its directory was created")
        assert.isTrue(Exit.isFailure(made), "the launch fails")
        assert.strictEqual(readFileSync(outside, "utf8"), "kept")
      })
  )
})
