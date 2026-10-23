// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The client side of SOCKS5 (RFC 1928), with the user name and password of
 * RFC 1929, as the Relay speaks it to a SOCKS5 Proxy Source: the greeting,
 * the authentication and a request, and the server's answers to each.
 */
import { Effect, Schema } from "effect"
import { isIP } from "node:net"
import type { Socket } from "node:net"
import { canonicalAddress } from "./Address.ts"

/** A user name and password for the proxy, each 1 to 255 bytes. */
export interface Credentials {
  readonly user: string
  readonly password: string
}

/** A host and port: the host a name, or an address, an IPv6 one without brackets. */
export interface Endpoint {
  readonly host: string
  readonly port: number
}

/** What a request asks the proxy for: a connection to a host. */
export type Command = "connect"

/** A SOCKS5 exchange failed: the proxy refused, closed, or answered what SOCKS5 does not. */
export class Socks5Failed extends Schema.TaggedError<Socks5Failed>()("Socks5Failed", {
  reason: Schema.String
}) {}

const version = 5
const authenticationVersion = 1
const noAuthentication = 0
const userAndPassword = 2
const noAcceptableMethod = 0xff
const commandCodes: Readonly<Record<Command, number>> = { connect: 1 }
const addressTypes = { v4: 1, name: 3, v6: 4 } as const

// RFC 1928, section 6.
const replyReasons: ReadonlyArray<string> = [
  "succeeded",
  "general SOCKS server failure",
  "connection not allowed by ruleset",
  "network unreachable",
  "host unreachable",
  "connection refused",
  "TTL expired",
  "command not supported",
  "address type not supported"
]

/** Whether `text` fits one of RFC 1929's fields: 1 to 255 bytes. */
const fitsField = (text: string) => {
  const length = Buffer.byteLength(text, "utf8")
  return length >= 1 && length <= 255
}

/** Whether RFC 1929 can carry `credentials`. */
export const canCarry = (credentials: Credentials): boolean =>
  fitsField(credentials.user) && fitsField(credentials.password)

/**
 * The greeting, offering the one method the Relay uses: the user name and
 * password when it has them, since the user name may set the exit's session,
 * and otherwise none.
 */
export const greeting = (credentials: Credentials | undefined): Uint8Array =>
  Uint8Array.of(version, 1, credentials === undefined ? noAuthentication : userAndPassword)

/** The user name and password, as RFC 1929 sends them. */
export const authentication = (credentials: Credentials): Uint8Array => {
  const user = Buffer.from(credentials.user, "utf8")
  const password = Buffer.from(credentials.password, "utf8")
  return Uint8Array.from([authenticationVersion, user.length, ...user, password.length, ...password])
}

/** The numbers of an IPv6 address's groups, written in hex and separated by colons. */
const hexGroups = (part: string | undefined): Array<number> =>
  part === undefined || part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16))

/**
 * The sixteen bytes of an IPv6 address, or undefined for one with a zone,
 * which no proxy can reach. The URL parser writes an IPv4 tail in hex and
 * lower case, so only hex groups and at most one `::` remain.
 */
const ipv6Bytes = (address: string): Array<number> | undefined => {
  const url = URL.parse(`http://[${address}]`)
  if (url === null) return undefined
  const [head = "", tail] = url.hostname.slice(1, -1).split("::")
  const before = hexGroups(head)
  const after = hexGroups(tail)
  const all = tail === undefined
    ? before
    : [...before, ...Array<number>(8 - before.length - after.length).fill(0), ...after]
  return all.flatMap((word) => [word >> 8, word & 0xff])
}

/**
 * The address and port of `endpoint`, as a request names them: an IPv4 or
 * IPv6 address as such, and anything else as a name, which the proxy
 * resolves. Undefined for what SOCKS5 cannot carry: a name empty or over 255
 * bytes, or an address with a zone.
 */
const encodeEndpoint = (endpoint: Endpoint): Array<number> | undefined => {
  const port = [endpoint.port >> 8, endpoint.port & 0xff]
  const family = isIP(endpoint.host)
  if (family === 4) return [addressTypes.v4, ...endpoint.host.split(".").map(Number), ...port]
  if (family === 6) {
    const bytes = ipv6Bytes(endpoint.host)
    return bytes === undefined ? undefined : [addressTypes.v6, ...bytes, ...port]
  }
  const name = Buffer.from(endpoint.host, "utf8")
  if (name.length === 0 || name.length > 255) return undefined
  return [addressTypes.name, name.length, ...name, ...port]
}

/** A request for `command` to `target`, or undefined for a target SOCKS5 cannot name. */
export const request = (command: Command, target: Endpoint): Uint8Array | undefined => {
  const endpoint = encodeEndpoint(target)
  return endpoint === undefined ? undefined : Uint8Array.from([version, commandCodes[command], 0, ...endpoint])
}

/**
 * What a parser read from the start of a buffer: the value and how many
 * bytes it took, or that the buffer holds too little yet, or that it holds
 * what SOCKS5 does not send.
 */
export type Parsed<A> =
  | { readonly _tag: "Read"; readonly value: A; readonly length: number }
  | { readonly _tag: "Incomplete" }
  | { readonly _tag: "Malformed"; readonly reason: string }

const read = <A>(value: A, length: number): Parsed<A> => ({ _tag: "Read", value, length })
const incomplete: Parsed<never> = { _tag: "Incomplete" }
const malformed = (reason: string): Parsed<never> => ({ _tag: "Malformed", reason })

