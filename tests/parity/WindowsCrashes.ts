// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the crash dump cases read and do on Windows, through `node:ffi`: the
 * processes running, each one's command line and error mode, a launch's
 * Crashpad handler, opened and faulted by one handle, the error mode a
 * browser is started with, and the dumps Windows Error Reporting saves.
 */
import { NodeFfi } from "@xrio-dev/engine"
import { type Duration, Effect, Option, Schedule, Schema } from "effect"
import { win32 } from "node:path"
import {
  kernelSignatures as followSignatures,
  ntSignatures as openSignatures,
  openProcess,
  STATUS_INVALID_CID
} from "./Launch.ts"

/** Windows refused or failed a call the crash dump cases make, or a process was not the one the case asked for. */
class WindowsCrashError extends Schema.TaggedError<WindowsCrashError>()("WindowsCrashError", {
  message: Schema.String
}) {}

/**
 * The process a case asked for had ended, before Windows opened it or before
 * a thread could be started in it, as a spare renderer the browser ends may
 * have; a case may pass over it to another of its type.
 */
export class ProcessEnded extends Schema.TaggedError<ProcessEnded>()("ProcessEnded", {
  message: Schema.String
}) {}

// What `node:ffi` takes for the functions below, in their C order, by the
// library that holds them, beside the launcher's own, which open, wait for
// and close a process's handle. A handle or an address is a pointer, which
// it gives and takes as a bigint.
const kernelSignatures = {
  ...followSignatures,
  CreateToolhelp32Snapshot: { arguments: ["uint32", "uint32"], return: "pointer" },
  Process32FirstW: { arguments: ["pointer", "buffer"], return: "int32" },
  Process32NextW: { arguments: ["pointer", "buffer"], return: "int32" },
  GetExitCodeProcess: { arguments: ["pointer", "buffer"], return: "int32" },
  GetErrorMode: { arguments: [], return: "uint32" },
  GetLastError: { arguments: [], return: "uint32" },
  SetErrorMode: { arguments: ["uint32"], return: "uint32" },
  GetModuleHandleW: { arguments: ["buffer"], return: "pointer" },
  GetProcAddress: { arguments: ["pointer", "buffer"], return: "pointer" },
  CreateRemoteThread: {
    arguments: ["pointer", "pointer", "uint64", "pointer", "pointer", "uint32", "pointer"],
    return: "pointer"
  }
} as const
const ntSignatures = {
  ...openSignatures,
  NtQueryInformationProcess: { arguments: ["pointer", "uint32", "buffer", "uint32", "pointer"], return: "uint32" }
} as const
const registrySignatures = {
  RegOpenKeyExW: { arguments: ["pointer", "buffer", "uint32", "uint32", "buffer"], return: "int32" },
  RegGetValueW: {
    arguments: ["pointer", "pointer", "buffer", "uint32", "pointer", "buffer", "buffer"],
    return: "int32"
  },
  RegCloseKey: { arguments: ["pointer"], return: "int32" }
} as const

/** The Windows functions the cases call, as `node:ffi` opens them, and its way of finding where a buffer is. */
export interface Functions {
  /** From `kernel32.dll`. */
  readonly kernel: {
    readonly CreateToolhelp32Snapshot: (flags: number, process: number) => bigint
    readonly Process32FirstW: (snapshot: bigint, entry: Buffer) => number
    readonly Process32NextW: (snapshot: bigint, entry: Buffer) => number
    readonly WaitForSingleObject: (handle: bigint, milliseconds: number) => number
    readonly CloseHandle: (handle: bigint) => number
    readonly GetExitCodeProcess: (process: bigint, exitCode: Buffer) => number
    readonly GetErrorMode: () => number
    /** Read right after the call it explains: Node runs nothing of Windows' in between. */
    readonly GetLastError: () => number
    readonly SetErrorMode: (mode: number) => number
    readonly GetModuleHandleW: (name: Buffer) => bigint
    readonly GetProcAddress: (module: bigint, name: Buffer) => bigint
    readonly CreateRemoteThread: (
      process: bigint,
      security: bigint,
      stackSize: bigint,
      start: bigint,
      parameter: bigint,
      flags: number,
      threadId: bigint
    ) => bigint
  }
  /** From `ntdll.dll`. */
  readonly nt: {
    readonly NtOpenProcess: (handle: Buffer, access: number, objectAttributes: Buffer, clientId: Buffer) => number
    readonly NtQueryInformationProcess: (
      process: bigint,
      informationClass: number,
      information: Buffer,
      length: number,
      returnLength: bigint
    ) => number
  }
  /** From `advapi32.dll`. */
  readonly registry: {
    readonly RegOpenKeyExW: (key: bigint, subKey: Buffer, options: number, access: number, opened: Buffer) => number
    readonly RegGetValueW: (
      key: bigint,
      subKey: bigint,
      value: Buffer,
      flags: number,
      type: bigint,
      data: Buffer,
      size: Buffer
    ) => number
    readonly RegCloseKey: (key: bigint) => number
  }
  /** The address of a buffer's first byte, which does not move while the buffer lives. */
  readonly getRawPointer: (buffer: Buffer) => bigint
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof kernelSignatures): { readonly functions: Functions["kernel"] }
    (path: string, signatures: typeof ntSignatures): { readonly functions: Functions["nt"] }
    (path: string, signatures: typeof registrySignatures): { readonly functions: Functions["registry"] }
  }
  readonly getRawPointer: Functions["getRawPointer"]
}

