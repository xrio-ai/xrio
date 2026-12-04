// SPDX-License-Identifier: AGPL-3.0-only
// On Windows, a TCP socket that one process makes and hands to a child of its
// own before it ends, and that the child connects later: what a test of
// whom the TCP table names for such a socket needs. Run as a program, with
// "maker" and a port, it makes the socket, hands it to a child over their IPC
// channel, prints its own id and when it made the socket once the child has
// taken it, and exits. That child, run with "holder", connects the socket to
// the port on 127.0.0.1 half a second after their channel closes, which it
// does as the maker exits, prints its own id, when it connected and its port,
// and holds the connection until the server closes it. Sockets are made,
// handed on and connected through ws2_32 by Node's own FFI, as
// WSADuplicateSocketW and WSASocketW document, since Node makes a socket only
// as it connects it.
import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const self = fileURLToPath(import.meta.url)

/** A FILETIME of now, in 100-nanosecond units since 1601. */
export const fileTimeNow = () => (BigInt(Date.now()) + 11_644_473_600_000n) * 10_000n

const Made = Schema.Struct({ maker: Schema.Int, made: Schema.BigIntFromString })
const Connected = Schema.Struct({ holder: Schema.Int, connecting: Schema.BigIntFromString, port: Schema.Int })

/** The maker or the holder could not be started, ended before saying what it did, or said it in a form not read here. */
export class HandingFailed extends Schema.TaggedError<HandingFailed>()("HandingFailed", { reason: Schema.String }) {}

/** A socket handed on before it was connected: who made it and when, and who connected it, from which port, when. */
export interface HandedSocket {
  readonly maker: number
  /** A FILETIME read just before the socket was made. */
  readonly made: bigint
  readonly holder: number
  /** A FILETIME read just before the socket was connected. */
  readonly connecting: bigint
  readonly port: number
}

/**
 * A socket made by a child process, handed to a child of that child, which
 * connects it to `port` on 127.0.0.1 half a second after their channel
 * closes, as the first exits, and
 * holds it until the server there closes it, as a test's holding server does
 * when its scope closes. Fails when either ends before both have said what
 * they did.
 */
export const handedSocket = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly handed: HandedSocket }, HandingFailed>((resume) => {
      const maker = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", self, "maker", String(port)], {
        stdio: ["ignore", "pipe", "inherit"]
      })
      const lines: Array<string> = []
      let pending = ""
      maker.stdout.setEncoding("utf8").on("data", (data: string) => {
        pending += data
        const complete = pending.split("\n")
        pending = complete.pop() ?? ""
        lines.push(...complete)
        const [made, connected] = lines
        if (made === undefined || connected === undefined) return
        // Decoded in the Effect resumed with, not here: a line that does not
        // decode then fails the acquisition instead of throwing out of this
        // handler, where nothing would resume it.
        resume(
          Effect.all([
            Schema.decodeEffect(Schema.fromJsonString(Made))(made),
            Schema.decodeEffect(Schema.fromJsonString(Connected))(connected)
          ]).pipe(
            Effect.map(([first, second]) => ({ handed: { ...first, ...second } })),
            Effect.mapError((error) =>
              new HandingFailed({ reason: `the maker or the holder said what it did as: ${error.message}` })
            )
          )
        )
      })
      // The holder writes to the same output, which closes once both have ended.
      maker.stdout.on("close", () => {
        resume(
          Effect.fail(
            new HandingFailed({ reason: `the maker or the holder ended having said only: ${lines.join(" ")}` })
          )
        )
      })
      maker.on("error", (error) => resume(Effect.fail(new HandingFailed({ reason: error.message }))))
    }),
    // The holder ends once the server closes the connection.
    () => Effect.void
  ).pipe(Effect.map(({ handed }) => handed))

const AF_INET = 2
const SOCK_STREAM = 1
const IPPROTO_TCP = 6
// Room for a WSAPROTOCOL_INFOW, which WSADuplicateSocketW writes.
const PROTOCOL_INFO_SIZE = 1024

