// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { addressOfBytes, type Endpoint } from "./Address.ts"

// The calls into the operating system that tell which processes hold a
// machine's TCP sockets, where no file lists them as Linux's `/proc` does.
// They are made through Node's own foreign function interface, `node:ffi`,
// which Node 26.1 added, so nothing compiled ships with the Engine. Every
// call is synchronous: it holds the event loop while it runs.

/**
 * A TCP socket as a process holds it: its two ends, each address written as
 * `canonicalAddress` writes it, and its state.
 */
export interface TcpSocket {
  readonly local: Endpoint
  readonly remote: Endpoint
  /** The state of the socket's end, numbered as BSD numbers them, as {@link TcpState} names them. */
  readonly state: number
}

/** The states of a TCP socket's end, numbered as BSD's `netinet/tcp_fsm.h` numbers them. */
export const TcpState = {
  /** Closed: for a connection's end, the other end reset it; the system keeps its ends but not their family. */
  closed: 0,
  listen: 1,
  synSent: 2,
  synReceived: 3,
  established: 4,
  /** The other end has closed the connection, and this one not yet. */
  closeWait: 5,
  /** This end has closed, and waits for the other end to acknowledge it. */
  finWait1: 6,
  closing: 7,
  lastAck: 8,
  /** This end has closed, the other end has acknowledged it, and has not yet closed its own. */
  finWait2: 9,
  /**
   * Both ends have closed, and this one waits before its ends are freed; a
   * new connection may take over those ends meanwhile.
   */
  timeWait: 10
} as const

/**
 * Which process a process id names at one moment: its user, and when it
 * started, which tells it from a later process given the same id.
 */
export interface ProcessIdentity {
  /** The process's effective user, by its number, the one `processesOf` lists it by. */
  readonly user: number
  /** When it started, in microseconds since the epoch. */
  readonly started: number
}

/** The TCP sockets a process holds, as `Libproc.tcpSocketsOf` reads them. */
export interface HeldSockets {
  readonly sockets: ReadonlyArray<TcpSocket>
  /**
   * Whether the record of every socket the process held when its
   * descriptors were listed was read whole. A socket closed between the list
   * and its record's read gives a record cut short, or none, and so does a
   * read the system cuts short, so that a socket the process still holds may
   * be missing from `sockets`.
   */
  readonly whole: boolean
}

/** On macOS, the calls of `libproc`, the system's interface to its processes, that list a user's sockets. */
export interface Libproc {
  /**
   * The ids of the processes the system lists as `user`'s, or undefined when
   * the system does not answer.
   */
  readonly processesOf: (user: number) => ReadonlyArray<number> | undefined
  /**
   * The TCP sockets on IPv4 or IPv6 that the process `pid` holds, or
   * undefined when the system does not answer for it: when it has ended, or
   * when it is another user's, since the system answers only for the
   * caller's own user's processes, unless the caller is the superuser.
   */
  readonly tcpSocketsOf: (pid: number) => HeldSockets | undefined
  /**
   * The process that `pid` names now, or undefined when none does or the
   * system does not answer for it, which, as for `tcpSocketsOf`, it does
   * only for the caller's own user's processes, unless the caller is the
   * superuser.
   */
  readonly processOf: (pid: number) => ProcessIdentity | undefined
}

/** On Windows, the states of a TCP connection's end, numbered as the SDK's `MIB_TCP_STATE` numbers them. */
export const WindowsTcpState = {
  closed: 1,
  listen: 2,
  synSent: 3,
  synReceived: 4,
  established: 5,
  /** This end has closed, and waits for the other end to acknowledge it. */
  finWait1: 6,
  /** This end has closed, the other end has acknowledged it, and has not yet closed its own. */
  finWait2: 7,
  /** The other end has closed the connection, and this one not yet. */
  closeWait: 8,
  closing: 9,
  lastAck: 10,
  timeWait: 11,
  deleteTcb: 12
} as const

/**
 * On Windows, a TCP connection's end as the system's TCP table lists it: its
 * two ends, each address written as `canonicalAddress` writes it, its state,
 * and the process that made the socket.
 */