const isFfi = (module: object | undefined): module is Ffi => NodeFfi.offers(module, "getRawPointer")

let loaded: Functions | undefined

/** The functions above, opened once; a Node without `node:ffi` fails the case that asks. */
const windows = Effect.fn("WindowsCrashes.windows")(function*() {
  if (loaded === undefined) {
    const module = NodeFfi.load()
    if (!isFfi(module)) {
      return yield* new WindowsCrashError({ message: `Node ${process.version} has no node:ffi to read processes with` })
    }
    loaded = {
      kernel: module.dlopen("kernel32.dll", kernelSignatures).functions,
      nt: module.dlopen("ntdll.dll", ntSignatures).functions,
      registry: module.dlopen("advapi32.dll", registrySignatures).functions,
      getRawPointer: module.getRawPointer
    }
  }
  return loaded
})

// From the Windows SDK's `winbase.h`, `winnt.h`, `tlhelp32.h`, `winternl.h`,
// `winreg.h` and `winerror.h`.
/** The error mode flag that keeps Windows Error Reporting from a crashed process: no dialog, and no dump. */
export const SEM_NOGPFAULTERRORBOX = 0x2
/** The error mode flag the kernel keeps inverted, which `GetErrorMode` turns back. */
const SEM_FAILCRITICALERRORS = 0x1
const TH32CS_SNAPPROCESS = 0x2
const INVALID_HANDLE_VALUE = 0xffff_ffff_ffff_ffffn
const SYNCHRONIZE = 0x0010_0000
/** The rights a process's command line and error mode are read with. */
const PROCESS_QUERY_INFORMATION = 0x400
/**
 * The rights a process a case crashes is opened with: to read its command
 * line and error mode, to start a thread in it, as `CreateRemoteThread` asks,
 * and to wait for it to end.
 */
const FAULT_RIGHTS = SYNCHRONIZE | PROCESS_QUERY_INFORMATION | 0x2 | 0x8 | 0x10 | 0x20
/** What `WaitForSingleObject` gives for a process that has ended. */
const WAIT_OBJECT_0 = 0
/**
 * What a query of a process gives while Windows ends it, before its handle
 * is signalled.
 */
const STATUS_PROCESS_IS_TERMINATING = 0xc000010a
const ProcessDefaultHardErrorMode = 12
const ProcessCommandLineInformation = 60
/** `HKEY_LOCAL_MACHINE`, a sign-extended 32-bit value, as a 64-bit handle. */
const HKEY_LOCAL_MACHINE = 0xffff_ffff_8000_0002n
const KEY_QUERY_VALUE = 0x1
/** Reads a string value, expanding a `REG_EXPAND_SZ`'s variables in this process's environment. */
const RRF_RT_REG_SZ = 0x2
const ERROR_SUCCESS = 0
const ERROR_FILE_NOT_FOUND = 2

/** The size of `PROCESSENTRY32W` on 64-bit Windows, and where its fields are. */
export const PROCESS_ENTRY_SIZE = 568
const ENTRY_PROCESS_ID = 8
const ENTRY_PARENT_ID = 32
const ENTRY_EXECUTABLE = 44
const MAX_PATH = 260

const hex = (value: number) => `0x${(value >>> 0).toString(16)}`
const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le")

/** A process Windows lists: its ID, its parent's ID when it started, and its executable's file name. */
export interface ListedProcess {
  readonly id: number
  readonly parent: number
  readonly executable: string
}

/** The process a `PROCESSENTRY32W` describes. */
export const processEntry = (entry: Buffer): ListedProcess => {
  const name = entry.toString("utf16le", ENTRY_EXECUTABLE, ENTRY_EXECUTABLE + MAX_PATH * 2)
  const end = name.indexOf("\0")
  return {
    id: entry.readUInt32LE(ENTRY_PROCESS_ID),
    parent: entry.readUInt32LE(ENTRY_PARENT_ID),
    executable: end === -1 ? name : name.slice(0, end)
  }
}

/**
 * `root` and the processes it started, and those they started, by the
 * parent each was listed with, of those running `executable`. Windows gives
 * an ended process's ID to another, and keeps a process's parent ID after
 * that parent ends, so the executable keeps a stranger whose parent's ID was
 * reused out of the tree; a case keeps the launch's own by their command
 * lines (`isOfLaunch`), and checks a process it acts on through the handle it
 * acts through (`openHandler`).
 */
export const treeOf = (processes: ReadonlyArray<ListedProcess>, root: number, executable: string) => {
  const ours = processes.filter((listed) => listed.executable.toLowerCase() === executable.toLowerCase())
  const tree = new Set([root])
  for (let grew = true; grew;) {
    grew = false
    for (const listed of ours) {
      if (!tree.has(listed.id) && tree.has(listed.parent)) {
        tree.add(listed.id)
        grew = true
      }
    }
  }
  return ours.filter((listed) => tree.has(listed.id))
}

/** The processes running now, as Windows lists them. */
const processes = Effect.fn("WindowsCrashes.processes")(function*() {
  const { kernel } = yield* windows()
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => kernel.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)),
    (snapshot) =>
      Effect.gen(function*() {
        if (snapshot === INVALID_HANDLE_VALUE) {
          return yield* new WindowsCrashError({ message: "Windows took no snapshot of its processes" })
        }
        const entry = Buffer.alloc(PROCESS_ENTRY_SIZE)
        entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0)
        const listed: Array<ListedProcess> = []
        for (
          let more = kernel.Process32FirstW(snapshot, entry);
          more !== 0;
          more = kernel.Process32NextW(snapshot, entry)
        ) {
          listed.push(processEntry(entry))
        }
        return listed
      }),
    (snapshot) => snapshot === INVALID_HANDLE_VALUE ? Effect.void : Effect.sync(() => kernel.CloseHandle(snapshot))
  )
})