/** ws2_32's functions this program calls, through `node:ffi`. */
interface Ws2 {
  readonly WSAStartup: (version: number, data: Buffer) => number
  readonly socket: (family: number, type: number, protocol: number) => bigint
  readonly connect: (socket: bigint, address: Buffer, length: number) => number
  readonly getsockname: (socket: bigint, address: Buffer, length: Buffer) => number
  readonly recv: (socket: bigint, buffer: Buffer, length: number, flags: number) => number
  readonly WSADuplicateSocketW: (socket: bigint, pid: number, info: Buffer) => number
  readonly WSASocketW: (
    family: number,
    type: number,
    protocol: number,
    info: Buffer,
    group: number,
    flags: number
  ) => bigint
}

/** The part of `node:ffi` used here, which Node 24's types do not declare. */
interface Ffi {
  readonly dlopen: (path: string, signatures: object) => { readonly functions: Ws2 }
}

const isFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && "dlopen" in module && typeof module.dlopen === "function"

const ws2 = (): Ws2 => {
  const ffi = process.getBuiltinModule("node:ffi")
  if (!isFfi(ffi)) process.exit(1)
  const { functions } = ffi.dlopen("ws2_32.dll", {
    WSAStartup: { arguments: ["uint16", "buffer"], return: "int32" },
    socket: { arguments: ["int32", "int32", "int32"], return: "pointer" },
    connect: { arguments: ["pointer", "buffer", "int32"], return: "int32" },
    getsockname: { arguments: ["pointer", "buffer", "buffer"], return: "int32" },
    recv: { arguments: ["pointer", "buffer", "int32", "int32"], return: "int32" },
    WSADuplicateSocketW: { arguments: ["pointer", "uint32", "buffer"], return: "int32" },
    WSASocketW: { arguments: ["int32", "int32", "int32", "buffer", "uint32", "uint32"], return: "pointer" }
  })
  functions.WSAStartup(0x0202, Buffer.alloc(512))
  return functions
}

/** A sockaddr_in for 127.0.0.1 and `port`. */
const loopback = (port: number) => {
  const address = Buffer.alloc(16)
  address.writeUInt16LE(AF_INET, 0)
  address.writeUInt16BE(port, 2)
  address.set([127, 0, 0, 1], 4)
  return address
}

if (import.meta.main) {
  const [mode, port = "0"] = process.argv.slice(2)
  const functions = ws2()
  if (mode === "maker") {
    const made = fileTimeNow()
    const socket = functions.socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
    // Detached, so that it outlives this process, which libuv would otherwise
    // end it with.
    const holder = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", self, "holder", port], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"]
    })
    holder.once("spawn", () => {
      const info = Buffer.alloc(PROTOCOL_INFO_SIZE)
      if (functions.WSADuplicateSocketW(socket, holder.pid ?? 0, info) !== 0) process.exit(1)
      holder.send(info.toString("hex"))
    })
    // Its own handle to the socket may close once the holder has taken it.
    holder.once("message", () => {
      holder.unref()
      process.stdout.write(`${JSON.stringify({ maker: process.pid, made: String(made) })}\n`, () => process.exit(0))
    })
  } else if (mode === "holder") {
    process.once("message", (info: unknown) => {
      const socket = functions.WSASocketW(-1, -1, -1, Buffer.from(String(info), "hex"), 0, 0)
      process.send?.("taken")
      // The channel closes as the maker exits: its last act, once it has
      // written what it did.
      process.once("disconnect", () =>
        setTimeout(() => {
          const connecting = fileTimeNow()
          if (functions.connect(socket, loopback(Number(port)), 16) !== 0) process.exit(1)
          const address = Buffer.alloc(16)
          const length = Buffer.alloc(4)
          length.writeInt32LE(16, 0)
          functions.getsockname(socket, address, length)
          const line = { holder: process.pid, connecting: String(connecting), port: address.readUInt16BE(2) }
          // Then waits, holding the event loop, which has nothing left to do,
          // until the server closes the connection or resets it.
          process.stdout.write(`${JSON.stringify(line)}\n`, () => {
            functions.recv(socket, Buffer.alloc(1), 1, 0)
            process.exit(0)
          })
        }, 500))
    })
  }
}
