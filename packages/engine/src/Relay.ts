// SPDX-License-Identifier: AGPL-3.0-only
import {
  Context,
  Duration,
  Effect,
  FiberSet,
  identity,
  Layer,
  type LogLevel,
  Option,
  Result,
  Schema,
  type Scope
} from "effect"
import * as Arr from "effect/Array"
import {
  Agent,
  type ClientRequest,
  type ClientRequestArgs,
  createServer,
  type IncomingMessage,
  request,
  type ServerResponse
} from "node:http"
import { connect, createServer as createListener, isIP, type LookupFunction, Socket } from "node:net"
import { type Duplex, pipeline } from "node:stream"
import type { Endpoint } from "./Address.ts"
import * as ConnectUdp from "./ConnectUdp.ts"
import * as DnsOverHttps from "./DnsOverHttps.ts"
import { checkedLookup, ForbiddenDestination, Guard, resolveChecked, systemResolve, unbracket } from "./Guard.ts"
import * as Monotonic from "./Monotonic.ts"
import * as ProcessSockets from "./ProcessSockets.ts"
import * as SocketCalls from "./SocketCalls.ts"
import * as SocketTable from "./SocketTable.ts"
import * as Socks5 from "./Socks5.ts"
import * as TcpTable from "./TcpTable.ts"
import * as Telemetry from "./Telemetry.ts"
import * as UdpAssociation from "./UdpAssociation.ts"
import * as UrlNaming from "./UrlNaming.ts"

/** How one Session's traffic leaves the machine. */
export type Route =
  /** Straight out, from the machine's own address. */
  | { readonly _tag: "Direct" }
  /**
   * Through a Proxy Source, given as `http://user:password@host:port` for an
   * HTTP proxy or `socks5://user:password@host:port` for a SOCKS5 one, which
   * resolves names itself, as an HTTP proxy does.
   */
  | { readonly _tag: "ProxySource"; readonly url: string }

/**
 * A Proxy Source address the Relay cannot use. Its reason never carries any
 * part of the address, so that neither its credentials nor its host reach a
 * message or a log.
 */
export class InvalidProxySource extends Schema.TaggedError<InvalidProxySource>()("InvalidProxySource", {
  reason: Schema.String
}) {}

/** Why a Relay does not start on a Node it cannot check connections' users on, as {@link make} says. */
export { NodeWithoutFfi } from "./SocketCalls.ts"

/** The Relay could not listen for a Session. */
export class RelayUnavailable extends Schema.TaggedError<RelayUnavailable>()("RelayUnavailable", {
  reason: Schema.String
}) {}

/** One Session's port on the Relay. */
export interface RelayPort {
  readonly port: number
  /** The proxy address to give the Session's BrowserContext. */
  readonly proxyServer: string
  /**
   * The bytes this Session has sent to and received from sites, or the Proxy
   * Source, so far, TLS and headers included. The browser's own connections
   * to the Relay do not count. Nor do bytes the Relay has not read when it
   * closes a connection, though a Proxy Source may count those it sent. Once
   * a connection has opened, writes it still held when it closed are counted,
   * since Node no longer tells them apart from those it sent. A connection
   * that never opened counts none of what was written to it.
   */
  readonly transferred: Effect.Effect<number>
  /**
   * Whether the Session's Route carries UDP, so that its UDP associations
   * reach their peers: Direct always does. A SOCKS5 source does when it
   * grants an association; an HTTP source when it opens a CONNECT-UDP tunnel
   * to `probe`, which should be a host the Session reaches anyway, such as
   * its IP echo endpoint's. Either is closed at once, and no datagram is
   * sent.
   */
  readonly carriesUdp: (probe: Endpoint) => Effect.Effect<boolean>
}

/** How to build the Relay. */
export interface RelayOptions {
  /**
   * Resolves a name to its addresses for Direct Sessions, and a SOCKS5
   * source's UDP relay given by a name. Defaults to the system's resolver.
   */
  readonly resolve?: (host: string) => Effect.Effect<ReadonlyArray<string>>
  /**
   * How long opening a tunnel may take, from the browser's request to the
   * answer of the site or the Proxy Source. Defaults to 30 seconds, the time
   * Chrome gives a proxy to open one. A name request has as long.
   */
  readonly setupTimeout?: Duration.Input
  /**
   * The DNS-over-HTTPS server (RFC 8484) that resolves a name request's name
   * through a Proxy Source. Without one, such a request gets no address: the
   * Relay sends a page's names to no server the user did not name.
   */
  readonly nameResolver?: DnsOverHttps.NameResolverUrl
  /**
   * Certificates to trust for the name resolver in place of the system's,
   * for a resolver with a certificate of its own, such as a test's.
   */
  readonly nameResolverCertificates?: string
  /**
   * The addresses the Relay's own UDP sockets bind, which carry a Direct
   * Session's datagrams and reach a SOCKS5 source's UDP relay. The wildcard
   * addresses by default, so that the system picks each datagram's route; a
   * test binds the loopback ones, so that nothing listens on the machine's
   * network.
   */
  readonly udpAddresses?: UdpAssociation.LocalAddresses
  /**
   * On Linux and macOS, the operating-system user, by its number, whose
   * connections alone a Session's port accepts: the user the browser runs
   * as. Defaults to the Engine's own, which the browser it starts runs as.
   * On macOS, the system tells an Engine that is not the superuser only of
   * its own user's processes, so there any other user admits no connection.
   */
  readonly browserUser?: number
  /**
   * On Windows, the account, by its security identifier, as `S-1-5-21-...`,
   * whose connections alone a Session's port accepts: the account the
   * browser runs as. Defaults to the Engine's own, which the browser it
   * starts runs as.
   */
  readonly browserAccount?: string
  /**
   * On Linux, the directory that lists the machine's TCP sockets with their
   * users, `/proc/net` by default. A test names one of its own.
   */
  readonly socketTables?: string
  /**
   * On macOS, the library that lists processes and the sockets they hold,
   * `/usr/lib/libproc.dylib` by default. A test names one that cannot be
   * opened.
   */
  readonly libproc?: string
  /**
   * On Windows, the library that lists TCP connections with the processes
   * that made them, `iphlpapi.dll` by default. A test names one that cannot
   * be opened.
   */
  readonly ipHelper?: string
}

/**
 * The host of a name request: a plain-HTTP proxy request to
 * `http://name-request.invalid/?name=<name>`, with the header
 * {@link nameRequestHeader}, which the browser sends its proxy for the
 * addresses of a name it must not resolve on the machine, such as a WebRTC
 * candidate's. The Relay answers it itself, by the Session's Route: for
 * Direct with the machine's resolver, since the machine is that Session's
 * way out; through a Proxy Source only with the name resolver the user set,
 * over a tunnel through the source, so the query leaves from the Exit IP.
 * Either way the Guard reads and checks the name as for a connection, an
 * address is its own answer, and the Guard checks every address resolved.
 * The answer is `200` with `{"addresses":[...]}`, `403` when the Guard
 * refuses the name or an address, or `502` when there is no address: the
 * name does not resolve, the resolver fails, or no resolver is set. No other
 * proxy can resolve an `.invalid` name (RFC 6761). The host and header name
 * nothing of Xrio's: a proxy other than the Relay receives them.
 */
export const nameRequestHost = "name-request.invalid"

