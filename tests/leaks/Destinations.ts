// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import { isIP } from "node:net"
import type { NetLog } from "../parity/NetLog.ts"
import { isLoopback } from "./Sockets.ts"

/**
 * How a field names a destination:
 *
 * - `host`: a URL, an endpoint such as `198.51.100.7:443` or
 *   `[2001:db8::7]:443`, a host and port, or a bare host or address;
 * - `proxies`: a proxy list or chain, such as `PROXY 127.0.0.1:8080; DIRECT`
 *   or `[http://127.0.0.1:8080]`, naming the proxies a request goes through.
 */
type Kind = "host" | "proxies"

/**
 * The fields of the network service's events that name where it went, or
 * was asked to go, by event type and then by path, `[]` standing for each
 * element of a list. Every connection and datagram shows in the transport
 * events here (`TCP_CONNECT`, `UDP_CONNECT`, `UDP_BYTES_SENT`), and the
 * higher layers name what asked for it, even through a proxy. A hostname
 * elsewhere, such as in a certificate, a header or a redirect's `location`,
 * names no contact by itself: a redirect followed starts a request job of
 * its own.
 */
const destinationFields: Readonly<Record<string, Readonly<Record<string, Kind>>>> = {
  // What was requested, and the streams and sessions opened for it.
  URL_REQUEST_START_JOB: { url: "host" },
  REQUEST_ALIVE: { url: "host" },
  CORS_REQUEST: { url: "host" },
  HTTP_STREAM_JOB_CONTROLLER: { url: "host" },
  HTTP_STREAM_JOB: { destination: "host", logical_destination: "host" },
  HTTP_STREAM_POOL_JOB_CONTROLLER_ALIVE: { origin_destination: "host", alternative_destination: "host" },
  HTTP_STREAM_POOL_GROUP_ALIVE: { "stream_key.destination": "host" },
  HTTP2_SESSION: { host: "host", proxy: "proxies" },
  HTTP2_SESSION_RECV_ACCEPT_CH: { origin: "host" },
  HTTP_SERVER_PROPERTIES_UPDATE_PREFS: { "servers[].server": "host", "supports_quic.address": "host" },
  QUIC_SESSION_POOL_JOB: { host: "host", proxy_chain: "proxies" },
  QUIC_SESSION: { host: "host", proxy_chain: "proxies" },
  QUIC_SESSION_POOL_CANNOT_POOL_WITH_EXISTING_SESSIONS: { destination: "host" },
  QUIC_SESSION_POOL_USE_EXISTING_SESSION: { destination: "host" },
  QUIC_ACCEPT_CH_FRAME_RECEIVED: { origin: "host" },
  QUIC_SESSION_ORIGIN_FRAME_RECEIVED: { "origins[]": "host" },
  CERT_VERIFIER_JOB: { host: "host" },
  CERT_VERIFY_PROC: { host: "host" },
  TRANSPORT_SECURITY_STATE_SHOULD_UPGRADE_TO_SSL: { host: "host" },
  // The proxies requests went through.
  HTTP_STREAM_JOB_CONTROLLER_PROXY_SERVER_RESOLVED: { proxy_chain: "proxies" },
  PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST: { proxy_info: "proxies" },
  // Names resolved, and what they resolved to.
  HOST_RESOLVER_MANAGER_REQUEST: { host: "host" },
  HOST_RESOLVER_MANAGER_JOB: { host: "host" },
  HOST_RESOLVER_MANAGER_CACHE_HIT: { "results.ip_endpoints[].endpoint_address": "host" },
  HOST_RESOLVER_DNS_TASK: { "results[].endpoints[].address": "host" },
  HOST_RESOLVER_DNS_TASK_EXTRACTION_RESULTS: { "results[].endpoints[].address": "host" },
  HOST_RESOLVER_SERVICE_ENDPOINTS_UPDATED: {
    "endpoints[].ipv4_endpoints[].address": "host",
    "endpoints[].ipv6_endpoints[].address": "host"
  },
  DNS_TRANSACTION: { hostname: "host" },
  DNS_TRANSACTION_QUERY: { qname: "host" },
  // Connections and datagrams.
  TCP_CONNECT: { "address_list[]": "host", remote_address: "host" },
  TCP_CONNECT_ATTEMPT: { address: "host" },
  TCP_CONNECT_JOB_CONNECTOR_CONNECT_START: { address: "host" },
  SOCKET_CONNECT: { address: "host" },
  UDP_CONNECT: { address: "host" },
  UDP_BYTES_SENT: { address: "host" },
  UDP_BYTES_RECEIVED: { address: "host" },
  QUIC_SESSION_PACKET_RECEIVED: { peer_address: "host" },
  QUIC_SESSION_POOL_ASYNC_DNS_JOB_ATTEMPT_STARTED: { ip_endpoint: "host" },
  QUIC_SESSION_POOL_ASYNC_DNS_JOB_CONNECTOR_SETTLED_JOB: { ip_endpoint: "host" }
}

