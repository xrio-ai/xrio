// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { described, elsewhere, hostOf, proxyHosts, read } from "./Destinations.ts"

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))
const V4 = Schema.Tuple([Byte, Byte, Byte, Byte])
const Group = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff }))
const V6 = Schema.Array(Group).check(Schema.isBetweenLength(8, 8))
// Never two hyphens together, which would make an internationalized label URL refuses, such as `xn--a`.
const Label = Schema.String.check(Schema.isPattern(/^[a-z](?:-?[\da-z]){1,11}$/))
const Name = Schema.Array(Label).check(Schema.isBetweenLength(2, 4))

/** An IPv6 address written in full, with upper-case digits, as no URL writes it. */
const inFull = (groups: ReadonlyArray<number>) => groups.map((group) => group.toString(16).toUpperCase()).join(":")

/** An IPv6 address as a URL writes it: lower-cased, in its shortest form. */
const shortest = (groups: ReadonlyArray<number>) => new URL(`http://[${inFull(groups)}]`).hostname.slice(1, -1)

describe("hostOf", () => {
  it.prop("reads any IPv4 address, bare, with a port or in a URL", [V4, Port], ([bytes, port]) => {
    const address = bytes.join(".")
    for (const value of [address, `${address}:${port}`, `https://${address}:${port}/path?query`]) {
      assert.strictEqual(hostOf(value), address, value)
    }
  })

  it.prop("reads any IPv6 address, bare, bracketed with a port or in a URL, in its shortest form", [V6, Port], (
    [groups, port]
  ) => {
    const address = inFull(groups)
    for (const value of [address, `[${address}]:${port}`, `https://[${address}]:${port}/path`]) {
      assert.strictEqual(hostOf(value), shortest(groups), value)
    }
  })

  it.prop("reads any name, with a port, in a URL or as DNS writes it, lower-cased", [Name, Port], ([labels, port]) => {
    const name = labels.join(".")
    for (const value of [name, `${name.toUpperCase()}:${port}`, `wss://${name}:${port}/`, `${name}.`]) {
      assert.strictEqual(hostOf(value), name, value)
    }
  })

  it("reads no host where none is named", () => {
    for (const value of ["", "direct://", "a b", "https://", "/path", "user@example.test", "[not an address]:1"]) {
      assert.isUndefined(hostOf(value), value)
    }
  })
})

/** A proxy's host as generated: an IPv4 address, an IPv6 address or a name. */
const ProxyHost = Schema.Union([
  Schema.Struct({ v4: V4 }),
  Schema.Struct({ v6: V6 }),
  Schema.Struct({ name: Name })
])

/** A proxy's host as a list or a URL writes it, and as `hostOf` reads it. */
const proxyHost = (host: typeof ProxyHost.Type) =>
  "v4" in host
    ? { written: host.v4.join("."), read: host.v4.join(".") }
    : "v6" in host
    ? { written: `[${inFull(host.v6)}]`, read: shortest(host.v6) }
    : { written: host.name.join("."), read: host.name.join(".") }

const ListKeyword = Schema.Literals(["PROXY", "HTTPS", "SOCKS", "SOCKS5", "QUIC"])
const ChainScheme = Schema.Literals(["http", "https", "socks5", "quic"])