/**
 * The text of the `UNICODE_STRING` at the start of `information`, a buffer
 * at `address`, whose characters Windows wrote into the same buffer after it.
 * Undefined when they are not in it, which Windows never writes.
 */
export const unicodeString = (information: Buffer, address: bigint): string | undefined => {
  const length = information.readUInt16LE(0)
  const offset = information.readBigUInt64LE(8) - address
  if (offset < 16n || offset + BigInt(length) > BigInt(information.length)) return undefined
  return information.toString("utf16le", Number(offset), Number(offset) + length)
}

/**
 * The arguments of a Windows command line, as a program started with it reads
 * them: the program's name, to its closing quote when quoted and otherwise to
 * the first space or tab, with no escapes; then the rest, split at spaces and
 * tabs outside quotes, where a quote starts or ends a quoted part, two quotes
 * in a quoted part give one, and backslashes are themselves but before a
 * quote, where each two give one, and an odd one left makes the quote a
 * character of the argument. So a quoted path that holds ` --monitor-self `
 * stays one argument.
 */
export const commandLineArguments = (commandLine: string): ReadonlyArray<string> => {
  const quotedProgram = commandLine.startsWith("\"")
  const programEnd = quotedProgram ? commandLine.indexOf("\"", 1) : commandLine.search(/[ \t]/)
  const end = programEnd === -1 ? commandLine.length : programEnd
  const found = [quotedProgram ? commandLine.slice(1, end) : commandLine.slice(0, end)]
  let current: string | undefined
  let quoted = false
  for (let index = quotedProgram && programEnd !== -1 ? end + 1 : end; index < commandLine.length;) {
    const character = commandLine[index]!
    if (!quoted && (character === " " || character === "\t")) {
      if (current !== undefined) found.push(current)
      current = undefined
      index++
    } else if (character === "\\") {
      let backslashes = 0
      while (commandLine[index + backslashes] === "\\") backslashes++
      const beforeQuote = commandLine[index + backslashes] === "\""
      current = (current ?? "") + "\\".repeat(beforeQuote ? Math.floor(backslashes / 2) : backslashes)
      if (beforeQuote && backslashes % 2 === 1) {
        current += "\""
        index += backslashes + 1
      } else {
        index += backslashes
      }
    } else if (character === "\"") {
      current ??= ""
      if (quoted && commandLine[index + 1] === "\"") {
        current += "\""
        index += 2
      } else {
        quoted = !quoted
        index++
      }
    } else {
      current = (current ?? "") + character
      index++
    }
  }
  if (current !== undefined) found.push(current)
  return found
}

/** The value of the first argument after the program's name that is `name=<value>`, as Chromium's `--type=`. */
export const switchValue = (args: ReadonlyArray<string>, name: string) =>
  args.slice(1).find((argument) => argument.startsWith(`${name}=`))?.slice(name.length + 1)

/** Whether an argument after the program's name is `name` itself, as `--monitor-self` and not `--monitor-self-argument=`. */
export const hasSwitch = (args: ReadonlyArray<string>, name: string) => args.slice(1).includes(name)

/** What a process of the browser's is, by its arguments: its `--type`, or `browser` for the one without. */
export const processType = (args: ReadonlyArray<string>) => switchValue(args, "--type") ?? "browser"

/** Whether two Windows paths name the same place as written: compared without case, as Windows compares names. */
const samePath = (first: string, second: string) =>
  win32.normalize(first).toLowerCase() === win32.normalize(second).toLowerCase()

/** The command line of the process open as `handle`, or the status Windows gave instead of it. */
const commandLineOn = (functions: Pick<Functions, "nt" | "getRawPointer">, handle: bigint) => {
  // A command line has at most 32,767 characters, after the string's 16 bytes.
  const information = Buffer.alloc(16 + 65_536)
  const status = functions.nt.NtQueryInformationProcess(
    handle,
    ProcessCommandLineInformation,
    information,
    information.length,
    0n
  )
  const commandLine = status === 0 ? unicodeString(information, functions.getRawPointer(information)) : undefined
  return commandLine === undefined ? { _tag: "Unread" as const, status } : { _tag: "Read" as const, commandLine }
}

/**
 * The error mode of the process open as `handle`, as `GetErrorMode` would
 * give it there, or the status Windows gave instead of it.
 */
const errorModeOn = (nt: Pick<Functions["nt"], "NtQueryInformationProcess">, handle: bigint) => {
  const mode = Buffer.alloc(4)
  const status = nt.NtQueryInformationProcess(handle, ProcessDefaultHardErrorMode, mode, mode.length, 0n)
  return status === 0
    ? { _tag: "Read" as const, errorMode: mode.readUInt32LE(0) ^ SEM_FAILCRITICALERRORS }
    : { _tag: "Unread" as const, status }
}

/** A process of the launch's, read: its command line, its arguments, and its error mode, as `GetErrorMode` would give it there. */
interface ReadProcess extends ListedProcess {
  readonly commandLine: string
  readonly arguments: ReadonlyArray<string>
  readonly errorMode: number
}