export interface TcpTableRow {
  readonly local: Endpoint
  readonly remote: Endpoint
  /** Its state, as {@link WindowsTcpState} names them. */
  readonly state: number
  /**
   * The id of the process that made the socket, 0 for an end no process
   * holds, as one in TIME_WAIT. The table goes on naming that process once
   * it has handed the socket to another and ended, so the id may since name
   * a process started later.
   */
  readonly pid: number
  /** When the socket was made, as a FILETIME: in 100-nanosecond units since 1601, UTC; 0 for an end no process holds. */
  readonly made: bigint
}

/** On Windows, the account a process runs as, and when it started. */
export interface ProcessAccount {
  /** The account's security identifier, written as Windows writes it, as `S-1-5-21-...`. */
  readonly account: string
  /** When the process started, as a FILETIME. */
  readonly started: bigint
}

/** On Windows, the calls of the IP Helper, process and security interfaces that tell who made a TCP socket. */
export interface WindowsCalls {
  /** The TCP table's connections, of IPv4 or of IPv6, or undefined when the system does not answer. */
  readonly connectionsOf: (family: "IPv4" | "IPv6") => ReadonlyArray<TcpTableRow> | undefined
  /**
   * The account that the process `pid` runs as, and when it started; or
   * undefined when no process has that id, or its records are closed to
   * this process.
   */
  readonly accountOf: (pid: number) => ProcessAccount | undefined
  /** The account this process runs as. */
  readonly ownAccount: string
}

/**
 * The calls could not be made ready: the system's library could not be
 * opened, or a call made while they are made ready failed or threw, such
 * as the read of the account this process runs as on Windows.
 */
export class SocketCallsUnavailable extends Schema.TaggedError<SocketCallsUnavailable>()("SocketCallsUnavailable", {
  reason: Schema.String
}) {}

/**
 * This Node has no `node:ffi`, through which the calls are made: Node 26.1
 * added it, and of that line the packages take 26.12.1 or later. Without the
 * calls the Engine cannot tell which user a connection to a Session's port
 * comes from, so on the systems that need them it does not start.
 */
export class NodeWithoutFfi extends Schema.TaggedError<NodeWithoutFfi>()("NodeWithoutFfi", {
  /** The system that needs the calls, as its users name it. */
  system: Schema.String,
  /** This Node's version, as `process.version` gives it. */
  version: Schema.String
}) {
  override get message() {
    return `On ${this.system}, the Engine needs Node 26.12.1 or later, and this is Node ${this.version}: it learns ` +
      "which user each connection to a Session's port comes from through Node's node:ffi, which this Node does " +
      "not have, so that another user of the machine cannot use a Session's proxy"
  }
}

// What `node:ffi` takes for the libproc functions below, in their C order.
const libprocSignatures = {
  proc_listpids: { arguments: ["uint32", "uint32", "buffer", "int32"], return: "int32" },
  proc_pidinfo: { arguments: ["int32", "int32", "uint64", "buffer", "int32"], return: "int32" },
  proc_pidfdinfo: { arguments: ["int32", "int32", "int32", "buffer", "int32"], return: "int32" }
} as const

/** The libproc functions, as `node:ffi` calls them by {@link libprocSignatures}. */
interface LibprocFunctions {
  readonly proc_listpids: (type: number, typeInformation: number, buffer: Buffer, size: number) => number
  readonly proc_pidinfo: (pid: number, flavor: number, argument: bigint, buffer: Buffer, size: number) => number
  readonly proc_pidfdinfo: (pid: number, fd: number, flavor: number, buffer: Buffer, size: number) => number
}

// What `node:ffi` takes for the Windows functions below, in their C order,
// by the library that holds them. A handle is a pointer, which it gives and
// takes as a bigint.
const ipHelperSignatures = {
  GetExtendedTcpTable: { arguments: ["buffer", "buffer", "int32", "uint32", "int32", "uint32"], return: "uint32" }
} as const
const kernelSignatures = {
  OpenProcess: { arguments: ["uint32", "int32", "uint32"], return: "pointer" },
  CloseHandle: { arguments: ["pointer"], return: "int32" },
  GetCurrentProcess: { arguments: [], return: "pointer" },
  GetProcessTimes: { arguments: ["pointer", "buffer", "buffer", "buffer", "buffer"], return: "int32" }
} as const
const securitySignatures = {
  OpenProcessToken: { arguments: ["pointer", "uint32", "buffer"], return: "int32" },
  GetTokenInformation: { arguments: ["pointer", "int32", "buffer", "uint32", "buffer"], return: "int32" }
} as const

