// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
  commandLineArguments,
  crashFirstOf,
  dumpFolders,
  endedByCrash,
  type FastFailStarted,
  type FaultFunctions,
  type FollowFunctions,
  followProcessWith,
  type HandlerFunctions,
  hasSwitch,
  isOfLaunch,
  launchIds,
  openHandlerWith,
  openToFaultWith,
  PROCESS_ENTRY_SIZE,
  processEntry,
  processType,
  type ReadFunctions,
  readProcessWith,
  switchValue,
  treeOf,
  unicodeString,
  werDumpsOf
} from "./WindowsCrashes.ts"

/** A `PROCESSENTRY32W` as 64-bit Windows writes it. */
const entry = (id: number, parent: number, executable: string) => {
  const buffer = Buffer.alloc(PROCESS_ENTRY_SIZE)
  buffer.writeUInt32LE(PROCESS_ENTRY_SIZE, 0)
  buffer.writeUInt32LE(id, 8)
  buffer.writeUInt32LE(parent, 32)
  buffer.write(executable, 44, "utf16le")
  return buffer
}

/**
 * `argument` written as one argument of a Windows command line, as Chromium
 * and Node write them: as itself when it holds no space, tab or quote and is
 * not empty; otherwise quoted, each quote and the backslashes before it
 * escaped, and the backslashes before the closing quote doubled.
 */