/**
 * Whether `args` are of a process of the launch whose user data directory is
 * `userDataDir`: its `--user-data-dir` names it, as the browser's own does,
 * by the driver's switch, and Chromium gives every process it starts,
 * Crashpad's handler among them. A stranger in a tree, whose parent's ID one
 * of the launch's processes took (`treeOf`), names another or none.
 */
export const isOfLaunch = (args: ReadonlyArray<string>, userDataDir: string) => {
  const named = switchValue(args, "--user-data-dir")
  return named !== undefined && samePath(named, userDataDir)
}

/** What reading a process calls. */
export type ReadFunctions = {
  readonly kernel: Pick<Functions["kernel"], "CloseHandle" | "WaitForSingleObject">
  readonly nt: Pick<Functions["nt"], "NtOpenProcess" | "NtQueryInformationProcess">
  readonly getRawPointer: Functions["getRawPointer"]
}

/**
 * Reads `listed` through `functions`, on one handle: its command line
 * first, and, only when it is of the launch of `userDataDir`
 * (`isOfLaunch`), its error mode. Gives undefined for a process that is not
 * the launch's, and for one that has ended or is ending, before it was
 * opened or while it was read, so that a stranger, or a process that ended in
 * between, fails nothing; fails only where Windows did not read a process
 * that still runs.
 */
export const readProcessWith = Effect.fn("WindowsCrashes.readProcessWith")(function*(
  functions: ReadFunctions,
  listed: ListedProcess,
  userDataDir: string
) {
  const { kernel, nt } = functions
  const opened = openProcess(nt, listed.id, SYNCHRONIZE | PROCESS_QUERY_INFORMATION)
  if (opened._tag === "Unopened") {
    if (opened.status === STATUS_INVALID_CID) return undefined
    return yield* new WindowsCrashError({ message: `Windows did not open process ${listed.id}: ${hex(opened.status)}` })
  }
  const { handle } = opened
  // Windows refuses a query while it ends a process, before it signals the
  // process's handle, so either counts as its end.
  const ended = (status: number) =>
    status === STATUS_PROCESS_IS_TERMINATING || kernel.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0
  return yield* Effect.gen(function*() {
    const line = commandLineOn(functions, handle)
    if (line._tag === "Unread") {
      if (ended(line.status)) return undefined
      return yield* new WindowsCrashError({
        message: `Windows did not read process ${listed.id}'s command line: ${hex(line.status)}`
      })
    }
    const args = commandLineArguments(line.commandLine)
    if (!isOfLaunch(args, userDataDir)) return undefined
    const mode = errorModeOn(nt, handle)
    if (mode._tag === "Unread") {
      if (ended(mode.status)) return undefined
      return yield* new WindowsCrashError({
        message: `Windows did not read process ${listed.id}'s error mode: ${hex(mode.status)}`
      })
    }
    return {
      ...listed,
      commandLine: line.commandLine,
      arguments: args,
      errorMode: mode.errorMode
    } satisfies ReadProcess
  }).pipe(Effect.ensuring(Effect.sync(() => kernel.CloseHandle(handle))))
})

/**
 * The processes of `root`'s tree of `executable` (`treeOf`) that are the
 * launch's of `userDataDir`, each read on one handle (`readProcessWith`),
 * without strangers and those that ended in between.
 */
export const readLaunch = Effect.fn("WindowsCrashes.readLaunch")(function*(
  root: number,
  executable: string,
  userDataDir: string
) {
  const functions = yield* windows()
  const read = yield* Effect.forEach(
    treeOf(yield* processes(), root, executable),
    (listed) => readProcessWith(functions, listed, userDataDir)
  )
  return read.filter((process) => process !== undefined)
})

/**
 * The IDs whose Windows Error Reporting dumps a case counts: the launch's
 * processes it read, and each process it chose to crash, read on its own
 * when it chose it, which may have started after the launch's were read, as
 * a GPU process the browser started again.
 */
export const launchIds = (read: ReadonlyArray<{ readonly id: number }>, crashed: ReadonlyArray<number>) =>
  new Set([...read.map((process) => process.id), ...crashed])

/**
 * How a process is made to crash, by a thread started in it: at ntdll's
 * `DbgBreakPoint`, whose breakpoint goes through the process's own exception
 * filters, as a crash does; or at address 1, which Windows' control-flow
 * guard ends by a fast fail (`0xC0000409`) before any exception filter of the
 * process runs, so that the crash goes to Windows Error Reporting alone, as
 * the fast fails Chromium's own checks end a process with do. Measured on a
 * hosted Windows runner in the browser, its network service and GPU process,
 * a renderer and Crashpad's handler.
 */
export type Fault = "through its filters" | "fast fail"

/** What starting a thread in a process calls. */
type ThreadFunctions = Pick<
  Functions["kernel"],
  | "CloseHandle"
  | "WaitForSingleObject"
  | "CreateRemoteThread"
  | "GetModuleHandleW"
  | "GetProcAddress"
  | "GetLastError"
  | "GetExitCodeProcess"
>

/** The address of `name` in `module`, which is at the same address in every process of a boot. */
const exported = (kernel: ThreadFunctions, module: string, name: string) =>
  kernel.GetProcAddress(kernel.GetModuleHandleW(wide(module)), Buffer.from(`${name}\0`, "latin1"))

/**
 * Starts a thread at `start` in process `id`, open as `handle`, with
 * `parameter`, and gives the thread's handle, which the caller closes. A
 * process that refuses the thread because Windows is ending it is told apart
 * as one that has ended (`endingOn`).
 */