/** Fields of a name the table above uses, which name no destination here: a UDP socket's own address. */
const notDestinations: Readonly<Record<string, ReadonlySet<string>>> = {
  UDP_LOCAL_ADDRESS: new Set(["address"])
}

/** The last part of a path: its field's own name. */
const leaf = (path: string) => path.slice(path.lastIndexOf(".") + 1).replace(/\[\]$/, "")

/** The names the fields above go by, which mark a field as naming a destination wherever it appears. */
const destinationNames: ReadonlySet<string> = new Set(
  Object.values(destinationFields).flatMap((fields) => Object.keys(fields).map(leaf))
)

/**
 * The host `value` names: a URL's, an endpoint's or a host and port's, or a
 * bare host or address. It is written as a URL writes it, lower-cased and
 * an IPv6 address in its shortest form, but without brackets, and a name
 * without its final dot. Undefined for anything else, a URL without a host
 * such as `direct://` included.
 */
export const hostOf = (value: string): string | undefined => {
  const written = /^[a-z][\d+.a-z-]*:\/\//i.test(value)
    ? URL.parse(value)?.hostname
    : isIP(value) === 6
    ? `[${value}]`
    : (/^(\[[\d.:a-f]+\])(?::\d+)?$/i.exec(value) ?? /^([^\s/:@[\]]+)(?::\d+)?$/.exec(value))?.[1]
  const host = written === undefined || written === "" ? undefined : URL.parse(`http://${written}`)?.hostname
  return host?.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "")
}

/** Keywords a proxy list writes before each proxy, or for none. */
const proxyKeywords = new Set(["proxy", "https", "http", "socks", "socks4", "socks5", "quic", "direct", "direct://"])

/**
 * The hosts of the proxies a proxy list or chain names, or undefined if it
 * names something else as well. A list writes each proxy after its keyword,
 * as `PROXY 127.0.0.1:8080; DIRECT`; a chain writes its proxies' URLs in
 * brackets, as `[https://a.example:443, https://b.example:443]`. Either
 * writes an IPv6 address in brackets of its own.
 */
export const proxyHosts = (value: string): ReadonlyArray<string> | undefined => {
  const hosts: Array<string> = []
  for (const word of value.trim().replace(/^\[(.*)\]$/, "$1").split(/[\s;,]+/)) {
    if (word === "" || proxyKeywords.has(word.toLowerCase())) continue
    const host = hostOf(word)
    if (host === undefined) return undefined
    hosts.push(host)
  }
  return hosts
}

/** A destination a NetLog names: the host, and the event and field that name it. */
export interface Destination {
  readonly host: string
  readonly event: string
  readonly field: string
  /** The type of the NetLog source the event belongs to, such as `URL_REQUEST` or `UDP_SOCKET`. */
  readonly source: string
}

/** A field naming a destination that could not be read: of another shape, or of a name the table above lacks. */
interface Unread {
  readonly event: string
  readonly field: string
  readonly value: unknown
}

/** What a NetLog says of where the network service went. */
export interface Reading {
  readonly destinations: ReadonlyArray<Destination>
  /**
   * The remote ends of UDP sockets that connected and then sent nothing,
   * which contact no one: Chromium connects such sockets to read which local
   * address would reach a host, without sending to it.
   */
  readonly connectedOnly: ReadonlyArray<Destination>
  readonly unread: ReadonlyArray<Unread>
}

/** How one of `fields`, an event's destination fields, goes on below `path`: through a list, an object, or not at all. */
const below = (fields: ReadonlyArray<string>, path: string) =>
  fields.some((field) => field.startsWith(`${path}[]`))
    ? "list"
    : fields.some((field) => field.startsWith(`${path}.`))
    ? "object"
    : undefined

/**
 * Each value in `value` to read, with its path, lists' elements as `[]`:
 * every scalar, every field named as a destination is named, whatever it
 * holds, and every value on the way to one of `fields`, the event's
 * destination fields, that is not the list or object the field goes on
 * through. Such a value is read as it is, and found unreadable, rather than
 * passed through.
 */