// The Windows functions, as `node:ffi` calls them by the signatures above.

/** The function of the IP Helper library, `iphlpapi.dll`, that reads a TCP table. */
interface IpHelperFunctions {
  readonly GetExtendedTcpTable: (
    table: Buffer,
    size: Buffer,
    order: number,
    family: number,
    tableClass: number,
    reserved: number
  ) => number
}
/** The functions of `kernel32.dll` that open a process, this one among them, read when it started, and close a handle. */
interface KernelFunctions {
  readonly OpenProcess: (access: number, inherit: number, pid: number) => bigint
  readonly CloseHandle: (handle: bigint) => number
  readonly GetCurrentProcess: () => bigint
  readonly GetProcessTimes: (process: bigint, created: Buffer, exited: Buffer, kernel: Buffer, user: Buffer) => number
}
/** The functions of `advapi32.dll` that read the account a process runs as. */
interface SecurityFunctions {
  readonly OpenProcessToken: (process: bigint, access: number, token: Buffer) => number
  readonly GetTokenInformation: (
    token: bigint,
    informationClass: number,
    information: Buffer,
    size: number,
    returned: Buffer
  ) => number
}

/**
 * The part of `node:ffi` used here. Node 24, the oldest Node the packages
 * take, has no such module, so its types, which the packages compile
 * against, declare none.
 */
interface Ffi {
  readonly dlopen: {
    (path: string, signatures: typeof libprocSignatures): { readonly functions: LibprocFunctions }
    (path: string, signatures: typeof ipHelperSignatures): { readonly functions: IpHelperFunctions }
    (path: string, signatures: typeof kernelSignatures): { readonly functions: KernelFunctions }
    (path: string, signatures: typeof securitySignatures): { readonly functions: SecurityFunctions }
  }
  /** The address of a buffer's first byte, which does not move while the buffer lives. */
  readonly getRawPointer: (buffer: Buffer) => bigint
}

const isFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && "dlopen" in module && typeof module.dlopen === "function" &&
  "getRawPointer" in module && typeof module.getRawPointer === "function"

/** Whether a warning Node emits is the one it gives, once a process, as `node:ffi` first loads. */
const isFfiWarning = (warning: string | Error, rest: ReadonlyArray<unknown>) => {
  const [options] = rest
  const type = typeof options === "string"
    ? options
    : typeof options === "object" && options !== null && "type" in options
    ? options.type
    : warning instanceof Error
    ? warning.name
    : undefined
  return type === "ExperimentalWarning" && (warning instanceof Error ? warning.message : warning).startsWith("FFI ")
}

/**
 * Loads `node:ffi` without the warning Node prints as it first loads it,
 * that the module is experimental: the warning is for the code that calls
 * it, which here keeps to the calls its tests run on each system, and a user
 * of the Engine can do nothing about it. Node emits it while the module
 * loads, through `process.emitWarning`, so only that warning, and only while
 * this loads, is held back; and since Node gives it once a process, no later
 * load prints it either.
 */
const loadFfi = () => {
  // Put back as it was, the very function, once the module has loaded.
  const own = Object.getOwnPropertyDescriptor(process, "emitWarning")
  const emitWarning = process.emitWarning.bind(process)
  const withoutFfiWarning: typeof process.emitWarning = (warning: string | Error, ...rest: Array<unknown>) => {
    if (!isFfiWarning(warning, rest)) Reflect.apply(emitWarning, process, [warning, ...rest])
  }
  process.emitWarning = withoutFfiWarning
  try {
    return process.getBuiltinModule("node:ffi")
  } finally {
    if (own === undefined) Reflect.deleteProperty(process, "emitWarning")
    else Object.defineProperty(process, "emitWarning", own)
  }
}

/** `node:ffi`, where this Node has it. */
const ffi = Effect.suspend(() => {
  const module = loadFfi()
  return isFfi(module)
    ? Effect.succeed(module)
    : Effect.fail(
      new NodeWithoutFfi({
        system: process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : process.platform,
        version: process.version
      })
    )
})