const startThread = Effect.fn("WindowsCrashes.startThread")(function*(
  kernel: ThreadFunctions,
  handle: bigint,
  id: number,
  start: bigint,
  parameter: bigint
) {
  const thread = kernel.CreateRemoteThread(handle, 0n, 0n, start, parameter, 0, 0n)
  if (thread !== 0n) return thread
  const error = kernel.GetLastError()
  return yield* endingOn(kernel, handle)
    ? new ProcessEnded({ message: `process ${id} has ended` })
    : new WindowsCrashError({
      message: `Windows started no thread in process ${id}, which still runs: error ${error}`
    })
})

/** Starts a thread in process `id`, open as `handle`, that crashes it as `fault` says. */
const faultIn = Effect.fn("WindowsCrashes.faultIn")(function*(
  kernel: ThreadFunctions,
  handle: bigint,
  id: number,
  fault: Fault
) {
  const start = fault === "fast fail" ? 1n : exported(kernel, "ntdll.dll", "DbgBreakPoint")
  if (start === 0n) return yield* new WindowsCrashError({ message: "ntdll.dll has no DbgBreakPoint here" })
  const thread = yield* startThread(kernel, handle, id, start, 0n)
  return yield* Effect.sync(() => {
    kernel.CloseHandle(thread)
  })
})

/**
 * A launch's Crashpad handler, open as one handle until the scope closes:
 * the case checked on that handle that it is the handler of the launch's
 * crash database, faults it through that handle, and reads its end from it,
 * so that no process that takes its ID once it ends is acted on.
 */
interface Handler extends Followed {
  /** Whether it was started to start a second handler that monitors it (`--monitor-self`). */
  readonly monitored: boolean
  /** Starts a thread in it at the address `fault` names. */
  readonly fault: (fault: Fault) => Effect.Effect<void, WindowsCrashError | ProcessEnded>
}

/** How long, in milliseconds, a process that refused a read or a thread is given to show that it has ended. */
const ENDING_BOUND = 1000

/** The exit code Windows gives for a process that has not begun to end. */
const STILL_ACTIVE = 259

/**
 * Whether the process open as `handle`, which refused a query with `status`
 * or a thread, is one Windows is ending: the query's status says so; Windows
 * has given it an exit code, which it does as the process begins to end,
 * while its handle is signalled only once it has ended, which can take
 * seconds under load, and a thread Windows refuses meanwhile with access
 * denied, as it did a renderer's on a hosted runner; or its handle is
 * signalled within `ENDING_BOUND`.
 */
const endingOn = (
  kernel: Pick<Functions["kernel"], "WaitForSingleObject" | "GetExitCodeProcess">,
  handle: bigint,
  status?: number
) => {
  if (status === STATUS_PROCESS_IS_TERMINATING) return true
  const code = Buffer.alloc(4)
  if (kernel.GetExitCodeProcess(handle, code) !== 0 && code.readUInt32LE(0) !== STILL_ACTIVE) return true
  return kernel.WaitForSingleObject(handle, ENDING_BOUND) === WAIT_OBJECT_0
}

/** What opening a process, checking it and following it calls. */
type OpenFunctions = {
  readonly kernel: Pick<Functions["kernel"], "CloseHandle" | "WaitForSingleObject" | "GetExitCodeProcess">
  readonly nt: Pick<Functions["nt"], "NtOpenProcess" | "NtQueryInformationProcess">
  readonly getRawPointer: Functions["getRawPointer"]
}

/**
 * Opens process `id` through `functions` with `rights`, until the scope
 * closes, and gives its handle and its arguments, read on that handle, when
 * `accepts` takes them. Fails without acting on it otherwise: when it has
 * ended, when Windows does not open it or read its command line, or when
 * `accepts` refuses its arguments, as it is not `what`.
 */
const openChecked = Effect.fn("WindowsCrashes.openChecked")(function*(
  functions: OpenFunctions,
  id: number,
  rights: number,
  what: string,
  accepts: (args: ReadonlyArray<string>) => boolean
) {
  const opened = yield* Effect.acquireRelease(
    Effect.sync(() => openProcess(functions.nt, id, rights)),
    (result) => result._tag === "Opened" ? Effect.sync(() => functions.kernel.CloseHandle(result.handle)) : Effect.void
  )
  if (opened._tag === "Unopened") {
    return yield* opened.status === STATUS_INVALID_CID
      ? new ProcessEnded({ message: `process ${id} has ended` })
      : new WindowsCrashError({ message: `Windows did not open process ${id}: ${hex(opened.status)}` })
  }
  const { handle } = opened
  const line = commandLineOn(functions, handle)
  if (line._tag === "Unread") {
    return yield* endingOn(functions.kernel, handle, line.status)
      ? new ProcessEnded({ message: `process ${id} has ended` })
      : new WindowsCrashError({ message: `Windows did not read process ${id}'s command line: ${hex(line.status)}` })
  }
  const args = commandLineArguments(line.commandLine)
  if (!accepts(args)) {
    return yield* new WindowsCrashError({ message: `process ${id} is not ${what}: ${line.commandLine}` })
  }
  return {
    handle,
    args,
    ended: () => functions.kernel.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0
  }
})

/** What opening, checking, faulting and following a handler calls. */
export type HandlerFunctions = {
  readonly kernel: Pick<
    Functions["kernel"],
    | "CloseHandle"
    | "WaitForSingleObject"
    | "CreateRemoteThread"
    | "GetModuleHandleW"
    | "GetProcAddress"
    | "GetExitCodeProcess"
    | "GetLastError"
  >
  readonly nt: Pick<Functions["nt"], "NtOpenProcess" | "NtQueryInformationProcess">
  readonly getRawPointer: Functions["getRawPointer"]
}