/**
 * The header that makes a request to {@link nameRequestHost} a name request,
 * with any value. The Fetch standard forbids pages to set any `Proxy-`
 * header, so only the browser itself sends it. Without it, the host is any
 * other `.invalid` name, which resolves nowhere.
 */
export const nameRequestHeader = "proxy-name-request"

/**
 * The Engine's local proxy that every Session's traffic passes through.
 * Each Session gets its own loopback port, the only way to tell
 * Sessions apart, since Chrome sends no credentials to a proxy. On Linux, a
 * port serves only connections from the browser's own operating-system
 * user, so that no other user of the machine can borrow a Session's Route
 * while its port is open; elsewhere, any process on the machine can.
 */
export class Relay extends Context.Service<Relay, {
  /** Opens a port for one Session, which closes with the scope, cutting its connections. */
  readonly open: (route: Route) => Effect.Effect<RelayPort, InvalidProxySource | RelayUnavailable, Scope.Scope>
}>()("xrio/engine/Relay") {}

/** A request could not be forwarded: the proxy or the site failed or refused. */
class ForwardFailed extends Schema.TaggedError<ForwardFailed>()("ForwardFailed", {
  reason: Schema.String,
  /**
   * How the Proxy Source failed, when the failure can only be its own
   * rather than the site's: never set for an answer or a delay that can
   * report the site, such as a 502.
   */
  sourceFailure: Schema.optionalKey(Telemetry.ProxyErrorReason)
}) {}

/** The Proxy Source failed the request `reason` names, as `sourceFailure` says. */
const sourceFailed = (sourceFailure: Telemetry.ProxyErrorReason) => (reason: string) =>
  new ForwardFailed({ reason, sourceFailure })

/**
 * Whether a request's error is its connection's failure to open, its host's
 * lookup included. For a host with several addresses, Node tries each and
 * reports one `AggregateError`, without a `syscall`, of every attempt's.
 */
const failedToConnect = (error: Error): boolean =>
  error instanceof AggregateError
    ? error.errors.length > 0 && error.errors.every((each) => each instanceof Error && failedToConnect(each))
    : "syscall" in error && (error.syscall === "connect" || error.syscall === "getaddrinfo")

/**
 * SOCKS5's replies that only the source's own refusal gives (RFC 1928,
 * section 6): connection not allowed by its ruleset, command not supported
 * and address type not supported. The others report the destination, and
 * proxies give "general SOCKS server failure" for a name they cannot
 * resolve too, since RFC 1928 has no code for that, so they can be the
 * site's.
 */
const sourceReplies: ReadonlySet<number> = new Set([2, 7, 8])

/**
 * The failure of a SOCKS5 exchange with the Proxy Source: its own when it
 * refused the credentials, gave one of {@link sourceReplies}, or broke the
 * protocol, as by closing the connection or answering what SOCKS5 does not
 * allow, which a failed reply has nothing to do with.
 */
const socks5Failed = (error: Socks5.Socks5Failed) =>
  error.credentials === true
    ? sourceFailed("credentials")(error.reason)
    : error.reply === undefined || sourceReplies.has(error.reply)
    ? sourceFailed("refused")(error.reason)
    : new ForwardFailed({ reason: error.reason })

/**
 * The failure of an HTTP Proxy Source that answered `status`: a 407 refuses
 * its credentials, and any other client error but 404 is the source's own
 * refusal, such as a 403 or a 429 for its own limits. A server error is
 * how proxies report a site they could not reach, Squid with a 503 for a
 * failed connection or name and Tinyproxy with a 500, and a 404 is how
 * Privoxy reports a name that does not resolve, so either can be the
 * site's.
 */
const refusedWith = (status: number) => (reason: string) =>
  status === 407
    ? sourceFailed("credentials")(reason)
    : status >= 400 && status <= 499 && status !== 404
    ? sourceFailed("refused")(reason)
    : new ForwardFailed({ reason })

/**
 * Counts `error` in the Engine's metrics when it is a failure of the Proxy
 * Source's own. Counted only for connections the browser asked for, not for
 * a question such as whether a source carries UDP, which a source that
 * cannot answers with a refusal.
 */
const countSourceFailure = (error: { readonly _tag: string }) =>
  error instanceof ForwardFailed && error.sourceFailure !== undefined
    ? Telemetry.recordProxyError(error.sourceFailure)
    : Effect.void

// Chrome reads response heads of up to 256 KiB (kMaxHeaderBufSize in
// net/http/http_stream_parser.h). Node's default of 16 KiB would fail pages
// that work in a browser, so the Relay accepts as much in both directions.
const maxHeaderSize = 256 * 1024

/**
 * How often the Relay logs the connections it refuses: once in this time for
 * each user, for each reason a connection's user cannot be read, and for
 * connections closed before their check.
 */
const refusalLogInterval = Duration.minutes(1)

/** A Proxy Source, as the Relay reaches it. */
type Upstream =
  | {
    readonly _tag: "Http"
    readonly host: string
    readonly port: number
    /** The Proxy-Authorization header value, if the source has credentials. */
    readonly authorization: string | undefined
  }
  | {
    readonly _tag: "Socks5"
    readonly host: string
    readonly port: number
    readonly credentials: Socks5.Credentials | undefined
  }

const decodeCredential = (text: string) =>
  Effect.try({
    try: () => decodeURIComponent(text),
    catch: () => new InvalidProxySource({ reason: "the credentials are not valid percent-encoding" })
  })

const parseProxySource = (url: string) =>
  Effect.gen(function*() {
    // URL.parse returns null rather than throwing on a malformed address.
    const parsed = URL.parse(url)
    if (parsed === null) return yield* new InvalidProxySource({ reason: "not a URL" })
    // The scheme is not named: a URL written without one, as user:password@host,
    // has its user name read as the scheme.
    if (parsed.protocol !== "http:" && parsed.protocol !== "socks5:") {
      return yield* new InvalidProxySource({
        reason: "it does not start with http: or socks5:, the only kinds of proxy supported"
      })
    }
    // A URL of a scheme the parser does not know, such as socks5:, may lack a host.
    if (parsed.hostname === "") return yield* new InvalidProxySource({ reason: "the address names no host" })
    const user = yield* decodeCredential(parsed.username)
    const password = yield* decodeCredential(parsed.password)
    const host = unbracket(parsed.hostname)
    if (parsed.protocol === "http:") {
      const http: Upstream = {
        _tag: "Http",
        host,
        // A URL leaves out its scheme's default port, so `:80` reads as none.
        port: parsed.port === "" ? 80 : Number(parsed.port),
        authorization: user === "" ? undefined : `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`
      }
      return http
    }
    const credentials = user === "" && password === "" ? undefined : { user, password }
    if (credentials !== undefined && !Socks5.canCarry(credentials)) {
      return yield* new InvalidProxySource({ reason: "a SOCKS5 user name and password are each 1 to 255 bytes" })
    }
    // 1080 is SOCKS's port (RFC 1928), which the URL parser does not know.
    const socks: Upstream = { _tag: "Socks5", host, port: parsed.port === "" ? 1080 : Number(parsed.port), credentials }
    return socks
  })

/** Checks, without opening anything, that the Relay can use `route`: it fails as `open` would for it. */
export const checkRoute = (route: Route): Effect.Effect<void, InvalidProxySource> =>
  route._tag === "Direct" ? Effect.void : Effect.asVoid(parseProxySource(route.url))

