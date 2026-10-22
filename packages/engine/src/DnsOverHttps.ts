// SPDX-License-Identifier: AGPL-3.0-only
/**
 * DNS over HTTPS (RFC 8484), as the Relay uses it: one query to a name
 * resolver over a connection the caller already holds, such as a tunnel
 * through a Proxy Source.
 */
import { Effect, Schema } from "effect"
import { request } from "node:http"
import { isIP } from "node:net"
import type { Duplex } from "node:stream"
import { connect } from "node:tls"
import * as DnsMessage from "./DnsMessage.ts"

const nameResolverFilter = Schema.makeFilter((value: string) => {
  if (value !== value.trim()) return "Expected a URL without surrounding whitespace"
  const url = URL.parse(value)
  if (url === null) return "Expected an absolute URL"
  if (url.protocol !== "https:") return "Expected an https URL, as DNS over HTTPS is"
  if (url.username !== "" || url.password !== "") return "Expected a URL without a user name or password"
  return undefined
})

/** The address of a DNS-over-HTTPS server: an absolute `https:` URL without credentials. */
export const NameResolverUrl = Schema.String.check(nameResolverFilter).pipe(Schema.brand("NameResolverUrl"))
export type NameResolverUrl = typeof NameResolverUrl.Type

/** A DNS-over-HTTPS server, as the Relay reaches it. */
export interface NameResolver {
  /** Its host: a name, or an address, an IPv6 one without brackets. */
  readonly host: string
  readonly port: number
  /** `host:port` as CONNECT names it, an IPv6 address in brackets. */
  readonly authority: string
  /** The Host header: the URL's host, with its port unless it is 443. */
  readonly hostHeader: string
  readonly path: string
  readonly query: URLSearchParams
  /** Certificates to trust for it in place of the system's, such as a test's. */
  readonly certificates: string | undefined
}

/** The resolver at `url`, trusting `certificates` for it when given. */
export const nameResolverAt = (url: NameResolverUrl, certificates?: string): NameResolver => {
  const parsed = new URL(url)
  const port = parsed.port === "" ? 443 : Number(parsed.port)
  // The URL parser keeps an IPv6 host in brackets.
  const host = parsed.hostname.startsWith("[") ? parsed.hostname.slice(1, -1) : parsed.hostname
  return {
    host,
    port,
    authority: `${parsed.hostname}:${port}`,
    hostHeader: parsed.host,
    path: parsed.pathname,
    query: parsed.searchParams,
    certificates
  }
}

/** A name resolver gave no answer: it failed, or what it sent was not one. */
export class DnsOverHttpsFailed extends Schema.TaggedError<DnsOverHttpsFailed>()("DnsOverHttpsFailed", {
  reason: Schema.String
}) {}

// A DNS message over UDP is at most 64 KiB, and no answer about one name's
// addresses comes near that; a longer one is not an answer to this query.
const maxAnswerBytes = 64 * 1024

/**
 * Asks `resolver`, over `connection`, for the addresses of `type` that `name`
 * has: TLS inside the connection, with the certificate checked against the
 * resolver's host, whether a name or an address, then one GET. The
 * connection stays the caller's to close.
 */
export const ask = Effect.fn("DnsOverHttps.ask")(function*(
  connection: Duplex,
  resolver: NameResolver,
  name: string,
  type: DnsMessage.AddressType
) {
  const message = DnsMessage.query(name, type)
  if (message === undefined) return yield* new DnsOverHttpsFailed({ reason: `${name} is not a name DNS can carry` })
  const query = new URLSearchParams(resolver.query)
  query.set("dns", Buffer.from(message).toString("base64url"))
  const answer = yield* Effect.callback<Buffer, DnsOverHttpsFailed>((resume) => {
    const fail = (reason: string) => resume(Effect.fail(new DnsOverHttpsFailed({ reason })))
    // Without an agent the request goes over this connection alone: an
    // agent would open one of its own, resolving the host on the machine.
    const outbound = request({
      path: `${resolver.path}?${query.toString()}`,
      headers: { host: resolver.hostHeader, accept: "application/dns-message" },
      setHost: false,
      createConnection: () =>
        connect({
          socket: connection,
          // The certificate is checked against `host`; a server name is sent
          // only for a name, never for an address (RFC 6066, section 3).
          host: resolver.host,
          ...(isIP(resolver.host) === 0 ? { servername: resolver.host } : {}),
          ...(resolver.certificates === undefined ? {} : { ca: resolver.certificates }),
          ALPNProtocols: ["http/1.1"]
        })
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        fail(`the name resolver answered ${response.statusCode}`)
        return
      }
      const chunks: Array<Buffer> = []
      let length = 0
      response.on("data", (chunk: Buffer) => {
        length += chunk.length
        if (length > maxAnswerBytes) {
          outbound.destroy()
          fail("the name resolver's answer is too long")
          return
        }
        chunks.push(chunk)
      })
      response.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))))
      response.on("error", (error) => fail(error.message))
    })
    outbound.on("error", (error) => fail(error.message))
    outbound.end()
    return Effect.sync(() => outbound.destroy())
  })
  const found = DnsMessage.addresses(answer, type)
  if (found === undefined) return yield* new DnsOverHttpsFailed({ reason: "the name resolver's answer is not one" })
  return found
})