/**
 * Opens process `id` through `functions`, until the scope closes, as the
 * Crashpad handler whose crash database is `database`, or fails without
 * acting on it: when it has ended, when Windows does not open it, or when
 * its command line, read on that handle, is not a Crashpad handler's with
 * that `--database`.
 */
export const openHandlerWith = Effect.fn("WindowsCrashes.openHandlerWith")(function*(
  functions: HandlerFunctions,
  id: number,
  database: string
) {
  const { kernel } = functions
  const { handle, args, ended } = yield* openChecked(
    functions,
    id,
    FAULT_RIGHTS,
    `the Crashpad handler of ${database}`,
    (read) => {
      const named = switchValue(read, "--database")
      return processType(read) === "crashpad-handler" && named !== undefined && samePath(named, database)
    }
  )
  const fault = (where: Fault) => faultIn(kernel, handle, id, where)
  return {
    id,
    monitored: hasSwitch(args, "--monitor-self"),
    fault,
    ended,
    exitCode: exitCodeOn(kernel, handle, id, ended)
  } satisfies Handler
})

/** `openHandlerWith` with Windows' own functions. */
export const openHandler = Effect.fn("WindowsCrashes.openHandler")(function*(id: number, database: string) {
  return yield* openHandlerWith(yield* windows(), id, database)
})

/**
 * Whether a process that ended with `exitCode` ended by a crash. A crash
 * ends it with a code whose high bit is set: the exception's own, as an
 * access violation's `0xC0000005`, or one of those Crashpad ends a crashed
 * process with, `0xFFFF7001` to `0xFFFF7003`. A process of the browser's
 * that exits, or that the browser ends, gives a small result code instead.
 */
export const endedByCrash = (exitCode: number) => (exitCode & 0x8000_0000) !== 0

/**
 * The code a process ended by the fast fail of the `int 0x29` instruction
 * exits with, `STATUS_STACK_BUFFER_OVERRUN`, whatever reason the instruction
 * gives: the control-flow guard's, as the `"fast fail"` fault's thread at
 * address 1 meets, and those of Chromium's own checks that end a process by
 * it. Windows Error Reporting takes such a crash, and no exception filter of
 * the process sees it. `RaiseFailFastException` ends a process with another
 * code, `0xC0000602`.
 */
export const FAST_FAIL_EXIT_CODE = 0xc000_0409

/**
 * A process of a launch's, open as one handle until the scope closes, so
 * that no other process takes its ID while a case counts what is written of
 * it, and its end, and how it ended, are read from that handle.
 */
interface Followed {
  readonly id: number
  /** Whether it has ended. */
  readonly ended: () => boolean
  /** The code it ended with; undefined while it runs. */
  readonly exitCode: Effect.Effect<number | undefined, WindowsCrashError>
}

/** What opening, checking and following a process of a launch's calls. */
export type FollowFunctions = {
  readonly kernel: Pick<Functions["kernel"], "CloseHandle" | "WaitForSingleObject" | "GetExitCodeProcess">
  readonly nt: Pick<Functions["nt"], "NtOpenProcess" | "NtQueryInformationProcess">
  readonly getRawPointer: Functions["getRawPointer"]
}

/**
 * Opens process `id` through `functions`, until the scope closes, as the
 * launch's of `userDataDir` (`isOfLaunch`) whose `--type` is `type`, or fails
 * without acting on it, as `openHandlerWith` does.
 */
export const followProcessWith = Effect.fn("WindowsCrashes.followProcessWith")(function*(
  functions: FollowFunctions,
  id: number,
  userDataDir: string,
  type: string
) {
  const { handle, ended } = yield* openChecked(
    functions,
    id,
    SYNCHRONIZE | PROCESS_QUERY_INFORMATION,
    `a --type=${type} process of the launch of ${userDataDir}`,
    (args) => processType(args) === type && isOfLaunch(args, userDataDir)
  )
  return { id, ended, exitCode: exitCodeOn(functions.kernel, handle, id, ended) } satisfies Followed
})

/** The code process `id`, open as `handle`, ended with; undefined while it runs. */
const exitCodeOn = (
  kernel: Pick<Functions["kernel"], "GetExitCodeProcess">,
  handle: bigint,
  id: number,
  ended: () => boolean
) =>
  Effect.gen(function*() {
    if (!ended()) return undefined
    const code = Buffer.alloc(4)
    if (kernel.GetExitCodeProcess(handle, code) === 0) {
      return yield* new WindowsCrashError({ message: `Windows did not read process ${id}'s exit code` })
    }
    return code.readUInt32LE(0)
  })

/** `followProcessWith` with Windows' own functions. */
export const followProcess = Effect.fn("WindowsCrashes.followProcess")(function*(
  id: number,
  userDataDir: string,
  type: string
) {
  return yield* followProcessWith(yield* windows(), id, userDataDir, type)
})

/**
 * A process of a launch's, open as one handle until the scope closes, with
 * the rights to start threads in it: the case sets its error mode as its own
 * code would, reads it back, crashes it, and follows it to its end, all on
 * that handle, so that no process that takes its ID is acted on.
 */