/** The method the proxy chose, from its answer to the greeting. */
export const methodChoice = (bytes: Uint8Array): Parsed<number> => {
  if (bytes.length < 2) return incomplete
  if (bytes[0] !== version) return malformed("the proxy does not speak SOCKS5")
  return read(bytes[1] ?? 0, 2)
}

/** Whether the proxy accepted the user name and password, from its answer to them. */
export const authenticationStatus = (bytes: Uint8Array): Parsed<boolean> => {
  if (bytes.length < 2) return incomplete
  if (bytes[0] !== authenticationVersion) return malformed("the proxy's answer to the credentials is not RFC 1929's")
  return read(bytes[1] === 0, 2)
}

/** A reply to a request: its code, 0 for success, and the address the proxy bound. */
export interface Reply {
  readonly code: number
  readonly bound: Endpoint
}

/** Reads an address and port, as a reply carries them, starting at `at`. */
const endpointAt = (bytes: Uint8Array, at: number): Parsed<Endpoint> => {
  const type = bytes[at]
  if (type === undefined) return incomplete
  const start = at + 1
  let host: string
  let end: number
  if (type === addressTypes.v4) {
    end = start + 4
    if (bytes.length < end) return incomplete
    host = Array.from(bytes.subarray(start, end)).join(".")
  } else if (type === addressTypes.v6) {
    end = start + 16
    if (bytes.length < end) return incomplete
    const words = Array.from(
      { length: 8 },
      (_, index) => (((bytes[start + 2 * index] ?? 0) << 8) | (bytes[start + 2 * index + 1] ?? 0)).toString(16)
    )
    host = canonicalAddress(words.join(":")) ?? words.join(":")
  } else if (type === addressTypes.name) {
    const length = bytes[start]
    if (length === undefined) return incomplete
    end = start + 1 + length
    if (bytes.length < end) return incomplete
    host = Buffer.from(bytes.subarray(start + 1, end)).toString("utf8")
  } else {
    return malformed(`the proxy named an address of unknown type ${type}`)
  }
  if (bytes.length < end + 2) return incomplete
  const port = ((bytes[end] ?? 0) << 8) | (bytes[end + 1] ?? 0)
  return read({ host, port }, end + 2 - at)
}

/** A reply to a request. */
export const reply = (bytes: Uint8Array): Parsed<Reply> => {
  if (bytes.length < 4) return incomplete
  if (bytes[0] !== version) return malformed("the proxy does not speak SOCKS5")
  const bound = endpointAt(bytes, 3)
  if (bound._tag !== "Read") return bound
  return read({ code: bytes[1] ?? 0, bound: bound.value }, 3 + bound.length)
}

/** Why the proxy refused a request, by the reply's code. */
export const replyReason = (code: number): string => replyReasons[code] ?? `reply code ${code}`

/**
 * Reads from `socket`, after `buffered`, until `parse` reads a value or
 * finds the bytes malformed, and returns the value with the bytes after it.
 */
const readParsed = <A>(socket: Socket, buffered: Buffer, parse: (bytes: Uint8Array) => Parsed<A>) =>
  Effect.callback<{ readonly value: A; readonly rest: Buffer }, Socks5Failed>((resume) => {
    let bytes = buffered
    const cleanup = () => {
      socket.off("data", onData)
      socket.off("close", onClose)
    }
    const attempt = () => {
      const parsed = parse(bytes)
      if (parsed._tag === "Incomplete") return false
      cleanup()
      resume(
        parsed._tag === "Malformed"
          ? Effect.fail(new Socks5Failed({ reason: parsed.reason }))
          : Effect.succeed({ value: parsed.value, rest: bytes.subarray(parsed.length) })
      )
      return true
    }
    const onData = (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk])
      attempt()
    }
    const onClose = () => {
      cleanup()
      resume(Effect.fail(new Socks5Failed({ reason: "the proxy closed the connection without answering" })))
    }
    if (!attempt()) {
      socket.on("data", onData)
      socket.on("close", onClose)
    }
    return Effect.sync(cleanup)
  })

/**
 * Asks the proxy at the other end of `socket`, a connection just opened, for
 * `command` to `target`, authenticating with `credentials` when given.
 * Returns the reply's bound address and whatever the proxy sent after it.
 */
export const negotiate = Effect.fn("Socks5.negotiate")(
  function*(socket: Socket, credentials: Credentials | undefined, command: Command, target: Endpoint) {
    const asked = request(command, target)
    if (asked === undefined) return yield* new Socks5Failed({ reason: `SOCKS5 cannot name ${target.host}` })
    socket.write(greeting(credentials))
    const choice = yield* readParsed(socket, Buffer.alloc(0), methodChoice)
    const offered = credentials === undefined ? noAuthentication : userAndPassword
    if (choice.value === noAcceptableMethod) {
      return yield* new Socks5Failed({
        reason: credentials === undefined
          ? "the proxy asks for credentials, and the Proxy Source has none"
          : "the proxy does not take a user name and password"
      })
    }
    if (choice.value !== offered) {
      return yield* new Socks5Failed({
        reason: `the proxy chose method ${choice.value}, which the Relay did not offer`
      })
    }
    let rest = choice.rest
    if (credentials !== undefined) {
      socket.write(authentication(credentials))
      const status = yield* readParsed(socket, rest, authenticationStatus)
      if (!status.value) return yield* new Socks5Failed({ reason: "the proxy refused the credentials" })
      rest = status.rest
    }
    socket.write(asked)
    const answer = yield* readParsed(socket, rest, reply)
    if (answer.value.code !== 0) {
      return yield* new Socks5Failed({ reason: `the proxy answered: ${replyReason(answer.value.code)}` })
    }
    return { bound: answer.value.bound, rest: answer.rest }
  }
)
