// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the crash dump cases read and do on Windows, through `node:ffi`: the
 * processes running, each one's command line and error mode, a fault started
 * in one of them, the error mode a browser is started with, and the folders
 * Windows Error Reporting keeps dumps in.
 */
import { NodeFfi } from "@xrio-dev/engine"
import { Effect, Schema } from "effect"
import { win32 } from "node:path"
import { openProcess, STATUS_INVALID_CID } from "./Launch.ts"

/** Windows refused or failed a call the crash dump cases make. */
export class WindowsCrashError extends Schema.TaggedError<WindowsCrashError>()("WindowsCrashError", {
  message: Schema.String
}) {}

// What `node:ffi` takes for the functions below, in their C order, by the
// library that holds them. A handle or an address is a pointer, which it
// gives and takes as a bigint.
const kernelSignatures = {
  CreateToolhelp32Snapshot: { arguments: ["uint32", "uint32"], return: "pointer" },
  Process32FirstW: { arguments: ["pointer", "buffer"], return: "int32" },
  Process32NextW: { arguments: ["pointer", "buffer"], return: "int32" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  GetErrorMode: { arguments: [], return: "uint32" },
  SetErrorMode: { arguments: ["uint32"], return: "uint32" },
  GetModuleHandleW: { arguments: ["buffer"], return: "pointer" },
  GetProcAddress: { arguments: ["pointer", "buffer"], return: "pointer" },
  CreateRemoteThread: {
    arguments: ["pointer", "pointer", "uint64", "pointer", "pointer", "uint32", "pointer"],
    return: "pointer"
  }
} as const
const ntSignatures = {
  NtOpenProcess: { arguments: ["buffer", "uint32", "buffer", "buffer"], return: "uint32" },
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
interface Functions {
  /** From `kernel32.dll`. */
  readonly kernel: {
    readonly CreateToolhelp32Snapshot: (flags: number, process: number) => bigint
    readonly Process32FirstW: (snapshot: bigint, entry: Buffer) => number
    readonly Process32NextW: (snapshot: bigint, entry: Buffer) => number
    readonly CloseHandle: (handle: bigint) => number
    readonly GetErrorMode: () => number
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

let functions: Functions | undefined

/** The functions above, opened once; a Node without `node:ffi` fails the case that asks. */
const windows = Effect.fn("WindowsCrashes.windows")(function*() {
  if (functions === undefined) {
    const module = NodeFfi.load()
    if (!isFfi(module)) {
      return yield* new WindowsCrashError({ message: `Node ${process.version} has no node:ffi to read processes with` })
    }
    functions = {
      kernel: module.dlopen("kernel32.dll", kernelSignatures).functions,
      nt: module.dlopen("ntdll.dll", ntSignatures).functions,
      registry: module.dlopen("advapi32.dll", registrySignatures).functions,
      getRawPointer: module.getRawPointer
    }
  }
  return functions
})

// From the Windows SDK's `winbase.h`, `winnt.h`, `tlhelp32.h`, `winternl.h`,
// `winreg.h` and `winerror.h`.
/** The error mode flag that keeps Windows Error Reporting from a crashed process: no dialog, and no dump. */
export const SEM_NOGPFAULTERRORBOX = 0x2
/** The error mode flag the kernel keeps inverted, which `GetErrorMode` turns back. */
const SEM_FAILCRITICALERRORS = 0x1
const TH32CS_SNAPPROCESS = 0x2
const INVALID_HANDLE_VALUE = 0xffff_ffff_ffff_ffffn
/** The rights a process's command line and error mode are read with. */
const PROCESS_QUERY_INFORMATION = 0x400
/** The rights `CreateRemoteThread` asks of the process a thread is started in. */
const PROCESS_CREATE_THREAD_RIGHTS = 0x2 | 0x8 | 0x10 | 0x20 | PROCESS_QUERY_INFORMATION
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
const PROCESS_ENTRY_SIZE = 568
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
 * reused out of the tree.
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
export const processes = Effect.fn("WindowsCrashes.processes")(function*() {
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

/** What a process of the browser's is, by its command line: its `--type`, or `browser` for the one without. */
export const processType = (commandLine: string) =>
  /(?:^|\s)--type=([\w-]+)(?=\s|$)/.exec(commandLine)?.[1] ?? "browser"

/** Whether `commandLine` holds `name` as a whole argument, as `--monitor-self` and not `--monitor-self-annotation=`. */
export const hasSwitch = (commandLine: string, name: string) =>
  commandLine.split(/\s+/).some((argument) => argument === name)

/** A process of the browser's, read: its command line and its error mode, as `GetErrorMode` would give it there. */
export interface ReadProcess extends ListedProcess {
  readonly commandLine: string
  readonly errorMode: number
}

/**
 * Reads the command line and the error mode of `listed`, or gives undefined
 * when it has ended since it was listed, so that a process that ended in
 * between fails nothing.
 */
export const readProcess = Effect.fn("WindowsCrashes.readProcess")(function*(listed: ListedProcess) {
  const { kernel, nt, getRawPointer } = yield* windows()
  const opened = openProcess(nt, listed.id, PROCESS_QUERY_INFORMATION)
  if (opened._tag === "Unopened") {
    if (opened.status === STATUS_INVALID_CID) return undefined
    return yield* new WindowsCrashError({ message: `Windows did not open process ${listed.id}: ${hex(opened.status)}` })
  }
  return yield* Effect.gen(function*() {
    // A command line has at most 32,767 characters, after the string's 16 bytes.
    const line = Buffer.alloc(16 + 65_536)
    const lineStatus = nt.NtQueryInformationProcess(opened.handle, ProcessCommandLineInformation, line, line.length, 0n)
    const mode = Buffer.alloc(4)
    const modeStatus = nt.NtQueryInformationProcess(opened.handle, ProcessDefaultHardErrorMode, mode, mode.length, 0n)
    const commandLine = lineStatus === 0 ? unicodeString(line, getRawPointer(line)) : undefined
    if (commandLine === undefined || modeStatus !== 0) {
      return yield* new WindowsCrashError({
        message: `Windows did not read process ${listed.id}: command line ${hex(lineStatus)}, error mode ${
          hex(modeStatus)
        }`
      })
    }
    return { ...listed, commandLine, errorMode: mode.readUInt32LE(0) ^ SEM_FAILCRITICALERRORS } satisfies ReadProcess
  }).pipe(Effect.ensuring(Effect.sync(() => kernel.CloseHandle(opened.handle))))
})

/** `root`'s tree of `executable` (`treeOf`), each process read, without those that ended in between. */
export const readTree = Effect.fn("WindowsCrashes.readTree")(function*(root: number, executable: string) {
  const read = yield* Effect.forEach(treeOf(yield* processes(), root, executable), readProcess)
  return read.filter((process) => process !== undefined)
})

/**
 * Where a fault is started in a process: at ntdll's `DbgBreakPoint`, whose
 * breakpoint goes through the process's own exception filters, as a crash
 * does; or at address 1, a fault that, as measured, reached Windows Error
 * Reporting without Crashpad's handler's own filters seeing it.
 */
export type Fault = "through its filters" | "around its filters"

/**
 * Starts a thread in process `id` at the address `fault` names. ntdll is at
 * the same address in every process of a boot, so its `DbgBreakPoint` is
 * read here.
 */
export const startFault = Effect.fn("WindowsCrashes.startFault")(function*(id: number, fault: Fault) {
  const { kernel, nt } = yield* windows()
  const start = fault === "around its filters"
    ? 1n
    : kernel.GetProcAddress(kernel.GetModuleHandleW(wide("ntdll.dll")), Buffer.from("DbgBreakPoint\0", "latin1"))
  if (start === 0n) return yield* new WindowsCrashError({ message: "ntdll.dll has no DbgBreakPoint here" })
  const opened = openProcess(nt, id, PROCESS_CREATE_THREAD_RIGHTS)
  if (opened._tag === "Unopened") {
    return yield* new WindowsCrashError({ message: `Windows did not open process ${id}: ${hex(opened.status)}` })
  }
  const thread = kernel.CreateRemoteThread(opened.handle, 0n, 0n, start, 0n, 0, 0n)
  kernel.CloseHandle(opened.handle)
  if (thread === 0n) return yield* new WindowsCrashError({ message: `Windows started no thread in process ${id}` })
  return yield* Effect.sync(() => {
    kernel.CloseHandle(thread)
  })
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