export interface Faultable extends Followed {
  /**
   * Runs `SetErrorMode(mode)` on a thread of its own in the process, as a
   * call of the process's would, and waits for that thread to end.
   */
  readonly setErrorMode: (mode: number) => Effect.Effect<void, WindowsCrashError | ProcessEnded>
  /** Its error mode, as `GetErrorMode` would give it there. */
  readonly errorMode: Effect.Effect<number, WindowsCrashError | ProcessEnded>
  /** Starts a thread in it that crashes it as `fault` says. */
  readonly fault: (fault: Fault) => Effect.Effect<void, WindowsCrashError | ProcessEnded>
}

/** What opening, checking, faulting and following a process of a launch's calls. */
export type FaultFunctions = {
  readonly kernel: ThreadFunctions & Pick<Functions["kernel"], "GetExitCodeProcess">
  readonly nt: Pick<Functions["nt"], "NtOpenProcess" | "NtQueryInformationProcess">
  readonly getRawPointer: Functions["getRawPointer"]
}

/** How long, in milliseconds, a thread that sets a process's error mode may take to end. */
const SET_ERROR_MODE_BOUND = 10_000

/**
 * Opens process `id` through `functions`, until the scope closes, as the
 * launch's of `userDataDir` (`isOfLaunch`) whose `--type` is `type` and, when
 * `subType` names one, whose `--utility-sub-type` is `subType`, or fails
 * without acting on it, as `openHandlerWith` does.
 */
export const openToFaultWith = Effect.fn("WindowsCrashes.openToFaultWith")(function*(
  functions: FaultFunctions,
  id: number,
  userDataDir: string,
  type: string,
  subType?: string
) {
  const { kernel, nt } = functions
  const named = subType === undefined ? `--type=${type}` : `--type=${type} --utility-sub-type=${subType}`
  const { handle, ended } = yield* openChecked(
    functions,
    id,
    FAULT_RIGHTS,
    `a ${named} process of the launch of ${userDataDir}`,
    (args) =>
      processType(args) === type && isOfLaunch(args, userDataDir) &&
      (subType === undefined || switchValue(args, "--utility-sub-type") === subType)
  )
  const setErrorMode = Effect.fn("WindowsCrashes.setErrorMode")(function*(mode: number) {
    const start = exported(kernel, "kernel32.dll", "SetErrorMode")
    if (start === 0n) return yield* new WindowsCrashError({ message: "kernel32.dll has no SetErrorMode here" })
    const thread = yield* startThread(kernel, handle, id, start, BigInt(mode))
    const waited = kernel.WaitForSingleObject(thread, SET_ERROR_MODE_BOUND)
    kernel.CloseHandle(thread)
    if (waited !== WAIT_OBJECT_0) {
      return yield* new WindowsCrashError({
        message: `the thread that set process ${id}'s error mode did not end: ${hex(waited)}`
      })
    }
    return yield* Effect.void
  })
  const errorMode = Effect.suspend(() => {
    const mode = errorModeOn(nt, handle)
    if (mode._tag === "Read") return Effect.succeed(mode.errorMode)
    return Effect.fail(
      endingOn(kernel, handle, mode.status)
        ? new ProcessEnded({ message: `process ${id} has ended` })
        : new WindowsCrashError({ message: `Windows did not read process ${id}'s error mode: ${hex(mode.status)}` })
    )
  })
  return {
    id,
    ended,
    exitCode: exitCodeOn(kernel, handle, id, ended),
    setErrorMode,
    errorMode,
    fault: (fault: Fault) => faultIn(kernel, handle, id, fault)
  } satisfies Faultable
})

/** `openToFaultWith` with Windows' own functions. */
export const openToFault = Effect.fn("WindowsCrashes.openToFault")(function*(
  id: number,
  userDataDir: string,
  type: string,
  subType?: string
) {
  return yield* openToFaultWith(yield* windows(), id, userDataDir, type, subType)
})

/**
 * A process a case has set the error mode of, read it back from, and started
 * a fast fail in: the mode it read, whether the process has ended, and the
 * code it ended with.
 */
export interface FastFailStarted {
  readonly errorMode: number
  readonly ended: () => boolean
  readonly exitCode: Effect.Effect<number | undefined, WindowsCrashError>
}

/**
 * What `crashFirstOf` found: every mode it read, of every process it started
 * a fast fail in, in the order read, those passed over among them; and the
 * first such process that ended by a crash, with its mode and exit code, or
 * none when each ended by itself.
 */
export interface FirstCrash {
  readonly modes: ReadonlyArray<number>
  readonly crashed: Option.Option<{ readonly errorMode: number; readonly exitCode: number | undefined }>
}

/**
 * Tries `candidates`, processes of one type, in turn with `start`, which
 * sets a process's error mode, reads it back and starts its fast fail, until
 * one ends by a crash. The browser ends some processes of a type by itself,
 * as a spare renderer, so a process passed over is one that `start` gives
 * none for, as it had ended before its fast fail started, or one that ends
 * after it with no crash's exit code, having ended by itself first. Every
 * mode read is kept, a passed-over process's among them, so that a mode
 * without the flag is never dropped with the process. Each end is waited for
 * up to `bound`; a process still running then fails it, and so does an error
 * of `start`.
 */
