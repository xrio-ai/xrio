// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http"
import { connect, isIPv6, type Socket } from "node:net"
import type { Duplex } from "node:stream"
import { type Ends, endsOf, key } from "./Connection.ts"
import { ReferenceSetupError } from "./Setup.ts"

/** A request as the upstream proxy received it: its method, target and raw headers, and its connection's ends. */
export interface ProxyRequest {
  readonly method: string
  /** An absolute URL for plain HTTP, or `host:port` for CONNECT. */
  readonly target: string
  readonly rawHeaders: ReadonlyArray<string>
  readonly peer: Ends
}

// The headers a proxy consumes rather than passes on.
const hopByHop = new Set(["proxy-connection", "proxy-authorization"])

/** `host:port` as CONNECT names it, with a bracketed IPv6 host unbracketed. */
export const authority = (target: string) => {
  const colon = target.lastIndexOf(":")
  return { host: target.slice(0, colon).replace(/^\[|\]$/g, ""), port: Number(target.slice(colon + 1)) }
}

/**
 * How the proxy reaches its destinations, as an exit of its own: names from a
 * fixed table rather than any resolver, and connections from its own source
 * address for each IP version. By default it resolves as the machine does and
 * connects from wherever the system picks.
 */
export interface ExitSettings {
  /** The address for each name; a name not in it is refused. */
  readonly names: ReadonlyMap<string, string>
  readonly sourceV4: string
  readonly sourceV6: string
}

/**
 * Serves an HTTP proxy on a free port of 127.0.0.1 while the scope is open,
 * which records each request as it arrives and then forwards it: plain HTTP
 * to its destination, CONNECT as a tunnel. It asks for no credentials, so a
 * browser configured with it sends none, while the Relay sends its Proxy
 * Source's.
 */
export const serveProxy = Effect.fn("UpstreamProxy.serveProxy")(function*(
  received: (request: ProxyRequest) => void,
  exit?: ExitSettings
) {
  // Where a destination is reached from: its address and the source address,
  // as `exit` decides, or undefined for a name `exit` does not know.
  const reach = (host: string): { host: string; localAddress?: string } | undefined => {
    if (exit === undefined) return { host }
    const address = /^[\d.]+$/.test(host) || isIPv6(host) ? host : exit.names.get(host.toLowerCase())
    if (address === undefined) return undefined
    return { host: address, localAddress: isIPv6(address) ? exit.sourceV6 : exit.sourceV4 }
  }
  const sockets = new Set<Socket | Duplex>()
  // The proxy's own connections onward, open now, by their ends, so that a
  // fixture can tell what came through the proxy from what came straight
  // from elsewhere in this process, such as the Relay.
  const outbound = new Set<string>()
  const seen = new WeakSet<Socket>()
  const onward = (socket: Socket) => {
    // A connection kept alive carries one request after another.
    if (seen.has(socket)) return
    seen.add(socket)
    const add = () => {
      const ends = key(endsOf(socket, "client"))
      outbound.add(ends)
      socket.once("close", () => outbound.delete(ends))
    }
    if (socket.connecting) socket.once("connect", add)
    else add()
  }
  // Once for each socket: a connection kept alive carries one request after another.
  const track = <S extends Socket | Duplex>(socket: S) => {
    if (sockets.has(socket)) return socket
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    return socket
  }

  const forward = (incoming: IncomingMessage, outgoing: ServerResponse) => {
    track(incoming.socket)
    received({
      method: incoming.method ?? "",
      target: incoming.url ?? "",
      rawHeaders: incoming.rawHeaders,
      peer: endsOf(incoming.socket, "server")
    })
    const url = URL.parse(incoming.url ?? "")
    const destination = url === null ? undefined : reach(url.hostname.replace(/^\[|\]$/g, ""))
    if (url === null || destination === undefined) {
      outgoing.writeHead(url === null ? 400 : 502).end()
      return
    }
    const headers: Array<string> = []
    for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
      const name = incoming.rawHeaders[index] ?? ""
      if (!hopByHop.has(name.toLowerCase())) headers.push(name, incoming.rawHeaders[index + 1] ?? "")
    }
    const forwarded = httpRequest({
      ...destination,
      port: Number(url.port || 80),
      method: incoming.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      headers
    }, (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders)
      answer.pipe(outgoing)
    })
    forwarded.on("socket", onward)
    forwarded.on("error", () => outgoing.destroy())
    incoming.pipe(forwarded)
  }

  const tunnel = (incoming: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client)
    received({
      method: incoming.method ?? "",
      target: incoming.url ?? "",
      rawHeaders: incoming.rawHeaders,
      peer: endsOf(incoming.socket, "server")
    })
    const { host, port } = authority(incoming.url ?? "")
    const destination = reach(host)
    if (destination === undefined) {
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
      return
    }
    const tunnelled = track(connect({ port, ...destination }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length > 0) tunnelled.write(head)
      tunnelled.pipe(client)
      client.pipe(tunnelled)
    }))
    onward(tunnelled)
    tunnelled.on("error", () => client.destroy())
    client.on("error", () => tunnelled.destroy())
    client.on("close", () => tunnelled.destroy())
    tunnelled.on("close", () => client.destroy())
  }

  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, ReferenceSetupError>((resume) => {
      const started = createServer(forward)
      started.on("connect", tunnel)
      started.once(
        "error",
        (error) => resume(Effect.fail(new ReferenceSetupError({ message: `The upstream proxy: ${error.message}` })))
      )
      started.listen(0, "127.0.0.1", () => resume(Effect.succeed(started)))
    }),
    (started) =>
      Effect.callback<void>((resume) => {
        for (const socket of sockets) socket.destroy()
        started.closeAllConnections()
        started.close(() => resume(Effect.void))
      })
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    return yield* new ReferenceSetupError({ message: "The upstream proxy has no port" })
  }
  return {
    port: address.port,
    /** The proxy's open connections onward, each as `key` writes its ends. */
    outbound
  }
})