describe("proxyHosts", () => {
  it.prop("reads any list's proxies, IPv4, IPv6 or named, with or without a direct route last", [
    Schema.Array(Schema.Tuple([ListKeyword, ProxyHost, Port])),
    Schema.Boolean
  ], ([proxies, direct]) => {
    const list = proxies.map(([keyword, host, port]) => `${keyword} ${proxyHost(host).written}:${port}`)
    assert.deepStrictEqual(
      proxyHosts([...list, ...(direct ? ["DIRECT"] : [])].join("; ")),
      proxies.map(([, host]) => proxyHost(host).read)
    )
  })

  it.prop("reads any chain's proxies, IPv4, IPv6 or named", [
    Schema.Array(Schema.Tuple([ChainScheme, ProxyHost, Port])).check(Schema.isMinLength(1))
  ], ([proxies]) => {
    const chain = `[${
      proxies.map(([scheme, host, port]) => `${scheme}://${proxyHost(host).written}:${port}`).join(", ")
    }]`
    assert.deepStrictEqual(proxyHosts(chain), proxies.map(([, host]) => proxyHost(host).read))
  })

  it("reads the proxies of a list and of a chain, and none for a direct route", () => {
    assert.deepStrictEqual(proxyHosts("PROXY 127.0.0.1:8080; DIRECT"), ["127.0.0.1"])
    assert.deepStrictEqual(proxyHosts("HTTPS a.example:443;SOCKS5 b.example:1080"), ["a.example", "b.example"])
    assert.deepStrictEqual(proxyHosts("[http://127.0.0.1:8080]"), ["127.0.0.1"])
    assert.deepStrictEqual(proxyHosts("[https://a.example:443, https://b.example:443]"), ["a.example", "b.example"])
    assert.deepStrictEqual(proxyHosts("PROXY [2001:db8::1]:8080"), ["2001:db8::1"])
    assert.deepStrictEqual(proxyHosts("[https://[2001:db8::1]:443]"), ["2001:db8::1"])
    assert.deepStrictEqual(proxyHosts("[direct://]"), [])
    assert.deepStrictEqual(proxyHosts("DIRECT"), [])
  })

  it("reads nothing from a list that names something else", () => {
    assert.isUndefined(proxyHosts("PROXY a.example/path"))
  })
})

/** The source types of the NetLogs below, numbered by their places. */
const sourceTypes = ["NONE", "URL_REQUEST", "HTTP_STREAM_POOL_GROUP", "SOCKET", "UDP_CLIENT_SOCKET", "UDP_SOCKET"]

/** A NetLog of `events`, each an event type, a source, and parameters. */
const netLog = (
  events: ReadonlyArray<readonly [type: string, source: readonly [id: number, type: string], params?: unknown]>
) => {
  const eventTypes = [...new Set(events.map(([type]) => type))]
  return {
    constants: {
      logEventTypes: Object.fromEntries(eventTypes.map((type, index) => [type, index])),
      logSourceType: Object.fromEntries(sourceTypes.map((type, index) => [type, index])),
      logEventPhase: { PHASE_BEGIN: 1, PHASE_END: 2, PHASE_NONE: 0 },
      timeTickOffset: "0"
    },
    events: events.map(([type, [id, source], params]) => ({
      type: eventTypes.indexOf(type),
      phase: 1,
      time: "0",
      source: { id, type: sourceTypes.indexOf(source) },
      ...(params === undefined ? {} : { params })
    }))
  }
}

/** A UDP socket's two sources, `client` and `socket`, as Chromium logs them, each naming the other. */
const udpSocket = (client: number, socket: number, address: string, sends: boolean) => [
  ["SOCKET_CONNECT", [client, "UDP_CLIENT_SOCKET"], { address }] as const,
  ["SOCKET_ALIVE", [socket, "UDP_SOCKET"], {
    source_dependency: { id: client, type: sourceTypes.indexOf("UDP_CLIENT_SOCKET") }
  }] as const,
  ["UDP_CONNECT", [socket, "UDP_SOCKET"], { address }] as const,
  ["UDP_LOCAL_ADDRESS", [socket, "UDP_SOCKET"], { address: "198.51.100.7:40000" }] as const,
  ...(sends ? [["UDP_BYTES_SENT", [socket, "UDP_SOCKET"], { byte_count: 40 }] as const] : [])
]

describe("read", () => {
  it("reads a request's destinations at each layer, and its proxy", () => {
    const reading = read(netLog([
      ["URL_REQUEST_START_JOB", [1, "URL_REQUEST"], { url: "https://page.example:8443/page?q", method: "GET" }],
      ["HTTP_STREAM_POOL_GROUP_ALIVE", [2, "HTTP_STREAM_POOL_GROUP"], {
        stream_key: { destination: "https://page.example:8443" }
      }],
      ["PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST", [1, "URL_REQUEST"], { proxy_info: "PROXY 127.0.0.1:9000" }],
      ["TCP_CONNECT", [3, "SOCKET"], {
        address_list: ["127.0.0.1:9000"],
        local_address: "127.0.0.1:50000",
        remote_address: "127.0.0.1:9000"
      }],
      ["DNS_CONFIG_CHANGED", [4, "NONE"], { nameservers: ["203.0.113.53:53"] }]
    ]))
    assert.deepStrictEqual(described(reading.destinations), [
      "page.example (URL_REQUEST_START_JOB url, URL_REQUEST)",
      "page.example (HTTP_STREAM_POOL_GROUP_ALIVE stream_key.destination, HTTP_STREAM_POOL_GROUP)",
      "127.0.0.1 (PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST proxy_info, URL_REQUEST)",
      "127.0.0.1 (TCP_CONNECT address_list[], SOCKET)",
      "127.0.0.1 (TCP_CONNECT remote_address, SOCKET)"
    ])
    assert.deepStrictEqual(reading.unread, [])
    assert.deepStrictEqual(elsewhere(reading, ["page.example"]), [])
    assert.deepStrictEqual(described(elsewhere(reading, ["other.example"])), [
      "page.example (URL_REQUEST_START_JOB url, URL_REQUEST)",
      "page.example (HTTP_STREAM_POOL_GROUP_ALIVE stream_key.destination, HTTP_STREAM_POOL_GROUP)"
    ])
  })

  it("tells a UDP socket that only connected from one that sent, by either of its sources", () => {
    const reading = read(netLog([
      ...udpSocket(10, 11, "[2001:4860:4860::8888]:443", false),
      ...udpSocket(12, 13, "203.0.113.53:53", true)
    ]))
    assert.deepStrictEqual(described(reading.connectedOnly), [
      "2001:4860:4860::8888 (SOCKET_CONNECT address, UDP_CLIENT_SOCKET)",
      "2001:4860:4860::8888 (UDP_CONNECT address, UDP_SOCKET)"
    ])
    assert.deepStrictEqual(described(elsewhere(reading, [])), [
      "203.0.113.53 (SOCKET_CONNECT address, UDP_CLIENT_SOCKET)",
      "203.0.113.53 (UDP_CONNECT address, UDP_SOCKET)"
    ])
    // A socket's own address, though its field is named as destinations are.
    assert.deepStrictEqual(reading.unread, [])
  })

  it("leaves no field naming a destination unread: one of another shape, or of an event it does not know", () => {
    const reading = read(netLog([
      ["URL_REQUEST_START_JOB", [1, "URL_REQUEST"], { url: 42 }],
      ["TCP_CONNECT_ATTEMPT", [2, "SOCKET"], { address: "somewhere else" }],
      ["A_LATER_EVENT", [3, "URL_REQUEST"], { nested: { url: "https://later.example/" } }]
    ]))
    assert.deepStrictEqual(reading.destinations, [])
    assert.deepStrictEqual(reading.unread, [
      { event: "URL_REQUEST_START_JOB", field: "url", value: 42 },
      { event: "TCP_CONNECT_ATTEMPT", field: "address", value: "somewhere else" },
      { event: "A_LATER_EVENT", field: "nested.url", value: "https://later.example/" }
    ])
  })

  it("leaves no field naming a destination unread when it holds an object or a list", () => {
    const reading = read(netLog([
      ["URL_REQUEST_START_JOB", [1, "URL_REQUEST"], { url: { value: "https://unexpected.example/" } }],
      ["REQUEST_ALIVE", [2, "URL_REQUEST"], { url: {} }],
      ["UDP_CONNECT", [3, "UDP_SOCKET"], { address: [] }],
      ["A_LATER_EVENT", [4, "URL_REQUEST"], { host: { name: "later.example" } }]
    ]))
    assert.deepStrictEqual(reading.destinations, [])
    assert.deepStrictEqual(reading.unread, [
      { event: "URL_REQUEST_START_JOB", field: "url", value: { value: "https://unexpected.example/" } },
      { event: "REQUEST_ALIVE", field: "url", value: {} },
      { event: "UDP_CONNECT", field: "address", value: [] },
      { event: "A_LATER_EVENT", field: "host", value: { name: "later.example" } }
    ])
  })

  it("leaves no list or object on the way to a destination field unread when it is the other, or neither", () => {
    const reading = read(netLog([
      ["TCP_CONNECT", [1, "SOCKET"], { address_list: { value: "203.0.113.9:443" } }],
      ["TCP_CONNECT", [2, "SOCKET"], { address_list: {} }],
      ["QUIC_SESSION_ORIGIN_FRAME_RECEIVED", [3, "QUIC_SESSION"], { origins: { value: "https://other.example" } }],
      ["HTTP_STREAM_POOL_GROUP_ALIVE", [4, "HTTP_STREAM_POOL_GROUP"], { stream_key: "page.example:443" }],
      ["TCP_CONNECT", [5, "SOCKET"], { address_list: [] }]
    ]))
    assert.deepStrictEqual(reading.destinations, [])
    assert.deepStrictEqual(reading.unread, [
      { event: "TCP_CONNECT", field: "address_list", value: { value: "203.0.113.9:443" } },
      { event: "TCP_CONNECT", field: "address_list", value: {} },
      { event: "QUIC_SESSION_ORIGIN_FRAME_RECEIVED", field: "origins", value: { value: "https://other.example" } },
      { event: "HTTP_STREAM_POOL_GROUP_ALIVE", field: "stream_key", value: "page.example:443" }
    ])
  })
})