const quoteArgument = (argument: string) => {
  if (argument !== "" && !/[ \t"]/.test(argument)) return argument
  let quoted = "\""
  for (let index = 0; index < argument.length;) {
    let backslashes = 0
    while (argument[index] === "\\") {
      backslashes++
      index++
    }
    if (index === argument.length) {
      quoted += "\\".repeat(backslashes * 2)
    } else if (argument[index] === "\"") {
      quoted += `${"\\".repeat(backslashes * 2 + 1)}"`
      index++
    } else {
      quoted += `${"\\".repeat(backslashes)}${argument[index]}`
      index++
    }
  }
  return `${quoted}"`
}

/** A program's path, which holds no quote, written as Windows writes it: quoted when it holds a space or a tab. */
const quoteProgram = (program: string) => /[ \t]/.test(program) ? `"${program}"` : program

/** The characters that make a command line's parsing differ, with some that do not. */
const ArgumentCharacter = Schema.Literals(["a", "-", "=", "é", " ", "\t", "\\", "\""])
const ProgramCharacter = Schema.Literals(["a", ":", "é", " ", "\t", "\\"])
const text = (characters: ReadonlyArray<string>) => characters.join("")

/** Windows' functions for a handler, as stand-ins: one process, `commandLine`, open as handle 0x44. */
const standIns = (commandLine: string | undefined, openStatus = 0) => {
  const threads: Array<bigint> = []
  const closed: Array<bigint> = []
  const base = 0x7ff0_0000n
  const functions: HandlerFunctions = {
    kernel: {
      CloseHandle: (handle) => {
        closed.push(handle)
        return 1
      },
      WaitForSingleObject: () => 0x102,
      CreateRemoteThread: (handle) => {
        threads.push(handle)
        return 0x88n
      },
      GetModuleHandleW: () => 0x1000n,
      GetProcAddress: () => 0x1010n,
      // STILL_ACTIVE: the process runs.
      GetExitCodeProcess: (_process, code) => {
        code.writeUInt32LE(259, 0)
        return 1
      },
      GetLastError: () => 5
    },
    nt: {
      NtOpenProcess: (handle) => {
        if (openStatus === 0) handle.writeBigUInt64LE(0x44n, 0)
        return openStatus
      },
      NtQueryInformationProcess: (_process, _informationClass, information) => {
        if (commandLine === undefined) return 0xc0000022
        information.writeUInt16LE(commandLine.length * 2, 0)
        information.writeBigUInt64LE(base + 16n, 8)
        information.write(commandLine, 16, "utf16le")
        return 0
      }
    },
    getRawPointer: () => base
  }
  return { functions, threads, closed }
}

/** What a stand-in's query gives: the value read, or the status Windows gives instead of it. */
type Answer<A> = { readonly value: A } | { readonly status: number }

/** A query refused for want of rights, as of a process that still runs. */
const ACCESS_DENIED = { status: 0xc0000022 }
/** A query of a process Windows is ending, whose handle it has not signalled yet. */
const TERMINATING = { status: 0xc000010a }

/**
 * One process, open as handle 0x44: its command line, its error mode as the
 * kernel keeps it, and whether its handle is signalled, as it is once it has
 * ended.
 */
const reading = (commandLine: Answer<string>, mode: Answer<number>, ended: boolean) => {
  const queried: Array<number> = []
  const closed: Array<bigint> = []
  const base = 0x7ff0_0000n
  const functions: ReadFunctions = {
    kernel: {
      CloseHandle: (handle) => {
        closed.push(handle)
        return 1
      },
      WaitForSingleObject: () => ended ? 0 : 0x102
    },
    nt: {
      NtOpenProcess: (handle) => {
        handle.writeBigUInt64LE(0x44n, 0)
        return 0
      },
      NtQueryInformationProcess: (_process, informationClass, information) => {
        queried.push(informationClass)
        if (informationClass === 60) {
          if ("status" in commandLine) return commandLine.status
          information.writeUInt16LE(commandLine.value.length * 2, 0)
          information.writeBigUInt64LE(base + 16n, 8)
          information.write(commandLine.value, 16, "utf16le")
          return 0
        }
        if ("status" in mode) return mode.status
        information.writeUInt32LE(mode.value, 0)
        return 0
      }
    },
    getRawPointer: () => base
  }
  return { functions, queried, closed }
}

/**
 * Windows' functions for following a process, as stand-ins: one process,
 * `commandLine`, open as handle 0x44, which runs until `end` ends it with
 * `exitCode`.
 */
const following = (commandLine: string, exitCode: number) => {
  const closed: Array<bigint> = []
  const base = 0x7ff0_0000n
  let ended = false
  const functions: FollowFunctions = {
    kernel: {
      CloseHandle: (handle) => {
        closed.push(handle)
        return 1
      },
      WaitForSingleObject: () => ended ? 0 : 0x102,
      GetExitCodeProcess: (_process, code) => {
        // STILL_ACTIVE while it runs.
        code.writeUInt32LE(ended ? exitCode : 259, 0)
        return 1
      }
    },
    nt: {
      NtOpenProcess: (handle) => {
        handle.writeBigUInt64LE(0x44n, 0)
        return 0
      },
      NtQueryInformationProcess: (_process, _informationClass, information) => {
        information.writeUInt16LE(commandLine.length * 2, 0)
        information.writeBigUInt64LE(base + 16n, 8)
        information.write(commandLine, 16, "utf16le")
        return 0
      }
    },
    getRawPointer: () => base
  }
  return {
    functions,
    closed,
    end: () => {
      ended = true
    }
  }
}

/**
 * Windows' functions for crashing a process, as stand-ins: one process,
 * `commandLine`, open as handle 0x44, whose error mode the kernel keeps as
 * `kernelMode`; each thread started in it is handle 0x88, and has ended when
 * waited for unless `threadsEnd` is false. With `refuses`, Windows starts no
 * thread in it, and the process reads as `refuses` says when waited for.
 * With `unread`, Windows gives that status in place of the command line or of
 * the error mode. `"ending"` is a process Windows has given an exit code to
 * and not yet signalled.
 */
const faulting = (
  commandLine: string,
  kernelMode: number,
  threadsEnd = true,
  refuses?: "having ended" | "ending" | "still running",
  unread?: { readonly query: "command line" | "error mode"; readonly status: number }
) => {
  const threads: Array<{ readonly process: bigint; readonly start: bigint; readonly parameter: bigint }> = []
  const closed: Array<bigint> = []
  const base = 0x7ff0_0000n
  const functions: FaultFunctions = {
    kernel: {
      CloseHandle: (handle) => {
        closed.push(handle)
        return 1
      },
      WaitForSingleObject: (handle) =>
        handle === 0x88n ? (threadsEnd ? 0 : 0x102) : refuses === "having ended" ? 0 : 0x102,
      CreateRemoteThread: (process, _security, _stackSize, start, parameter) => {
        if (refuses !== undefined) return 0n
        threads.push({ process, start, parameter })
        return 0x88n
      },
      GetExitCodeProcess: (_process, code) => {
        code.writeUInt32LE(refuses === "having ended" || refuses === "ending" ? 1 : 259, 0)
        return 1
      },
      GetModuleHandleW: (name) => name.toString("utf16le").startsWith("kernel32") ? 0x2000n : 0x1000n,
      GetProcAddress: (module, name) => module + (name.toString("latin1").startsWith("SetErrorMode") ? 0x20n : 0x10n),
      GetLastError: () => 5
    },
    nt: {
      NtOpenProcess: (handle) => {
        handle.writeBigUInt64LE(0x44n, 0)
        return 0
      },
      NtQueryInformationProcess: (_process, informationClass, information) => {
        if (informationClass === 12) {
          if (unread?.query === "error mode") return unread.status
          information.writeUInt32LE(kernelMode, 0)
          return 0
        }
        if (unread?.query === "command line") return unread.status
        information.writeUInt16LE(commandLine.length * 2, 0)
        information.writeBigUInt64LE(base + 16n, 8)
        information.write(commandLine, 16, "utf16le")
        return 0
      }
    },
    getRawPointer: () => base
  }
  return { functions, threads, closed }
}

/** A process a fast fail was started in, as a stand-in: the mode read in it, ended, with `exitCode`. */
const startedIn = (errorMode: number, exitCode: number) =>
  Option.some<FastFailStarted>({ errorMode, ended: () => true, exitCode: Effect.succeed(exitCode) })

const database = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\xrio-parity-a1\\Crashpad"
const handlerLine = (named: string) =>
  `D:\\b\\chrome.exe --type=crashpad-handler --user-data-dir=C:\\x /prefetch:4 --database=${named} --annotation=plat=Win64`

describe("WindowsCrashes", () => {
  it.prop(
    "reads back a process's ID, its parent's and its executable from its entry",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff })),
      Schema.Array(Schema.Literals(["a", ".", "é", "😀", " "])).check(Schema.isMaxLength(259))
    ],
    ([id, parent, characters]) => {
      // Under the field's 260 UTF-16 units, so that its closing null is in it.
      const executable = text(characters).slice(0, 259)
      assert.deepStrictEqual(processEntry(entry(id, parent, executable)), { id, parent, executable })
    }
  )

  it("reads an executable's name that fills the entry's whole field", () => {
    const name = "a".repeat(260)
    assert.strictEqual(processEntry(entry(1, 0, name)).executable, name)
  })

  it("follows a browser's tree by parents, of its executable alone", () => {
    const listed = [
      { id: 10, parent: 1, executable: "chrome.exe" },
      { id: 11, parent: 10, executable: "chrome.exe" },
      { id: 12, parent: 11, executable: "CHROME.EXE" },
      // A child the browser started that is not the browser's, and what it started.
      { id: 13, parent: 10, executable: "conhost.exe" },
      { id: 14, parent: 13, executable: "chrome.exe" },
      // Started by another browser.
      { id: 20, parent: 2, executable: "chrome.exe" }
    ]
    assert.deepStrictEqual(treeOf(listed, 10, "chrome.exe").map((found) => found.id), [10, 11, 12])
  })

  it("holds a process to the launch by the user data directory it names, and no stranger", () => {
    const userDataDir = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\xrio-parity-a1"
    const of = (line: string) => isOfLaunch(commandLineArguments(line), userDataDir)
    assert.isTrue(of(`chrome.exe --user-data-dir=${userDataDir} --remote-debugging-pipe`))
    assert.isTrue(of(`chrome.exe --type=renderer --user-data-dir=${userDataDir.toLowerCase()}`))
    // Another launch's browser, a browser that names none, and a path that only starts as the launch's.
    assert.isFalse(of("chrome.exe --user-data-dir=C:\\Other"))
    assert.isFalse(of("chrome.exe --no-startup-window"))
    assert.isFalse(of(`chrome.exe --type=gpu-process --user-data-dir=${userDataDir}2`))
  })

  it.effect("reads a launch's process, and passes over a stranger or a process that ends while it is read", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      const listed = { id: 4312, parent: 4004, executable: "chrome.exe" }
      const ours = { value: `chrome.exe --type=renderer --user-data-dir=${userDataDir}` }

      // The kernel keeps SEM_FAILCRITICALERRORS inverted: 0x8002 there is 0x8003.
      const read = reading(ours, { value: 0x8002 }, false)
      const found = yield* readProcessWith(read.functions, listed, userDataDir)
      assert.strictEqual(found?.errorMode, 0x8003)
      assert.deepStrictEqual(read.closed, [0x44n])

      // A stranger's error mode is never read.
      const stranger = reading({ value: "chrome.exe --user-data-dir=C:\\Other" }, { value: 0x8002 }, false)
      assert.isUndefined(yield* readProcessWith(stranger.functions, listed, userDataDir))
      assert.deepStrictEqual(stranger.queried, [60])

      // Ended while read, before its command line or before its error mode;
      // or being ended, which Windows answers before it signals the handle.
      for (
        const [line, mode, signalled] of [
          [ACCESS_DENIED, ACCESS_DENIED, true],
          [ours, ACCESS_DENIED, true],
          [TERMINATING, TERMINATING, false],
          [ours, TERMINATING, false]
        ] as const
      ) {
        const ending = reading(line, mode, signalled)
        assert.isUndefined(yield* readProcessWith(ending.functions, listed, userDataDir))
        assert.deepStrictEqual(ending.closed, [0x44n])
      }

      // Still running, and not read: the case fails.
      const unreadLine = reading(ACCESS_DENIED, { value: 0x8002 }, false)
      assert.include(
        (yield* Effect.flip(readProcessWith(unreadLine.functions, listed, userDataDir))).message,
        "command line"
      )
      const unread = reading(ours, ACCESS_DENIED, false)
      const error = yield* Effect.flip(readProcessWith(unread.functions, listed, userDataDir))
      assert.include(error.message, "error mode")
    }))

  it("counts the dumps of a process a case crashed, though it started after the launch's processes were read", () => {
    const ids = launchIds([{ id: 10 }, { id: 11 }], [12])
    assert.deepStrictEqual(
      werDumpsOf(
        ["C:\\d\\chrome.exe.12.dmp", "C:\\d\\chrome.exe.10.dmp", "C:\\d\\chrome.exe.13.dmp"],
        "chrome.exe",
        ids
      ),
      ["C:\\d\\chrome.exe.12.dmp", "C:\\d\\chrome.exe.10.dmp"]
    )
  })

  it.prop(
    "reads a UNICODE_STRING whose characters lie in the buffer, and nothing past its end",
    [
      Schema.Array(Schema.Literals(["a", " ", "\\", "é", "😀"])).check(Schema.isMaxLength(40)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 })),
      Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 200 }))
    ],
    ([characters, offset, size]) => {
      const value = text(characters)
      const length = Buffer.byteLength(value, "utf16le")
      const information = Buffer.alloc(size)
      const address = 0x7ff0_0000n
      information.writeUInt16LE(length, 0)
      information.writeBigUInt64LE(address + BigInt(offset), 8)
      const inside = offset >= 16 && offset + length <= size
      if (inside) information.write(value, offset, "utf16le")
      assert.strictEqual(unicodeString(information, address), inside ? value : undefined)
    }
  )

  it.prop(
    "reads back every argument of a command line, as Windows writes them",
    [
      Schema.Array(ProgramCharacter).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
      Schema.Array(Schema.Array(ArgumentCharacter).check(Schema.isMaxLength(10))).check(Schema.isMaxLength(6))
    ],
    ([programCharacters, argumentCharacters]) => {
      // A program's name never ends in a space or a tab Windows would keep apart from it.
      const program = `${text(programCharacters)}x`
      const args = argumentCharacters.map(text)
      const commandLine = [quoteProgram(program), ...args.map(quoteArgument)].join(" ")
      assert.deepStrictEqual(commandLineArguments(commandLine), [program, ...args])
    }
  )

  it("reads a quoted path that holds a switch's name as one argument", () => {
    const args = commandLineArguments(
      "\"C:\\Program Files\\b\\chrome.exe\" --type=crashpad-handler \"--database=C:\\a --monitor-self --type=gpu\\Crashpad\""
    )
    assert.deepStrictEqual(args, [
      "C:\\Program Files\\b\\chrome.exe",
      "--type=crashpad-handler",
      "--database=C:\\a --monitor-self --type=gpu\\Crashpad"
    ])
    assert.isFalse(hasSwitch(args, "--monitor-self"))
    assert.strictEqual(processType(args), "crashpad-handler")
    assert.strictEqual(switchValue(args, "--database"), "C:\\a --monitor-self --type=gpu\\Crashpad")
  })

  it("names a process by its --type, and the browser by its having none, whatever its path says", () => {
    assert.strictEqual(processType(commandLineArguments("\"C:\\--type=gpu\\chrome.exe\" --x")), "browser")
    assert.strictEqual(
      processType(commandLineArguments("chrome.exe --type=crashpad-handler --monitor-self")),
      "crashpad-handler"
    )
  })

  it("matches a switch only as a whole argument", () => {
    const args = commandLineArguments(
      "chrome.exe --type=crashpad-handler --monitor-self-annotation=ptype=crashpad-handler --monitor-self-argument=--type=x"
    )
    assert.isFalse(hasSwitch(args, "--monitor-self"))
    assert.isTrue(hasSwitch([...args, "--monitor-self"], "--monitor-self"))
  })

  it("counts a Windows Error Reporting dump only of the launch's processes", () => {
    const names = [
      "C:\\d\\chrome.exe.15960.dmp",
      "C:\\d\\CHROME.EXE.204.dmp",
      // Another process of the same program, and another program.
      "C:\\d\\chrome.exe.31337.dmp",
      "C:\\d\\other.exe.15960.dmp",
      "C:\\d\\chrome.exe.15960.dmp.tmp"
    ]
    assert.deepStrictEqual(werDumpsOf(names, "chrome.exe", new Set([15960, 204])), [
      "C:\\d\\chrome.exe.15960.dmp",
      "C:\\d\\CHROME.EXE.204.dmp"
    ])
  })

  it("gives the folders Windows Error Reporting may save chrome.exe's dumps in", () => {
    const appData = "C:\\Users\\u\\AppData\\Local"
    const absent = { exists: false, dumpFolder: undefined }
    // No key: no dump is saved.
    assert.deepStrictEqual(dumpFolders([absent, absent], appData), [])
    // The global key alone, with no folder, as on a hosted runner: the default.
    assert.deepStrictEqual(dumpFolders([absent, { exists: true, dumpFolder: undefined }], appData), [
      "C:\\Users\\u\\AppData\\Local\\CrashDumps"
    ])
    // Each key's own folder, and the default where one names none.
    assert.deepStrictEqual(
      dumpFolders([{ exists: true, dumpFolder: "D:\\dumps" }, { exists: true, dumpFolder: undefined }], appData),
      ["D:\\dumps", "C:\\Users\\u\\AppData\\Local\\CrashDumps"]
    )
    assert.deepStrictEqual(
      dumpFolders([{ exists: true, dumpFolder: "D:\\dumps" }, { exists: true, dumpFolder: "D:\\dumps" }], appData),
      ["D:\\dumps"]
    )
  })

  it.effect("faults and follows the launch's handler through the handle its identity was read on", () =>
    Effect.gen(function*() {
      const { functions, threads, closed } = standIns(handlerLine(database.toLowerCase()))
      yield* Effect.scoped(Effect.gen(function*() {
        const handler = yield* openHandlerWith(functions, 4004, database)
        assert.isFalse(handler.monitored)
        assert.isFalse(handler.ended())
        yield* handler.fault("through its filters")
        yield* handler.fault("fast fail")
      }))
      assert.deepStrictEqual(threads, [0x44n, 0x44n])
      // Each thread's handle, then the process's, as the scope closes.
      assert.deepStrictEqual(closed, [0x88n, 0x88n, 0x44n])
    }))

  it.effect("refuses a process that is another launch's handler, or not a handler, without faulting it", () =>
    Effect.gen(function*() {
      for (
        const line of [
          handlerLine("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\xrio-parity-b2\\Crashpad"),
          `D:\\b\\chrome.exe --type=renderer --database=${database}`,
          "D:\\b\\chrome.exe --type=crashpad-handler",
          `"D:\\b\\chrome.exe" --type=crashpad-handler "--x=--database=${database}"`
        ]
      ) {
        const { functions, threads, closed } = standIns(line)
        const error = yield* Effect.flip(Effect.scoped(openHandlerWith(functions, 4004, database)))
        assert.include(error.message, "is not the Crashpad handler of")
        assert.deepStrictEqual(threads, [])
        assert.deepStrictEqual(closed, [0x44n], "the process's handle is closed")
      }
    }))

  it.effect("refuses a process that has ended, or whose command line Windows did not read, without faulting it", () =>
    Effect.gen(function*() {
      const ended = standIns(handlerLine(database), 0xc000000b)
      const endedError = yield* Effect.flip(Effect.scoped(openHandlerWith(ended.functions, 4004, database)))
      assert.include(endedError.message, "has ended")
      const unread = standIns(undefined)
      const unreadError = yield* Effect.flip(Effect.scoped(openHandlerWith(unread.functions, 4004, database)))
      assert.include(unreadError.message, "command line")
      assert.deepStrictEqual([...ended.threads, ...unread.threads], [])
    }))

  it.effect("sets, reads and crashes a launch's process through the handle it was checked on", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      // The kernel keeps SEM_FAILCRITICALERRORS inverted: 0x8002 is 0x8003.
      const { functions, threads, closed } = faulting(
        `D:\\b\\chrome.exe --type=utility --utility-sub-type=network.mojom.NetworkService --user-data-dir=${userDataDir}`,
        0x8002
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const network = yield* openToFaultWith(functions, 4120, userDataDir, "utility", "network.mojom.NetworkService")
        yield* network.setErrorMode(0x8001)
        assert.strictEqual(yield* network.errorMode, 0x8003)
        yield* network.fault("fast fail")
        assert.isFalse(network.ended())
      }))
      assert.deepStrictEqual(threads, [
        { process: 0x44n, start: 0x2020n, parameter: 0x8001n },
        { process: 0x44n, start: 1n, parameter: 0n }
      ])
      // Each thread's handle, then the process's, as the scope closes.
      assert.deepStrictEqual(closed, [0x88n, 0x88n, 0x44n])
    }))

  it.effect("refuses a process of another type, sub-type or launch, without starting a thread in it", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      for (
        const line of [
          `D:\\b\\chrome.exe --type=utility --utility-sub-type=storage.mojom.StorageService --user-data-dir=${userDataDir}`,
          `D:\\b\\chrome.exe --type=renderer --user-data-dir=${userDataDir}`,
          "D:\\b\\chrome.exe --type=utility --utility-sub-type=network.mojom.NetworkService --user-data-dir=C:\\t\\b2"
        ]
      ) {
        const { functions, threads, closed } = faulting(line, 0x8002)
        const error = yield* Effect.flip(
          Effect.scoped(openToFaultWith(functions, 4120, userDataDir, "utility", "network.mojom.NetworkService"))
        )
        assert.include(error.message, "is not a --type=utility --utility-sub-type=network.mojom.NetworkService process")
        assert.deepStrictEqual(threads, [])
        assert.deepStrictEqual(closed, [0x44n], "the process's handle is closed")
      }
    }))

  it.effect("tells a process that refused a thread because it has ended from one that still runs", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      const line = `D:\\b\\chrome.exe --type=renderer --user-data-dir=${userDataDir}`
      for (const refuses of ["having ended", "ending", "still running"] as const) {
        const { functions } = faulting(line, 0x8002, true, refuses)
        const error = yield* Effect.flip(Effect.scoped(Effect.gen(function*() {
          const renderer = yield* openToFaultWith(functions, 4200, userDataDir, "renderer")
          yield* renderer.setErrorMode(0x8001)
        })))
        if (refuses !== "still running") {
          assert.strictEqual(error._tag, "ProcessEnded", refuses)
          assert.include(error.message, "has ended")
        } else {
          assert.strictEqual(error._tag, "WindowsCrashError")
          assert.include(error.message, "which still runs: error 5")
        }
      }
    }))

  it.effect("tells a process Windows is ending as it is read from one that refuses the read while it runs", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      const line = `D:\\b\\chrome.exe --type=renderer --user-data-dir=${userDataDir}`
      const read = (query: "command line" | "error mode", status: number) =>
        Effect.flip(Effect.scoped(Effect.gen(function*() {
          const renderer = yield* openToFaultWith(
            faulting(line, 0x8002, true, undefined, { query, status }).functions,
            4200,
            userDataDir,
            "renderer"
          )
          return yield* renderer.errorMode
        })))
      for (const query of ["command line", "error mode"] as const) {
        const ending = yield* read(query, 0xc000010a)
        assert.strictEqual(ending._tag, "ProcessEnded", `${query}: STATUS_PROCESS_IS_TERMINATING`)
        const denied = yield* read(query, 0xc0000022)
        assert.strictEqual(denied._tag, "WindowsCrashError", `${query}: access denied while it runs`)
        assert.include(denied.message, query)
      }
    }))

  it.effect("fails when the thread that sets the error mode does not end", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      const { functions, closed } = faulting(`D:\\b\\chrome.exe --user-data-dir=${userDataDir}`, 0x8002, false)
      const error = yield* Effect.flip(Effect.scoped(Effect.gen(function*() {
        const browser = yield* openToFaultWith(functions, 4000, userDataDir, "browser")
        yield* browser.setErrorMode(0x8001)
      })))
      assert.include(error.message, "did not end")
      assert.deepStrictEqual(closed, [0x88n, 0x44n])
    }))

  it.effect("passes over a process that ends by itself after its fast fail started, and gives the next to end by one", () =>
    Effect.gen(function*() {
      // A spare renderer the browser ended in between, exit code 0, then the page's.
      const first = yield* crashFirstOf(
        ["spare", "page's"],
        (candidate) => Effect.succeed(candidate === "spare" ? startedIn(0x8003, 0) : startedIn(0x8003, 0xc000_0409)),
        "30 seconds"
      )
      assert.deepStrictEqual(first.crashed, Option.some({ errorMode: 0x8003, exitCode: 0xc000_0409 }))
      assert.deepStrictEqual(first.modes, [0x8003, 0x8003])
    }))

  it.effect("keeps the mode it read of a process it passes over, a mode without the flag among them", () =>
    Effect.gen(function*() {
      const first = yield* crashFirstOf(
        ["spare", "page's"],
        (candidate) => Effect.succeed(candidate === "spare" ? startedIn(0x8001, 0) : startedIn(0x8003, 0xc000_0409)),
        "30 seconds"
      )
      assert.deepStrictEqual(first.modes, [0x8001, 0x8003])
    }))

  it.effect("passes over a process that had ended before its fast fail started, and gives none when every one ended by itself", () =>
    Effect.gen(function*() {
      const second = yield* crashFirstOf(
        ["ended", "page's"],
        (candidate) => Effect.succeed(candidate === "ended" ? Option.none() : startedIn(0x8003, 0xc000_0409)),
        "30 seconds"
      )
      assert.deepStrictEqual(second, {
        modes: [0x8003],
        crashed: Option.some({ errorMode: 0x8003, exitCode: 0xc000_0409 })
      })
      const none = yield* crashFirstOf(["a", "b"], () => Effect.succeed(startedIn(0x8003, 0)), "30 seconds")
      assert.deepStrictEqual(none, { modes: [0x8003, 0x8003], crashed: Option.none() })
    }))

  it.effect("fails when a process has not ended by the bound after its fast fail started", () =>
    Effect.gen(function*() {
      const running = Option.some<FastFailStarted>({
        errorMode: 0x8003,
        ended: () => false,
        exitCode: Effect.succeed(undefined)
      })
      const waiting = yield* Effect.forkChild(
        Effect.flip(crashFirstOf(["running"], () => Effect.succeed(running), "30 seconds"))
      )
      yield* TestClock.adjust("31 seconds")
      const error = yield* Fiber.join(waiting)
      assert.include(error.message, "had not ended after its fast fail started")
    }))

  it("tells a crash's exit code from an exit's", () => {
    // An access violation, Crashpad's codes for a crashed process, and a breakpoint.
    for (const code of [0xc0000005, 0xffff7001, 0xffff7003, 0x80000003]) {
      assert.isTrue(endedByCrash(code), code.toString(16))
    }
    // An exit, Chromium's result codes, and STILL_ACTIVE.
    for (const code of [0, 1, 1004, 259]) assert.isFalse(endedByCrash(code), code.toString(16))
  })

  it.effect("follows a launch's process through the handle it was checked on, to the code it ended with", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      const { functions, closed, end } = following(
        `D:\\b\\chrome.exe --type=gpu-process --user-data-dir=${userDataDir} --gpu-preferences=UAAAAAAA`,
        0xc0000005
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const gpu = yield* followProcessWith(functions, 4410, userDataDir, "gpu-process")
        assert.isFalse(gpu.ended())
        assert.isUndefined(yield* gpu.exitCode)
        end()
        assert.isTrue(gpu.ended())
        assert.strictEqual(yield* gpu.exitCode, 0xc0000005)
        assert.deepStrictEqual(closed, [], "the handle stays open while the case counts the process's dumps")
      }))
      assert.deepStrictEqual(closed, [0x44n])
    }))

  it.effect("refuses to follow a process of another type or another launch", () =>
    Effect.gen(function*() {
      const userDataDir = "C:\\t\\xrio-parity-a1"
      for (
        const line of [
          `D:\\b\\chrome.exe --type=renderer --user-data-dir=${userDataDir}`,
          "D:\\b\\chrome.exe --type=gpu-process --user-data-dir=C:\\t\\xrio-parity-b2",
          "D:\\b\\chrome.exe --type=gpu-process"
        ]
      ) {
        const { functions, closed } = following(line, 0)
        const error = yield* Effect.flip(Effect.scoped(followProcessWith(functions, 4410, userDataDir, "gpu-process")))
        assert.include(error.message, "is not a --type=gpu-process process of the launch")
        assert.deepStrictEqual(closed, [0x44n], "the process's handle is closed")
      }
    }))
})