// From xnu's `bsd/sys/proc_info.h` and `libproc.h`.
const PROC_UID_ONLY = 4
const PROC_PIDLISTFDS = 1
const PROC_PIDTBSDINFO = 3
const PROC_PIDFDSOCKETINFO = 3
const PROX_FDTYPE_SOCKET = 2
const SOCKINFO_TCP = 2
const INI_IPV4 = 0x1
const INI_IPV6 = 0x2
// A `proc_fdinfo` is a descriptor's number, then its kind.
const FDINFO_SIZE = 8
// A `socket_fdinfo` starts with a `proc_fileinfo` of 24 bytes, then its
// `socket_info`, in which the kind of socket is at 232 and its protocol's
// record at 240. For TCP that record is a `tcp_sockinfo`: an `in_sockinfo`,
// with the other end's port at 0 and this end's at 4, each in the first two
// bytes of an int in network order, the address family flags at 24, and the
// other end's address at 32 and this end's at 48, each sixteen bytes, an IPv4
// address in the last four; then, at 80, the end's state.
const SOCKET_FDINFO_SIZE = 792
const SOCKET_KIND = 24 + 232
const PROTOCOL = 24 + 240
const REMOTE_PORT = PROTOCOL
const LOCAL_PORT = PROTOCOL + 4
const ADDRESS_FAMILIES = PROTOCOL + 24
const REMOTE_ADDRESS = PROTOCOL + 32
const LOCAL_ADDRESS = PROTOCOL + 48
const TCP_STATE = PROTOCOL + 80
// A `proc_bsdinfo` holds the process's effective user at 20, and when it
// started at 120, in seconds and then microseconds, each in eight bytes.
const BSDINFO_SIZE = 136
const PROCESS_USER = 20
const STARTED_SECONDS = 120
const STARTED_MICROSECONDS = 128

/** An end's sixteen bytes: an IPv6 address, or an IPv4 one in the last four. */
const addressBytesAt = (record: DataView, at: number) => new Uint8Array(record.buffer, record.byteOffset + at, 16)

/** Whether an end's bytes hold IPv4's four bytes after twelve zeros, as the system writes an IPv4 end. */
const holdsIpv4 = (bytes: Uint8Array) => bytes.subarray(0, 12).every((byte) => byte === 0)

const viewOf = (record: Uint8Array) => new DataView(record.buffer, record.byteOffset, record.byteLength)

/**
 * The TCP socket a `socket_fdinfo` record describes, as
 * `proc_pidfdinfo` writes it with PROC_PIDFDSOCKETINFO; undefined for a
 * record of another kind of socket, or shorter than the record. The record
 * names its ends' family, IPv4 or IPv6, but for a connection the other end
 * has reset: the system then clears the family and keeps the ends, so the
 * family is read from them, IPv4 where both hold twelve zeros before their
 * last four bytes. Of an IPv6 end of that form, `::1` among them, such a
 * record reads as IPv4, which matters only for a reset connection's ends.
 */
export const parseSocket = (record: Uint8Array): TcpSocket | undefined => {
  if (record.byteLength < SOCKET_FDINFO_SIZE) return undefined
  const view = viewOf(record)
  if (view.getInt32(SOCKET_KIND, true) !== SOCKINFO_TCP) return undefined
  const families = view.getUint8(ADDRESS_FAMILIES)
  const local = addressBytesAt(view, LOCAL_ADDRESS)
  const remote = addressBytesAt(view, REMOTE_ADDRESS)
  const ipv4 = (families & INI_IPV4) !== 0 ||
    ((families & INI_IPV6) === 0 && holdsIpv4(local) && holdsIpv4(remote))
  const addressOf = (bytes: Uint8Array) => addressOfBytes(ipv4 ? bytes.subarray(12) : bytes)
  return {
    local: { host: addressOf(local), port: view.getUint16(LOCAL_PORT) },
    remote: { host: addressOf(remote), port: view.getUint16(REMOTE_PORT) },
    state: view.getInt32(TCP_STATE, true)
  }
}

/**
 * The process a `proc_bsdinfo` record describes, as `proc_pidinfo` writes it
 * with PROC_PIDTBSDINFO; undefined for a record shorter than that.
 */
export const parseProcess = (record: Uint8Array): ProcessIdentity | undefined => {
  if (record.byteLength < BSDINFO_SIZE) return undefined
  const view = viewOf(record)
  const started = view.getBigUint64(STARTED_SECONDS, true) * 1_000_000n + view.getBigUint64(STARTED_MICROSECONDS, true)
  return { user: view.getUint32(PROCESS_USER, true), started: Number(started) }
}