const leaves = (
  value: unknown,
  fields: ReadonlyArray<string>,
  path = ""
): ReadonlyArray<readonly [string, unknown]> => {
  const isList = Array.isArray(value)
  const isObject = typeof value === "object" && value !== null && !isList
  const through = path === "" ? undefined : below(fields, path)
  const readAsItIs = through === "list"
    ? !isList
    : through === "object"
    ? !isObject
    : path !== "" && (fields.includes(path) || destinationNames.has(leaf(path)))
  if (readAsItIs) return [[path, value]]
  return isList
    ? value.flatMap((element) => leaves(element, fields, `${path}[]`))
    : isObject
    ? Object.entries(value).flatMap(([key, field]) => leaves(field, fields, path === "" ? key : `${path}.${key}`))
    : [[path, value]]
}

/** The events after which a UDP socket has sent, or tried to. */
const udpSends = new Set(["UDP_BYTES_SENT", "UDP_SEND_ERROR"])

/**
 * The two NetLog sources of a UDP socket: its client, which logs its
 * `SOCKET_CONNECT`, and the socket itself, which logs its `UDP_CONNECT` and
 * its sends, its `SOCKET_ALIVE` naming the client.
 */
const udpSources = new Set(["UDP_CLIENT_SOCKET", "UDP_SOCKET"])

/** An event's parameters that name the source it depends on. */
const isDependent = Schema.is(Schema.Struct({
  source_dependency: Schema.Struct({ id: Schema.Number, type: Schema.Number })
}))

/** The events by which a UDP socket connects, on either of its sources. */
const udpConnects = new Set(["UDP_CONNECT", "SOCKET_CONNECT"])

/**
 * Every destination `log` names in the fields that name them, and every such
 * field it could not read. Each event is decoded through the log's own
 * constants, so the numbers of a later Chromium are read as it wrote them.
 */
export const read = (log: typeof NetLog.Type): Reading => {
  const eventNames = new Map(Object.entries(log.constants.logEventTypes).map(([name, type]) => [type, name]))
  const sourceNames = new Map(Object.entries(log.constants.logSourceType).map(([name, type]) => [type, name]))
  // A UDP socket's sources, each by the other's ID, and those that sent.
  const pairs = new Map<number, number>()
  const sending = new Set<number>()
  for (const event of log.events) {
    const name = eventNames.get(event.type) ?? ""
    if (udpSends.has(name)) sending.add(event.source.id)
    if (name !== "SOCKET_ALIVE" || !isDependent(event.params)) continue
    const dependency = event.params.source_dependency
    if (
      udpSources.has(sourceNames.get(event.source.type) ?? "") && udpSources.has(sourceNames.get(dependency.type) ?? "")
    ) {
      pairs.set(event.source.id, dependency.id)
      pairs.set(dependency.id, event.source.id)
    }
  }
  const sent = (id: number) => sending.has(id) || sending.has(pairs.get(id) ?? id)
  const destinations: Array<Destination> = []
  const connectedOnly: Array<Destination> = []
  const unread: Array<Unread> = []
  for (const entry of log.events) {
    const event = eventNames.get(entry.type) ?? `unknown event ${entry.type}`
    const source = sourceNames.get(entry.source.type) ?? `unknown source ${entry.source.type}`
    const skipped = notDestinations[event]
    const fields = Object.keys(destinationFields[event] ?? {})
    for (const [field, value] of leaves(entry.params ?? {}, fields)) {
      if (skipped?.has(field)) continue
      const kind = destinationFields[event]?.[field]
      if (kind === undefined) {
        if (destinationNames.has(leaf(field)) || below(fields, field) !== undefined) {
          unread.push({ event, field, value })
        }
        continue
      }
      const hosts = typeof value !== "string"
        ? undefined
        : kind === "proxies"
        ? proxyHosts(value)
        : [hostOf(value)].filter((host) => host !== undefined)
      if (hosts === undefined || (kind === "host" && hosts.length === 0)) {
        unread.push({ event, field, value })
        continue
      }
      for (const host of hosts) {
        const destination = { host, event, field, source }
        if (udpConnects.has(event) && udpSources.has(source) && !sent(entry.source.id)) connectedOnly.push(destination)
        else destinations.push(destination)
      }
    }
  }
  return { destinations, connectedOnly, unread }
}

/**
 * The destinations of `reading` that are neither one of `hosts` nor a
 * loopback address: the machine itself, where the Relay and the test's
 * servers listen.
 */
export const elsewhere = (reading: Reading, hosts: ReadonlyArray<string>) => {
  const allowed = new Set(hosts.map((host) => hostOf(host)))
  return reading.destinations.filter((destination) =>
    !allowed.has(destination.host) && !(isIP(destination.host) !== 0 && isLoopback(destination.host))
  )
}

/** Destinations, each once, for a failure's message. */
export const described = (destinations: ReadonlyArray<Destination>) => [
  ...new Set(destinations.map(({ event, field, host, source }) => `${host} (${event} ${field}, ${source})`))
]