interface Authority {
  readonly host: string
  readonly port: number
}

/** `host:port`, with an IPv6 host in brackets, as CONNECT names its target. */
const authorityOf = (target: Authority): string =>
  isIP(target.host) === 6 ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`

/** Splits `host:port`, with an IPv6 host in brackets, as CONNECT names its target. */
const parseAuthority = (authority: string): Authority | undefined => {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(authority)
  if (match === null) return undefined
  const port = Number(match[2])
  return port >= 1 && port <= 65535 ? { host: match[1] ?? "", port } : undefined
}

/** The URL of a plain-HTTP proxy request. Only a proxy request names a whole URL; anything else is not for us. */
const proxyRequestUrl = (target: string): Effect.Effect<URL, ForwardFailed> => {
  const url = URL.parse(target)
  return url !== null && url.protocol === "http:" && /^http:\/\//i.test(target)
    ? Effect.succeed(url)
    : Effect.fail(new ForwardFailed({ reason: "not a proxy request" }))
}

/**
 * The path and query of a proxy request's target, exactly as the browser
 * wrote them. A browser without a proxy sends the same characters, which
 * parsing and writing out the URL again could change (`{` as `%7B`).
 */
const originForm = (target: string): string => {
  const authority = target.indexOf("//") + 2
  const pathStart = target.slice(authority).search(/[/?]/)
  if (pathStart === -1) return "/"
  const rest = target.slice(authority + pathStart)
  return rest.startsWith("?") ? `/${rest}` : rest
}

/** Headers as `name, value, name, value`, the form Node reads and writes them in. */
type RawHeaders = ReadonlyArray<string>

/** Applies `change` to each header, in order, dropping those for which it returns undefined. */
const mapHeaders = (
  headers: RawHeaders,
  change: (name: string, value: string) => readonly [string, string] | undefined
): Array<string> => {
  const result: Array<string> = []
  for (let index = 0; index + 1 < headers.length; index += 2) {
    const changed = change(headers[index] ?? "", headers[index + 1] ?? "")
    if (changed !== undefined) result.push(...changed)
  }
  return result
}

const isProxyAuthorization = (name: string) => name.toLowerCase() === "proxy-authorization"

/**
 * A proxy request's headers as a browser without a proxy sends them, to the
 * site itself: Connection where it would send Proxy-Connection to a proxy, in
 * the same place, and no Proxy-Authorization.
 */
const withoutProxy = (headers: RawHeaders): Array<string> =>
  mapHeaders(headers, (name, value) => {
    if (isProxyAuthorization(name)) return undefined
    return name.toLowerCase() === "proxy-connection" ? ["Connection", value] : [name, value]
  })

/**
 * Whether a request can be sent a second time when the kept-alive connection
 * it went out on turns out to have been closed by the other end, as browsers
 * do (RFC 9112, section 9.3.1): a safe request without a body, since a body
 * has been read by then.
 */
const isRepeatable = (req: IncomingMessage): boolean =>
  (req.method === "GET" || req.method === "HEAD") &&
  req.headers["content-length"] === undefined &&
  req.headers["transfer-encoding"] === undefined

/** Reads a response head (status line and headers) from a socket, keeping what follows it. */
const readResponseHead = (socket: Socket) =>
  Effect.callback<{ readonly status: number; readonly head: string; readonly rest: Buffer }, ForwardFailed>(
    (resume) => {
      let buffered = Buffer.alloc(0)
      const cleanup = () => {
        socket.off("data", onData)
        socket.off("close", onClose)
      }
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk])
        const end = buffered.indexOf("\r\n\r\n")
        if (end === -1) {
          if (buffered.length > maxHeaderSize) {
            cleanup()
            resume(Effect.fail(sourceFailed("refused")("the proxy's answer is too long")))
          }
          return
        }
        cleanup()
        const head = buffered.subarray(0, end).toString("latin1")
        // A whole status line (RFC 9112, section 4), with a status from 100 to
        // 599 and, after it, a reason or nothing.
        const status = /^HTTP\/1\.[01] ([1-5]\d\d)(?: [^\r\n]*)?(?:\r\n|$)/.exec(head)?.[1]
        resume(
          status === undefined
            ? Effect.fail(sourceFailed("refused")("the proxy's answer is not HTTP"))
            : Effect.succeed({ status: Number(status), head, rest: buffered.subarray(end + 4) })
        )
      }
      const onClose = () => {
        cleanup()
        resume(Effect.fail(sourceFailed("refused")("the proxy closed the connection without answering")))
      }
      socket.on("data", onData)
      socket.on("close", onClose)
      return Effect.sync(cleanup)
    }
  )

/**
 * The request option that gives a {@link TunnelAgent} the signal on which to
 * stop opening a request's tunnel. Node passes a request's options on to its
 * agent's `createConnection`, all but `signal`, which it keeps for itself.
 */
const abandonedBy = (signal: AbortSignal) => ({ tunnelAbandoned: signal })

/** Fails once `signal` aborts. */
const abortedBy = (signal: AbortSignal) =>
  Effect.callback<never, ForwardFailed>((resume) => {
    const onAbort = () => resume(Effect.fail(new ForwardFailed({ reason: "the request is over" })))
    if (signal.aborted) onAbort()
    signal.addEventListener("abort", onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onAbort))
  })

/**
 * An agent for plain HTTP whose connections are tunnels that `openTunnel`
 * opens, each run by `run`, and kept alive as a browser keeps its
 * connections. A tunnel stops opening once its request's option
 * {@link abandonedBy} aborts.
 */
class TunnelAgent extends Agent {
  readonly #openTunnel: (target: Authority) => Effect.Effect<Socket, ForwardFailed>
  readonly #run: (effect: Effect.Effect<void>) => unknown

  constructor(
    openTunnel: (target: Authority) => Effect.Effect<Socket, ForwardFailed>,
    run: (effect: Effect.Effect<void>) => unknown
  ) {
    super({ keepAlive: true })
    this.#openTunnel = openTunnel
    this.#run = run
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (error: Error | null, stream: Duplex) => void
  ): undefined {
    const target = { host: options.host ?? "", port: Number(options.port) }
    const abandoned = "tunnelAbandoned" in options && options.tunnelAbandoned instanceof AbortSignal
      ? options.tunnelAbandoned
      : undefined
    this.#run(
      this.#openTunnel(target).pipe(
        abandoned === undefined ? identity : Effect.raceFirst(abortedBy(abandoned)),
        Effect.match({
          onSuccess: (socket) => callback?.(null, socket),
          // Node's agent reads no stream beside an error, though its type asks for one.
          onFailure: (error) => callback?.(new Error(error.reason), new Socket())
        })
      )
    )
    return undefined
  }
}

/**
 * Whether a request asks for a UDP association: bound UDP proxying, to any
 * peer, as RFC 9298 and the draft for the bound form ask for it.
 */
const isUdpAssociation = (req: IncomingMessage): boolean =>
  req.method === "GET"
  && req.url?.toLowerCase() === ConnectUdp.boundPath.toLowerCase()
  && req.headers.upgrade?.toLowerCase() === ConnectUdp.upgradeToken
  && ConnectUdp.isTrue(req.headers["capsule-protocol"])
  && ConnectUdp.isTrue(req.headers["connect-udp-bind"])

/** Fails once the browser has closed its connection, which ends whatever it was waiting for. */
const closedBy = (client: Duplex) =>
  Effect.callback<never, ForwardFailed>((resume) => {
    const onClose = () => resume(Effect.fail(new ForwardFailed({ reason: "the browser closed the connection" })))
    client.once("close", onClose)
    if (client.destroyed) onClose()
    return Effect.sync(() => client.off("close", onClose))
  })

/**
 * The bytes a socket has sent and received. Node counts what is written to a
 * socket that is still connecting as written at once, and keeps counting it
 * if the socket closes before it connects, though none of it was sent: what
 * a socket wrote counts only once it has `connected`.
 */
const carried = (socket: Socket, connected: boolean) => socket.bytesRead + (connected ? socket.bytesWritten : 0)

/** Joins two sockets until either closes. */
const splice = (a: Duplex, b: Duplex) => {
  a.pipe(b)
  b.pipe(a)
  const close = () => {
    a.destroy()
    b.destroy()
  }
  a.on("error", close).on("close", close)
  b.on("error", close).on("close", close)
  // Either may have closed while the tunnel was opening, before these listened.
  if (a.destroyed || b.destroyed) close()
}

/** Where a plain-HTTP request goes next, and what it carries. */
interface Outgoing {
  readonly host: string
  readonly port: number
  readonly path: string
  readonly headers: RawHeaders
  /** For a Direct Session, the lookup that gives the addresses the Guard checked. */
  readonly lookup: LookupFunction | undefined
}

/**
 * Headers as an ordered object, for a request without a Connection header and
 * with no name twice, or undefined. Node's HTTP client adds
 * `Connection: keep-alive` to a request without one, which a browser talking
 * to a proxy never sends: it sends `Proxy-Connection` instead. Node lets that
 * header be removed only from headers given as an object, which it sends in
 * order and as written, but joins repeated names in, so a request repeating
 * one keeps its raw list. Chrome repeats none in HTTP/1.1. So does a request
 * with a name made of digits, which an object would move to the front, and
 * one with `Expect`, whose headers Node sends at once, before any can be
 * removed. The object has no prototype, which would swallow a `__proto__`
 * header.
 */
const asSent = (headers: RawHeaders): Record<string, string> | undefined => {
  const seen = new Set<string>()
  const ordered: Record<string, string> = Object.create(null)
  for (let index = 0; index + 1 < headers.length; index += 2) {
    const name = headers[index] ?? ""
    const lower = name.toLowerCase()
    if (lower === "connection" || lower === "expect" || seen.has(lower) || /^\d+$/.test(name)) return undefined
    seen.add(lower)
    ordered[name] = headers[index + 1] ?? ""
  }
  return ordered
}

/**
 * The user whose connections alone a Session's port accepts, and the way to
 * read the user of a connection's socket, on the systems that tell: Linux and
 * Windows by the process that made it, macOS by a process that holds it.
 * Elsewhere `owners` is undefined, and the port accepts any connection.
 */
const userCheck = Effect.fn("Relay.userCheck")(function*(options: RelayOptions) {
  const browserUser = options.browserUser ?? process.getuid?.()
  switch (process.platform) {
    case "linux":
      return { browserUser, owners: yield* SocketTable.makeOwners(options.socketTables) }
    case "darwin":
      return {
        browserUser,
        owners: browserUser === undefined
          ? undefined
          : yield* ProcessSockets.makeOwners(browserUser, SocketCalls.libproc(options.libproc))
      }
    case "win32": {
      const { account, owners } = yield* TcpTable.makeOwners(
        options.browserAccount,
        SocketCalls.windows(options.ipHelper)
      )
      return { browserUser: account, owners }
    }
    default:
      return { browserUser, owners: undefined }
  }
})

/**
 * Builds the Relay, which applies the Guard to every request. Fails with
 * `NodeWithoutFfi` where the check of a connection's user needs Node's
 * `node:ffi` and this Node has none, as on macOS and Windows: a Relay there
 * would serve no Session.
 */
export const make = Effect.fn("Relay.make")(function*(options: RelayOptions = {}) {
  const guard = yield* Guard
  const resolve = options.resolve ?? systemResolve
  const setupTimeout = options.setupTimeout ?? "30 seconds"
  const udpAddresses = options.udpAddresses ?? UdpAssociation.wildcard
  const nameResolver = options.nameResolver === undefined
    ? undefined
    : DnsOverHttps.nameResolverAt(options.nameResolver, options.nameResolverCertificates)
  // The user whose connections alone a Session's port accepts, and the way to
  // read the user of a connection's socket, which Linux, macOS and Windows give.
  const { browserUser, owners } = yield* userCheck(options)

  // Logs a refused connection, at most once a refusal log interval for
  // each `kind`, with how many connections of that kind were refused since
  // the last time, this one included, so that another user cannot fill the
  // log by connecting again and again. There are three kinds: each user, of
  // which a machine has few; each reason a connection's user cannot be read,
  // on Linux a table that cannot be read or a connection the tables do not
  // list, on macOS process records that cannot be read, the user's
  // processes not listed, a connection no process of the browser's user
  // holds, one whose client end has closed or stopped sending, the Engine's
  // own end of the connection not listed or in a state no connection being
  // checked is in, the Engine holding more than one socket with the
  // connection's ends, and the Engine's own sockets not all read; on
  // Windows a table that cannot be read, a connection it does not list,
  // either end listed more than once, the Engine's own end not listed,
  // listed as another process's or in a state no connection being checked
  // is in, the client's end in a state no connecting client's socket is in,
  // a row with no time, a maker that has ended or whose account cannot be
  // read, and an id that names a process started since; and connections
  // closed before their check. The interval is counted in milliseconds on
  // the monotonic clock, so that a step of the wall clock, as from a time
  // sync, neither holds the next line back nor lets it come early.
  const refusals = new Map<string, { nextLog: Monotonic.Moment; refused: number }>()
  const logRefusal = Effect.fn("Relay.logRefusal")(
    function*(
      kind: string,
      level: LogLevel.Severity,
      message: string,
      annotations: Readonly<Record<string, unknown>>
    ) {
      const now = yield* Monotonic.now
      const counted = refusals.get(kind) ?? { nextLog: now, refused: 0 }
      refusals.set(kind, counted)
      counted.refused += 1
      if (now < counted.nextLog) return
      // Counted and moved on before logging, so that two refusals at one
      // moment cannot both log.
      const refused = counted.refused
      counted.refused = 0
      counted.nextLog = Monotonic.after(now, Duration.toMillis(refusalLogInterval))
      yield* Effect.logWithLevel(level)(message).pipe(Effect.annotateLogs({ ...annotations, refused }))
    }
  )

  // Whether a Session's port admits the connection from `client` to `server`,
  // its own end: whether it is the browser's own user's, which Linux tells by
  // its socket tables, macOS by the sockets the user's processes hold, and
  // Windows by its TCP table and the account of the process that made the
  // socket. A connection whose user cannot be read is not.
  const admits = owners === undefined ? undefined : Effect.fn("Relay.admits")(
    function*(client: Endpoint, server: Endpoint) {
      const user = yield* owners.ownerOf(client, server)
      if (user === browserUser) return true
      yield* logRefusal(`user ${user}`, "Warn", "The Relay refused connections from another user", { user })
      return false
    },
    Effect.catchTags({
      // The browser closes connections it no longer needs, some before their
      // check. This needs no one's attention, since no answer sent on such a
      // connection can reach anyone. On macOS only a reset comes here: a
      // close, which the check cannot tell from another user's, is warned of
      // as a connection whose user cannot be read.
      ConnectionClosed: () =>
        logRefusal("closed", "Info", "The Relay refused connections closed before their check", {}).pipe(
          Effect.as(false)
        ),
      OwnerUnknown: (error) =>
        logRefusal(
          `unreadable: ${error.reason}`,
          "Warn",
          "The Relay refused connections whose user could not be read",
          { reason: error.reason }
        ).pipe(Effect.as(false))
    })
  )

  const open = Effect.fn("Relay.open")(function*(route: Route) {
    const upstream = route._tag === "ProxySource" ? yield* parseProxySource(route.url) : undefined
    // The port's connections run in the context of the call that opened it,
    // the Fetch that prepared the Session, so its lines follow that Fetch's
    // naming of what its connections reach (`UrlNaming`). For a Fetch whose
    // texts name nothing a site chose, they are not traced either: a span of
    // theirs that fails holds the Guard's or the connection's error, whose
    // fields name the host a page sent the Session to and the addresses it
    // resolves to.
    const naming = yield* UrlNaming.Current
    const run = yield* FiberSet.makeRuntime<never, void, never>().pipe(
      naming.namesSiteText ? identity : Effect.withTracerEnabled(false)
    )
    // Every socket of this Session, so that closing it cuts them all.
    const sockets = new Set<Socket>()
    const track = (socket: Socket) => {
      // A kept-alive socket is handed to every request sent on it.
      if (sockets.has(socket)) return socket
      sockets.add(socket)
      // A socket that fails is closed. Between the steps of a request there
      // are moments when nothing else listens for its errors, and an error
      // that nothing listens for would crash the Engine.
      socket.on("error", () => socket.destroy())
      socket.on("close", () => sockets.delete(socket))
      return socket
    }
    // The sockets to sites or the Proxy Source, not the browser's own, each
    // with whether it has connected, and what the closed ones carried.
    const outward = new Map<Socket, { connected: boolean }>()
    let carriedByClosed = 0
    const trackOutward = (socket: Socket) => {
      if (!outward.has(socket)) {
        const state = { connected: !socket.connecting }
        outward.set(socket, state)
        socket.once("connect", () => {
          state.connected = true
        })
        socket.on("close", () => {
          outward.delete(socket)
          carriedByClosed += carried(socket, state.connected)
        })
      }
      return track(socket)
    }
    // The UDP associations' ways out, and what the closed ones carried over UDP.
    const ways = new Set<UdpAssociation.Way>()
    let carriedByClosedWays = 0
    const transferred = Effect.sync(() =>
      [...outward].reduce((total, [socket, { connected }]) => total + carried(socket, connected), carriedByClosed)
      + [...ways].reduce((total, way) => total + way.carried(), carriedByClosedWays)
    )

    /**
     * Connects to `target`, through the checked `addresses` when they are
     * given. The socket goes into `opened` as soon as it exists, so that the
     * caller can close it whatever happens next.
     */
    const connectTo = (
      target: Authority & { readonly addresses?: Arr.NonEmptyReadonlyArray<string> },
      opened: Set<Socket>
    ) =>
      Effect.callback<Socket, ForwardFailed>((resume) => {
        const socket = trackOutward(connect({
          host: unbracket(target.host),
          port: target.port,
          autoSelectFamily: true,
          // Without Nagle's algorithm, as Chrome's own connections to a site
          // are and as Node's HTTP client makes its own: with it, a small
          // write the browser sends while an earlier one is still
          // unacknowledged can be held until that acknowledgement, which the
          // far end may delay by 40 ms or more, as Linux does.
          noDelay: true,
          lookup: target.addresses === undefined ? undefined : checkedLookup(target.addresses)
        }))
        opened.add(socket)
        const onError = (error: Error) => resume(Effect.fail(new ForwardFailed({ reason: error.message })))
        socket.once("error", onError)
        socket.once("connect", () => {
          socket.off("error", onError)
          resume(Effect.succeed(socket))
        })
        return Effect.sync(() => socket.destroy())
      })

    // For Direct Sessions: every address a host the Guard allowed resolves to
    // must pass it too, and connections go only to those addresses, so the
    // name cannot change in between (DNS rebinding).
    const resolvedAddresses = Effect.fn("Relay.resolvedAddresses")(function*(host: string) {
      const addresses = yield* resolveChecked(guard, resolve, host)
      return yield* Option.match(addresses, {
        onNone: () => Effect.fail(new ForwardFailed({ reason: `${host} does not resolve` })),
        onSome: Effect.succeed
      })
    })

    const checkedAddresses = Effect.fn("Relay.checkedAddresses")(function*(host: string) {
      yield* guard.checkHost(host)
      return yield* resolvedAddresses(host)
    })

    // Connects to the Proxy Source, which is unreachable when that fails.
    const connectToSource = (source: Upstream, opened: Set<Socket>) =>
      connectTo(source, opened).pipe(Effect.mapError((error) => sourceFailed("unreachable")(error.reason)))

    // Asks the Proxy Source for a tunnel to `authority`, as CONNECT names it:
    // an HTTP source with `headers` and its credentials, a SOCKS5 source with
    // its credentials alone. Returns the tunnel with what followed the answer.
    const tunnelThrough = Effect.fn("Relay.tunnelThrough")(
      function*(source: Upstream, authority: string, headers: RawHeaders, opened: Set<Socket>) {
        if (source._tag === "Socks5") {
          // Checked before the source is asked, so that a target SOCKS5
          // cannot name is never counted as the source's refusal.
          const target = parseAuthority(authority)
          if (target === undefined) return yield* new ForwardFailed({ reason: `${authority} is not a host and port` })
          const endpoint = { host: unbracket(target.host), port: target.port }
          if (!Socks5.canName(endpoint)) {
            return yield* new ForwardFailed({ reason: `SOCKS5 cannot name ${target.host}` })
          }
          const socket = yield* connectToSource(source, opened)
          const { rest } = yield* Socks5.negotiate(socket, source.credentials, "connect", endpoint).pipe(
            Effect.mapError(socks5Failed)
          )
          return { socket, rest }
        }
        const socket = yield* connectToSource(source, opened)
        const lines = [`CONNECT ${authority} HTTP/1.1`]
        for (let index = 0; index + 1 < headers.length; index += 2) {
          lines.push(`${headers[index]}: ${headers[index + 1]}`)
        }
        if (source.authorization !== undefined) lines.push(`Proxy-Authorization: ${source.authorization}`)
        socket.write(`${lines.join("\r\n")}\r\n\r\n`)
        const answer = yield* readResponseHead(socket)
        if (answer.status < 200 || answer.status > 299) {
          return yield* refusedWith(answer.status)(`the proxy answered ${answer.status}`)
        }
        return { socket, rest: answer.rest }
      }
    )

    // Opens the connection a tunnel runs through: to the site for a Direct
    // Session, or to the Proxy Source, asking it for a tunnel of its own.
    const connectTunnel = Effect.fn("Relay.connectTunnel")(
      function*(req: IncomingMessage, target: Authority, opened: Set<Socket>) {
        if (upstream === undefined) {
          const addresses = yield* checkedAddresses(target.host)
          return { socket: yield* connectTo({ ...target, addresses }, opened), rest: Buffer.alloc(0) }
        }
        yield* guard.checkHost(target.host)
        // Chrome's own CONNECT request, plus the source's credentials.
        const headers = mapHeaders(
          req.rawHeaders,
          (name, value) => isProxyAuthorization(name) ? undefined : [name, value]
        )
        return yield* tunnelThrough(upstream, req.url ?? "", headers, opened)
      }
    )

    // Asks the name resolver for `name`'s addresses of `type`, over a tunnel
    // through the Proxy Source, so that the query leaves from the Exit IP.
    const askNameResolver = Effect.fn("Relay.askNameResolver")(
      function*(source: Upstream, resolver: DnsOverHttps.NameResolver, name: string, type: "A" | "AAAA") {
        // The sockets of this one exchange, closed once it is over, however it ends.
        const opened = new Set<Socket>()
        return yield* Effect.gen(function*() {
          const { socket } = yield* tunnelThrough(source, resolver.authority, ["Host", resolver.authority], opened)
          return yield* DnsOverHttps.ask(socket, resolver, name, type).pipe(
            Effect.mapError((error) => new ForwardFailed({ reason: error.reason }))
          )
        }).pipe(Effect.ensuring(Effect.sync(() => {
          for (const socket of opened) socket.destroy()
        })))
      }
    )

    // A name request's addresses, by the Session's Route, never from the
    // machine's resolver through a Proxy Source, even when the resolver fails.
    const resolveForSession = Effect.fn("Relay.resolveForSession")(function*(name: string) {
      // Resolved as the Guard read it, so that what is resolved is what it checked.
      const host = yield* guard.checkHost(name)
      // An address, which the Guard checked as one, is its own answer.
      if (isIP(host) !== 0) return [host]
      if (upstream === undefined) return yield* resolvedAddresses(host)
      if (nameResolver === undefined) {
        return yield* new ForwardFailed({ reason: "no name resolver is set for a Proxy Source" })
      }
      // Each type's addresses count on their own, so a resolver that fails
      // one query, as some fail AAAA, still gives the other's.
      const results = yield* Effect.all(
        [
          Effect.result(askNameResolver(upstream, nameResolver, host, "A")),
          Effect.result(askNameResolver(upstream, nameResolver, host, "AAAA"))
        ],
        { concurrency: 2 }
      )
      const addresses = results.flatMap((result) => Result.isSuccess(result) ? result.success : [])
      if (!Arr.isReadonlyArrayNonEmpty(addresses)) {
        const failed = results.find(Result.isFailure)
        return yield* failed === undefined ? new ForwardFailed({ reason: `${host} does not resolve` }) : failed.failure
      }
      yield* guard.checkResolved(host, addresses)
      return addresses
    })

    // Reused connections for plain HTTP, as a browser keeps them, each opened
    // as a browser opens one: trying a name's addresses in turn (RFC 8305),
    // or through a SOCKS5 source, as a tunnel to the site.
    const agent = upstream?._tag === "Socks5"
      ? new TunnelAgent((target) => {
        // The sockets this tunnel is opened with, closed again unless it opens.
        const opened = new Set<Socket>()
        return tunnelThrough(upstream, authorityOf(target), [], opened).pipe(
          Effect.timeoutOrElse({
            duration: setupTimeout,
            orElse: () => Effect.fail(new ForwardFailed({ reason: "the tunnel took too long to open" }))
          }),
          // Counted here: the request this tunnel fails sees only an `Error`
          // with its reason, not the `ForwardFailed`.
          Effect.tapError(countSourceFailure),
          Effect.map(({ socket, rest }) => {
            if (rest.length > 0) socket.unshift(rest)
            return socket
          }),
          Effect.onError(() =>
            Effect.sync(() => {
              for (const socket of opened) socket.destroy()
            })
          )
        )
      }, run)
      : new Agent({ keepAlive: true, autoSelectFamily: true })

    const answerNameRequest = Effect.fn("Relay.answerNameRequest")(
      function*(req: IncomingMessage, url: URL, res: ServerResponse) {
        const name = url.searchParams.get("name") ?? ""
        const answer = yield* resolveForSession(name).pipe(
          Effect.timeoutOrElse({
            duration: setupTimeout,
            orElse: () => Effect.fail(new ForwardFailed({ reason: "the name took too long to resolve" }))
          }),
          // A browser that gives up closes its connection, which ends the lookup.
          Effect.raceFirst(closedBy(req.socket)),
          Effect.map((addresses) => ({ status: 200, body: { addresses } })),
          Effect.tapError(countSourceFailure),
          Effect.catch((error) =>
            Effect.logInfo(
              error._tag === "ForbiddenDestination" ? "The Guard refused a name" : "A name could not be resolved"
            ).pipe(
              UrlNaming.annotateConnection("name", name, error.reason),
              Effect.as({ status: error._tag === "ForbiddenDestination" ? 403 : 502, body: {} })
            )
          )
        )
        res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" })
        res.end(JSON.stringify(answer.body))
      }
    )

    const tunnel = Effect.fn("Relay.tunnel")(function*(req: IncomingMessage, client: Duplex, head: Buffer) {
      const target = parseAuthority(req.url ?? "")
      if (target === undefined) {
        client.end("HTTP/1.1 400 Bad Request\r\n\r\n")
        return
      }
      // The sockets the tunnel is opened with, closed again unless it opens.
      const opened = new Set<Socket>()
      const connected = yield* connectTunnel(req, target, opened).pipe(
        Effect.timeoutOrElse({
          duration: setupTimeout,
          orElse: () => Effect.fail(new ForwardFailed({ reason: "the tunnel took too long to open" }))
        }),
        // A browser that gives up closes its connection, which ends the setup.
        Effect.raceFirst(closedBy(client)),
        Effect.onError(() =>
          Effect.sync(() => {
            for (const socket of opened) socket.destroy()
          })
        ),
        Effect.tapError((error) =>
          Effect.logInfo(
            error._tag === "ForbiddenDestination" ? "The Guard refused a destination" : "A tunnel could not be opened"
          ).pipe(UrlNaming.annotateConnection("destination", target.host, error.reason))
        ),
        Effect.tapError(countSourceFailure)
      )
      client.write("HTTP/1.1 200 Connection established\r\n\r\n")
      if (connected.rest.length > 0) client.write(connected.rest)
      if (head.length > 0) connected.socket.write(head)
      splice(client, connected.socket)
    }, (effect, _req, client) =>
      Effect.catch(effect, (error) =>
        // Chrome reports any answer but 200 to CONNECT as a failed tunnel, so
        // a page sees a network error, as for a closed port.
        Effect.sync(() =>
          client.end(
            error._tag === "ForbiddenDestination"
              ? "HTTP/1.1 403 Forbidden\r\n\r\n"
              : "HTTP/1.1 502 Bad Gateway\r\n\r\n"
          )
        )))

    // Sends a plain-HTTP request on and its answer back. The exchange is over
    // when the answer has reached the browser, or when the browser leaves
    // first, which abandons the request.
    const exchange = (req: IncomingMessage, res: ServerResponse, outgoing: Outgoing) =>
      Effect.callback<void, ForwardFailed>((resume) => {
        let over = false
        let current: ClientRequest | undefined
        // Stops a tunnel still opening for this exchange once it is over, as
        // a connection still opening closes with a request that is destroyed.
        const abandoned = new AbortController()
        const finish = (result: Effect.Effect<void, ForwardFailed>) => {
          over = true
          resume(result)
        }
        const send = (repeatable: boolean) => {
          const ordered = asSent(outgoing.headers)
          const outbound = request({
            host: outgoing.host,
            port: outgoing.port,
            method: req.method ?? "GET",
            path: outgoing.path,
            headers: ordered ?? outgoing.headers,
            lookup: outgoing.lookup,
            maxHeaderSize,
            setHost: false,
            agent,
            ...abandonedBy(abandoned.signal)
          })
          // Only the headers the browser sent, and the Proxy Source's credentials.
          if (ordered !== undefined) outbound.removeHeader("connection")
          current = outbound
          outbound.on("socket", trackOutward)
          outbound.on("response", (response) => {
            // A 407 comes from the Proxy Source, refusing its credentials, not
            // from the site. Passed on, it would read as the Relay asking the
            // browser for credentials.
            if (upstream?._tag === "Http" && response.statusCode === 407) {
              outbound.destroy()
              finish(Effect.fail(sourceFailed("credentials")("the proxy refused the credentials")))
              return
            }
            res.writeHead(response.statusCode ?? 502, response.statusMessage, response.rawHeaders)
            // Node holds a head until the body's first write. Sending it now
            // gives the browser the answer when the site sends it, as a
            // direct connection does, even when the body is slow or never
            // comes.
            res.flushHeaders()
            // Ends the answer when the site's ends, and cuts both when either
            // side fails, so the browser never waits on a dead answer.
            pipeline(response, res, (error) => {
              if (error instanceof Error) finish(Effect.fail(new ForwardFailed({ reason: error.message })))
            })
          })
          outbound.on("error", (error) => {
            if (over) return
            if (repeatable && outbound.reusedSocket && !res.headersSent) {
              send(false)
              return
            }
            // An HTTP source is the one place such a request connects to.
            finish(Effect.fail(
              upstream?._tag === "Http" && failedToConnect(error)
                ? sourceFailed("unreachable")(error.message)
                : new ForwardFailed({ reason: error.message })
            ))
          })
          if (repeatable) {
            outbound.end()
          } else {
            req.pipe(outbound)
          }
        }
        const leave = () => {
          if (!res.writableFinished) current?.destroy()
          abandoned.abort()
          finish(Effect.void)
        }
        res.once("close", leave)
        // The browser may have left while the request was prepared, such as
        // while its site's name resolved, before this listened. Then nothing
        // is sent, and no answer is piped into the closed connection, which
        // would throw where nothing catches it.
        if (res.destroyed) leave()
        else send(isRepeatable(req))
        return Effect.sync(() => {
          over = true
          current?.destroy()
          abandoned.abort()
        })
      })

    const forward = Effect.fn("Relay.forward")(function*(req: IncomingMessage, res: ServerResponse) {
      const target = req.url ?? ""
      const url = yield* proxyRequestUrl(target)
      if (url.hostname === nameRequestHost && req.headers[nameRequestHeader] !== undefined) {
        yield* answerNameRequest(req, url, res)
        return
      }
      const port = url.port === "" ? 80 : Number(url.port)
      const outgoing = yield* Effect.gen(function*() {
        if (upstream === undefined) {
          const addresses = yield* checkedAddresses(url.hostname)
          const direct: Outgoing = {
            host: unbracket(url.hostname),
            port,
            path: originForm(target),
            headers: withoutProxy(req.rawHeaders),
            lookup: checkedLookup(addresses)
          }
          return direct
        }
        yield* guard.checkHost(url.hostname)
        if (upstream._tag === "Socks5") {
          // To the site itself, as for Direct, over the agent's tunnel to it.
          const socks: Outgoing = {
            host: unbracket(url.hostname),
            port,
            path: originForm(target),
            headers: withoutProxy(req.rawHeaders),
            lookup: undefined
          }
          return socks
        }
        const headers = mapHeaders(
          req.rawHeaders,
          (name, value) => isProxyAuthorization(name) ? undefined : [name, value]
        )
        if (upstream.authorization !== undefined) headers.push("Proxy-Authorization", upstream.authorization)
        const proxied: Outgoing = { host: upstream.host, port: upstream.port, path: target, headers, lookup: undefined }
        return proxied
      }).pipe(
        Effect.tapError((error) =>
          Effect.logInfo(
            error._tag === "ForbiddenDestination" ? "The Guard refused a destination" : "A request could not be sent"
          ).pipe(UrlNaming.annotateConnection("destination", url.hostname, error.reason))
        )
      )
      yield* exchange(req, res, outgoing).pipe(Effect.tapError(countSourceFailure))
    }, (effect, req) =>
      // Any failure closes the connection. Before the site's head has been
      // passed on, it closes with no head on it, so the browser reads a
      // network error, or tries again, rather than an HTTP status it could
      // read; after it, the answer is cut short, as on a direct connection.
      Effect.catch(effect, () => Effect.sync(() => req.socket.destroy())))

    // Asks the HTTP source for a CONNECT-UDP tunnel to `target` (RFC 9298),
    // and returns it once the source has switched to it, with what followed
    // its answer.
    const connectUdpThrough = Effect.fn("Relay.connectUdpThrough")(
      function*(source: Upstream & { readonly _tag: "Http" }, target: Endpoint, opened: Set<Socket>) {
        const socket = yield* connectToSource(source, opened)
        socket.write(ConnectUdp.requestHead(target, authorityOf(source), source.authorization))
        const answer = yield* readResponseHead(socket)
        const upgrade = /^upgrade:[ \t]*(\S+)[ \t]*$/im.exec(answer.head)?.[1]?.toLowerCase()
        if (answer.status !== 101 || upgrade !== ConnectUdp.upgradeToken) {
          // A switch to anything but CONNECT-UDP breaks the protocol.
          const failure = answer.status === 101 ? sourceFailed("refused") : refusedWith(answer.status)
          return yield* failure(`the proxy answered ${answer.status} to CONNECT-UDP`)
        }
        return { socket, rest: answer.rest }
      }
    )

    // Asks the SOCKS5 source for a UDP relay, which lasts as long as the
    // connection asking, and returns that connection with the relay's address.
    const associateThrough = Effect.fn("Relay.associateThrough")(
      function*(source: Upstream & { readonly _tag: "Socks5" }, opened: Set<Socket>) {
        const control = yield* connectToSource(source, opened)
        // The address the Relay sends from is not known before it sends.
        const { bound } = yield* Socks5.negotiate(control, source.credentials, "udpAssociate", {
          host: "0.0.0.0",
          port: 0
        }).pipe(Effect.mapError(socks5Failed))
        if (bound.port === 0) return yield* sourceFailed("refused")("the proxy named no port for its UDP relay")
        return { control, relay: { host: yield* relayAddress(bound.host, control), port: bound.port } }
      }
    )

    // The address of a SOCKS5 source's UDP relay, as the source named it,
    // a name resolved on the machine, as the source's own name is.
    const relayAddress = Effect.fn("Relay.relayAddress")(function*(host: string, control: Socket) {
      const relay = Socks5.relayAddress(host, control.remoteAddress)
      if (relay === undefined) return yield* sourceFailed("refused")("the proxy's address is unknown")
      if (relay._tag === "Address") return relay.address
      const [first] = yield* resolve(relay.name)
      if (first === undefined) {
        return yield* sourceFailed("refused")(`the proxy's UDP relay, ${relay.name}, does not resolve`)
      }
      return first
    })

    // The way an association's datagrams leave by the Session's Route.
    const openWay = Effect.fn("Relay.openWay")(function*(opened: Set<Socket>) {
      if (upstream === undefined) return yield* UdpAssociation.fromMachine(udpAddresses)
      if (upstream._tag === "Socks5") {
        const { control, relay } = yield* associateThrough(upstream, opened)
        return yield* UdpAssociation.throughSocks5(control, relay, udpAddresses)
      }
      const source = upstream
      return yield* UdpAssociation.throughTunnels((peer) => {
        // The sockets this tunnel is opened with, closed again unless it opens.
        const tunnelOpened = new Set<Socket>()
        return connectUdpThrough(source, peer, tunnelOpened).pipe(
          Effect.timeoutOrElse({
            duration: setupTimeout,
            orElse: () => Effect.fail(new ForwardFailed({ reason: "the tunnel took too long to open" }))
          }),
          // Counted here: the association goes on without this peer, and
          // nothing after it sees the failure.
          Effect.tapError(countSourceFailure),
          Effect.onError(() =>
            Effect.sync(() => {
              for (const socket of tunnelOpened) socket.destroy()
            })
          )
        )
      })
    })

    // The Guard's verdict on each peer an association names, kept, since a
    // peer's datagrams come many times a second. A page naming ever more
    // peers starts the list afresh.
    const verdicts = new Map<string, boolean>()
    const allowedPeer = (address: string) => {
      const known = verdicts.get(address)
      if (known !== undefined) return Effect.succeed(known)
      return guard.checkAddress(address).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
        Effect.tap((allowed) =>
          Effect.sync(() => {
            if (verdicts.size >= 4096) verdicts.clear()
            verdicts.set(address, allowed)
          })
        )
      )
    }

    const associate = Effect.fn("Relay.associate")(function*(client: Duplex, head: Buffer) {
      // The sockets the way is opened with, closed with the association.
      const opened = new Set<Socket>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const socket of opened) socket.destroy()
        })
      )
      const way = yield* openWay(opened).pipe(
        Effect.timeoutOrElse({
          duration: setupTimeout,
          orElse: () => Effect.fail(new ForwardFailed({ reason: "the way out took too long to open" }))
        }),
        // A browser that gives up closes its connection, which ends the setup.
        Effect.raceFirst(closedBy(client)),
        Effect.tapError((error) =>
          Effect.logInfo("A UDP association could not be opened").pipe(Effect.annotateLogs({ reason: error.reason }))
        ),
        Effect.tapError(countSourceFailure)
      )
      ways.add(way)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ways.delete(way)
          carriedByClosedWays += way.carried()
        })
      )
      yield* UdpAssociation.serve(client, head, way, allowedPeer)
    }, (effect, client) =>
      effect.pipe(
        // The browser's socket reads any answer but 101 as a failed association.
        Effect.catch(() => Effect.sync(() => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"))),
        Effect.ensuring(Effect.sync(() => client.destroy())),
        Effect.scoped
      ))

    const carriesUdp = Effect.fn("Relay.carriesUdp")(function*(probe: Endpoint) {
      if (upstream === undefined) return true
      // The sockets of the question, closed once it is answered, however.
      const opened = new Set<Socket>()
      const asked: Effect.Effect<unknown, ForbiddenDestination | ForwardFailed> = upstream._tag === "Socks5"
        ? associateThrough(upstream, opened)
        : Effect.andThen(guard.checkHost(probe.host), connectUdpThrough(upstream, probe, opened))
      return yield* asked.pipe(
        Effect.as(true),
        Effect.timeoutOrElse({ duration: setupTimeout, orElse: () => Effect.succeed(false) }),
        Effect.orElseSucceed(() => false),
        Effect.ensuring(Effect.sync(() => {
          for (const socket of opened) socket.destroy()
        }))
      )
    })

    // Serves the connections the port admits, which it hands over.
    const server = createServer({ maxHeaderSize })
    server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
      run(tunnel(req, client, head))
    })
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      run(forward(req, res))
    })
    // A UDP association, from the browser itself: no page can send an
    // origin-form request on this port. Other upgrade requests outside a
    // tunnel, and malformed requests, are not served.
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (isUdpAssociation(req)) run(associate(socket, head))
      else socket.destroy()
    })
    server.on("clientError", (_error: Error, socket: Duplex) => socket.destroy())
    const serve = (socket: Socket) => {
      server.emit("connection", socket)
      socket.resume()
    }

    // The port. Each connection waits, unread, until it is known to be the
    // browser's user's, where that is checked, and one that is not is closed
    // unread, with no answer, so that nothing another process sends is read.
    // Node applies its limits on the time a request's head and body may take
    // to arrive only to connections an HTTP server accepts itself, so these
    // have none, and a long upload is not cut short. On Linux, macOS and
    // Windows they are the browser's own; elsewhere they are any local
    // process's, which could already use the Session's Route. Node's HTTP
    // server also turns Nagle's algorithm off on the connections it accepts,
    // as Chrome does on its own connections to a site, so it is turned off
    // here. With it on, a small write sent while an earlier one is still
    // unacknowledged, such as an answer's body after its head, can be held
    // until that acknowledgement, which the browser's end may delay by 40 ms
    // or more, as Linux does.
    const listener = createListener({ pauseOnConnect: true, noDelay: true }, (socket) => {
      track(socket)
      if (admits === undefined) {
        serve(socket)
        return
      }
      // Read now: a socket that has closed no longer has its ends.
      const client = { host: socket.remoteAddress ?? "", port: socket.remotePort ?? 0 }
      const local = { host: socket.localAddress ?? "", port: socket.localPort ?? 0 }
      run(
        admits(client, local).pipe(Effect.map((admitted) => {
          if (admitted) serve(socket)
          else socket.destroy()
        }))
      )
    })

    const port = yield* Effect.acquireRelease(
      Effect.callback<number, RelayUnavailable>((resume) => {
        listener.once("error", (error) => resume(Effect.fail(new RelayUnavailable({ reason: error.message }))))
        listener.listen(0, "127.0.0.1", () => {
          const address = listener.address()
          resume(
            address === null || typeof address === "string"
              ? Effect.fail(new RelayUnavailable({ reason: "no port was assigned" }))
              : Effect.succeed(address.port)
          )
        })
      }),
      () =>
        Effect.sync(() => {
          listener.close()
          agent.destroy()
          for (const socket of sockets) socket.destroy()
        })
    )
    const relayPort: RelayPort = { port, proxyServer: `http://127.0.0.1:${port}`, transferred, carriesUdp }
    return relayPort
  })

  return Relay.of({ open })
})

/** The Relay as a Layer, for the Engine to provide. */
export const layer = (options: RelayOptions = {}) => Layer.effect(Relay, make(options))

// Re-exported for callers that handle the Guard's refusals, and for those that set a name resolver.
export { ForbiddenDestination }
export { NameResolverUrl } from "./DnsOverHttps.ts"