/**
 * A call made while the calls are made ready, whose throw fails with
 * {@link SocketCallsUnavailable}, saying that `what` failed and why.
 */
const starting = <A>(what: string, call: () => A) =>
  Effect.try({
    try: call,
    catch: (cause) => new SocketCallsUnavailable({ reason: `${what}: ${String(cause)}` })
  })

/** The functions `open` opens from the library at `path`. */
const opened = <A>(path: string, open: () => { readonly functions: A }) =>
  starting(`${path} could not be opened`, () => open().functions)

/**
 * Opens libproc at `path`, `/usr/lib/libproc.dylib` by default, for the
 * calls of {@link Libproc}. The records it reads are laid out as xnu
 * declares them, which the tests check on macOS.
 */
export const libproc = Effect.fn("SocketCalls.libproc")(function*(path: string = "/usr/lib/libproc.dylib") {
  const { dlopen } = yield* ffi
  const functions = yield* opened(path, () => dlopen(path, libprocSignatures))
  // Buffers reused by every call, grown when a list fills one: the calls are
  // synchronous, so no two use one at once.
  let processes = Buffer.alloc(4 * 4096)
  let descriptors = Buffer.alloc(FDINFO_SIZE * 1024)
  const socket = Buffer.alloc(SOCKET_FDINFO_SIZE)
  const bsdinfo = Buffer.alloc(BSDINFO_SIZE)

  const processesOf = (user: number): ReadonlyArray<number> | undefined => {
    // A list that fills the buffer may have been cut short.
    for (;;) {
      const bytes = functions.proc_listpids(PROC_UID_ONLY, user, processes, processes.length)
      if (bytes < 0) return undefined
      if (bytes < processes.length) {
        const pids: Array<number> = []
        for (let at = 0; at + 4 <= bytes; at += 4) {
          const pid = processes.readInt32LE(at)
          if (pid > 0) pids.push(pid)
        }
        return pids
      }
      processes = Buffer.alloc(processes.length * 2)
    }
  }

  const tcpSocketsOf = (pid: number): HeldSockets | undefined => {
    let bytes: number
    for (;;) {
      bytes = functions.proc_pidinfo(pid, PROC_PIDLISTFDS, 0n, descriptors, descriptors.length)
      if (bytes <= 0) return undefined
      if (bytes < descriptors.length) break
      descriptors = Buffer.alloc(descriptors.length * 2)
    }
    const sockets: Array<TcpSocket> = []
    let whole = true
    for (let at = 0; at + FDINFO_SIZE <= bytes; at += FDINFO_SIZE) {
      if (descriptors.readUInt32LE(at + 4) !== PROX_FDTYPE_SOCKET) continue
      const fd = descriptors.readInt32LE(at)
      // A descriptor closed since the list was read gives less, or nothing.
      // Any other socket's record is taken to come whole, whatever its kind,
      // which the macOS case that reads this process's sockets checks.
      const read = functions.proc_pidfdinfo(pid, fd, PROC_PIDFDSOCKETINFO, socket, SOCKET_FDINFO_SIZE)
      if (read < SOCKET_FDINFO_SIZE) whole = false
      const found = parseSocket(socket.subarray(0, Math.max(read, 0)))
      if (found !== undefined) sockets.push(found)
    }
    return { sockets, whole }
  }

  const processOf = (pid: number): ProcessIdentity | undefined => {
    const read = functions.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0n, bsdinfo, BSDINFO_SIZE)
    return parseProcess(bsdinfo.subarray(0, Math.max(read, 0)))
  }

  const calls: Libproc = { processesOf, tcpSocketsOf, processOf }
  return calls
})