export const crashFirstOf = <C, E, R>(
  candidates: ReadonlyArray<C>,
  start: (candidate: C, index: number) => Effect.Effect<Option.Option<FastFailStarted>, E, R>,
  bound: Duration.Input
): Effect.Effect<FirstCrash, E | WindowsCrashError, R> =>
  Effect.gen(function*() {
    const modes: Array<number> = []
    for (const [index, candidate] of candidates.entries()) {
      const started = yield* start(candidate, index)
      if (Option.isNone(started)) continue
      const { errorMode, ended, exitCode } = started.value
      modes.push(errorMode)
      const done = yield* Effect.sync(ended).pipe(
        Effect.repeat({ until: (over) => over, schedule: Schedule.spaced("100 millis") }),
        Effect.timeoutOption(bound)
      )
      if (Option.isNone(done)) {
        return yield* new WindowsCrashError({
          message: `process ${index + 1} of ${candidates.length} had not ended after its fast fail started`
        })
      }
      const code = yield* exitCode
      if (code !== undefined && !endedByCrash(code)) continue
      return { modes, crashed: Option.some({ errorMode, exitCode: code }) } satisfies FirstCrash
    }
    return { modes, crashed: Option.none() } satisfies FirstCrash
  })

/**
 * Runs `effect` with this process's error mode set to `mode`, then sets it
 * back, so that a browser started in it inherits `mode`, as one started by
 * a program with that mode does. The error mode is the whole process's, and
 * the parity project runs each file in a process of its own.
 */
export const withErrorMode = <A, E, R>(mode: number, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(windows(), ({ kernel }) =>
    Effect.acquireUseRelease(
      Effect.sync(() => kernel.SetErrorMode(mode)),
      () => effect,
      (previous) => Effect.sync(() => kernel.SetErrorMode(previous))
    ))

/**
 * The names among `names`, files of a `LocalDumps` folder, that Windows Error
 * Reporting saved of a process of `executable` whose ID is among `ids`:
 * `<executable>.<id>.dmp`, compared without case. A dump of any other
 * program, or of another process of the same program, is left out.
 */
export const werDumpsOf = (names: ReadonlyArray<string>, executable: string, ids: ReadonlySet<number>) =>
  names.filter((name) => {
    const dump = /^(.+)\.(\d+)\.dmp$/i.exec(win32.basename(name))
    return dump !== null && dump[1]!.toLowerCase() === executable.toLowerCase() && ids.has(Number(dump[2]))
  })

/** What one `LocalDumps` key of Windows Error Reporting says: whether it exists, and its `DumpFolder`. */
export interface LocalDumpsKey {
  readonly exists: boolean
  readonly dumpFolder: string | undefined
}

/**
 * The folders Windows Error Reporting may save a dump of chrome.exe in, by
 * its `LocalDumps` key for chrome.exe and its global one: each existing
 * key's `DumpFolder`, and its default, `%LOCALAPPDATA%\CrashDumps`, where an
 * existing key names none. Where neither key exists, it saves none, and
 * this gives none.
 */
export const dumpFolders = (keys: ReadonlyArray<LocalDumpsKey>, localAppData: string) => {
  const existing = keys.filter((key) => key.exists)
  const named = existing.flatMap((key) => key.dumpFolder === undefined ? [] : [key.dumpFolder])
  const folders = existing.some((key) => key.dumpFolder === undefined)
    ? [...named, win32.join(localAppData, "CrashDumps")]
    : named
  return [...new Set(folders)]
}

const localDumps = "SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting\\LocalDumps"

/** Reads the `LocalDumps` key at `path` under `HKEY_LOCAL_MACHINE`. */
const readLocalDumpsKey = Effect.fn("WindowsCrashes.readLocalDumpsKey")(function*(path: string) {
  const { registry } = yield* windows()
  const opened = Buffer.alloc(8)
  const openStatus = registry.RegOpenKeyExW(HKEY_LOCAL_MACHINE, wide(path), 0, KEY_QUERY_VALUE, opened)
  if (openStatus === ERROR_FILE_NOT_FOUND) return { exists: false, dumpFolder: undefined } satisfies LocalDumpsKey
  if (openStatus !== ERROR_SUCCESS) {
    return yield* new WindowsCrashError({ message: `Windows did not open HKLM\\${path}: error ${openStatus}` })
  }
  const key = opened.readBigUInt64LE(0)
  const data = Buffer.alloc(65_536)
  const size = Buffer.alloc(4)
  size.writeUInt32LE(data.length, 0)
  const valueStatus = registry.RegGetValueW(key, 0n, wide("DumpFolder"), RRF_RT_REG_SZ, 0n, data, size)
  registry.RegCloseKey(key)
  if (valueStatus === ERROR_FILE_NOT_FOUND) return { exists: true, dumpFolder: undefined } satisfies LocalDumpsKey
  if (valueStatus !== ERROR_SUCCESS) {
    return yield* new WindowsCrashError({
      message: `Windows did not read HKLM\\${path}'s DumpFolder: error ${valueStatus}`
    })
  }
  // The size counts the closing null character.
  const dumpFolder = data.toString("utf16le", 0, Math.max(0, size.readUInt32LE(0) - 2))
  return { exists: true, dumpFolder } satisfies LocalDumpsKey
})

/** The folders Windows Error Reporting may save a dump of chrome.exe in on this machine (`dumpFolders`). */
export const localDumpFolders = Effect.fn("WindowsCrashes.localDumpFolders")(function*() {
  const keys = yield* Effect.forEach([`${localDumps}\\chrome.exe`, localDumps], readLocalDumpsKey)
  const localAppData = process.env["LOCALAPPDATA"]
  if (localAppData === undefined) {
    return yield* new WindowsCrashError({ message: "LOCALAPPDATA is not set, so the default dump folder is unknown" })
  }
  return dumpFolders(keys, localAppData)
})