// From the Windows SDK's `iprtrmib.h`, `tcpmib.h`, `winnt.h` and `winerror.h`.
const AF_INET = 2
const AF_INET6 = 23
const TCP_TABLE_OWNER_MODULE_CONNECTIONS = 7
const NO_ERROR = 0
const ERROR_INSUFFICIENT_BUFFER = 122
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TOKEN_QUERY = 0x0008
const TOKEN_USER = 1
// A table is a count of rows, then the rows, from the eighth byte, since a
// row holds eight-byte fields. An IPv4 row, a MIB_TCPROW_OWNER_MODULE, holds
// its state at 0, this end's address at 4 and port at 8,
// the other end's at 12 and 16, the owning process at 20 and when the socket
// was made at 24; each address in network order, each port in the first two
// bytes of an int, in network order. An IPv6 row, a MIB_TCP6ROW_OWNER_MODULE,
// holds this end's address at 0 and port at 20, the other end's at 24 and
// 44, its state at 48, the owning process at 52 and when the socket was made
// at 56. Each row ends with the owning module's information, which is not
// read.
const TABLE_ROWS = 8
const rowLayouts = {
  IPv4: { size: 160, addressLength: 4, local: [4, 8], remote: [12, 16], state: 0, pid: 20, made: 24 },
  IPv6: { size: 192, addressLength: 16, local: [0, 20], remote: [24, 44], state: 48, pid: 52, made: 56 }
} as const

/**
 * The rows of a TCP table of `family`, as `GetExtendedTcpTable` writes it
 * with TCP_TABLE_OWNER_MODULE_CONNECTIONS. A table whose count names more
 * rows than it holds gives the rows it holds.
 */
export const parseConnections = (table: Uint8Array, family: "IPv4" | "IPv6"): ReadonlyArray<TcpTableRow> => {
  if (table.byteLength < TABLE_ROWS) return []
  const view = viewOf(table)
  const layout = rowLayouts[family]
  const count = Math.min(view.getUint32(0, true), Math.floor((table.byteLength - TABLE_ROWS) / layout.size))
  const endAt = (row: number, [address, port]: readonly [number, number]): Endpoint => ({
    host: addressOfBytes(table.subarray(row + address, row + address + layout.addressLength)),
    port: view.getUint16(row + port)
  })
  return Array.from({ length: count }, (_, index) => {
    const row = TABLE_ROWS + index * layout.size
    return {
      local: endAt(row, layout.local),
      remote: endAt(row, layout.remote),
      state: view.getUint32(row + layout.state, true),
      pid: view.getUint32(row + layout.pid, true),
      made: view.getBigUint64(row + layout.made, true)
    }
  })
}

/**
 * A security identifier's bytes written as Windows writes it, as
 * `S-1-5-21-...`: its revision, its authority, in hex past 32 bits, and its
 * parts; undefined for bytes that hold none.
 */
export const sidText = (sid: Uint8Array): string | undefined => {
  const parts = sid[1] ?? 0
  if (sid[0] !== 1 || parts > 15 || sid.byteLength < 8 + 4 * parts) return undefined
  const view = viewOf(sid)
  const authority = (BigInt(view.getUint16(2)) << 32n) | BigInt(view.getUint32(4))
  return [
    "S-1",
    authority < 2n ** 32n ? authority.toString() : `0x${authority.toString(16).toUpperCase().padStart(12, "0")}`,
    ...Array.from({ length: parts }, (_, index) => view.getUint32(8 + 4 * index, true).toString())
  ].join("-")
}

/**
 * The account a TOKEN_USER record names, as `GetTokenInformation` writes it
 * at `address`: a pointer to the account's identifier, which it writes in
 * the same record, after its own fields. Undefined when the pointer leads
 * outside the record.
 */
export const tokenUserAccount = (record: Uint8Array, address: bigint): string | undefined => {
  if (record.byteLength < 16) return undefined
  // An address past the record's start, counted as the machine counts them, modulo 2 to the 64.
  const at = BigInt.asUintN(64, viewOf(record).getBigUint64(0, true) - address)
  return at < 16n || at >= BigInt(record.byteLength) ? undefined : sidText(record.subarray(Number(at)))
}

/**
 * The Windows functions the calls of {@link WindowsCalls} make, as
 * `node:ffi` opens them from their libraries, and `node:ffi`'s way of
 * reading where a buffer is.
 */
export interface WindowsFunctions {
  readonly ipHelper: IpHelperFunctions
  readonly kernel: KernelFunctions
  readonly security: SecurityFunctions
  readonly getRawPointer: (buffer: Buffer) => bigint
}

/**
 * Opens Windows' libraries for the calls of {@link WindowsCalls}: the IP
 * Helper library at `ipHelperPath`, `iphlpapi.dll` by default, and the
 * system's own for processes and their accounts. The records they read are
 * laid out as the Windows SDK declares them, which the tests check on
 * Windows.
 */
export const windows = Effect.fn("SocketCalls.windows")(function*(ipHelperPath: string = "iphlpapi.dll") {
  const { dlopen, getRawPointer } = yield* ffi
  const ipHelper = yield* opened(ipHelperPath, () => dlopen(ipHelperPath, ipHelperSignatures))
  const kernel = yield* opened("kernel32.dll", () => dlopen("kernel32.dll", kernelSignatures))
  const security = yield* opened("advapi32.dll", () => dlopen("advapi32.dll", securitySignatures))
  return yield* windowsOf({ ipHelper, kernel, security, getRawPointer })
})

/**
 * The calls of {@link WindowsCalls}, made through `functions`. Making them
 * ready reads this process's own account, and fails with
 * {@link SocketCallsUnavailable} when it cannot, or when a call it makes
 * throws.
 */
export const windowsOf = Effect.fn("SocketCalls.windowsOf")(function*(functions: WindowsFunctions) {
  const { ipHelper, kernel, security, getRawPointer } = functions
  // Buffers reused by every call, a table's grown when it does not fit: the
  // calls are synchronous, so no two use one at once.
  const tables = { IPv4: Buffer.alloc(64 * 1024), IPv6: Buffer.alloc(16 * 1024) }
  const size = Buffer.alloc(4)
  const handle = Buffer.alloc(8)
  const returned = Buffer.alloc(4)
  // A process's four times, each a FILETIME: when it started, when it ended,
  // and its time in the kernel and in user mode.
  const times = {
    started: Buffer.alloc(8),
    exited: Buffer.alloc(8),
    inKernel: Buffer.alloc(8),
    inUser: Buffer.alloc(8)
  }
  // A TOKEN_USER: its own 16 bytes, then an identifier of at most 68.
  const tokenUser = Buffer.alloc(128)
  const tokenUserAddress = yield* starting("the address of a buffer could not be read", () => getRawPointer(tokenUser))

  const connectionsOf = (family: "IPv4" | "IPv6"): ReadonlyArray<TcpTableRow> | undefined => {
    for (;;) {
      size.writeUInt32LE(tables[family].length, 0)
      const result = ipHelper.GetExtendedTcpTable(
        tables[family],
        size,
        0,
        family === "IPv4" ? AF_INET : AF_INET6,
        TCP_TABLE_OWNER_MODULE_CONNECTIONS,
        0
      )
      if (result === NO_ERROR) return parseConnections(tables[family], family)
      if (result !== ERROR_INSUFFICIENT_BUFFER) return undefined
      // Room for the rows made before the next call, too.
      tables[family] = Buffer.alloc(size.readUInt32LE(0) * 2)
    }
  }

  // The account of the process that `processHandle` is a handle to, and when it started.
  const accountOfHandle = (processHandle: bigint): ProcessAccount | undefined => {
    if (kernel.GetProcessTimes(processHandle, times.started, times.exited, times.inKernel, times.inUser) === 0) {
      return undefined
    }
    if (security.OpenProcessToken(processHandle, TOKEN_QUERY, handle) === 0) return undefined
    const token = handle.readBigUInt64LE(0)
    try {
      if (security.GetTokenInformation(token, TOKEN_USER, tokenUser, tokenUser.length, returned) === 0) return undefined
      const account = tokenUserAccount(tokenUser, tokenUserAddress)
      return account === undefined ? undefined : { account, started: times.started.readBigUInt64LE(0) }
    } finally {
      kernel.CloseHandle(token)
    }
  }

  const accountOf = (pid: number): ProcessAccount | undefined => {
    const processHandle = kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (processHandle === 0n) return undefined
    try {
      return accountOfHandle(processHandle)
    } finally {
      kernel.CloseHandle(processHandle)
    }
  }

  const own = yield* starting(
    "the account this process runs as could not be read",
    () => accountOfHandle(kernel.GetCurrentProcess())
  )
  if (own === undefined) {
    return yield* new SocketCallsUnavailable({ reason: "the account this process runs as could not be read" })
  }
  const calls: WindowsCalls = { connectionsOf, accountOf, ownAccount: own.account }
  return calls
})
