// SPDX-License-Identifier: AGPL-3.0-only
import { webhookHeaders } from "@xrio/contract"
import { Effect } from "effect"
import { createHmac } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { listen } from "./Servers.ts"

/**
 * How a stand-in receiver answers a request: with a status, with a status
 * and a `Location`, or by holding it until `release` gives one.
 */
export type Answer =
  | number
  | { readonly status: number; readonly location: string }
  | { readonly release: Promise<number> }

/** A request a stand-in receiver was sent, whole. */
export interface Received {
  readonly target: string
  readonly headers: IncomingMessage["headers"]
  readonly body: Buffer
}

/** A stand-in receiver on 127.0.0.1 over plain http, answering each request with `answer`, until the scope closes. */
export const makeReceiver = (answer: (received: Received) => Answer) =>
  Effect.gen(function*() {
    const received: Array<Received> = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Array<Buffer> = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        const request = { target: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) }
        received.push(request)
        const reply = answer(request)
        if (typeof reply === "number") {
          res.writeHead(reply).end()
        } else if ("location" in reply) {
          res.writeHead(reply.status, { Location: reply.location }).end()
        } else {
          void reply.release.then((status) => res.writeHead(status).end())
        }
      })
    })
    const port = yield* listen(server, new Set<Socket>())
    return { port, received }
  })

/**
 * Whether `received` carries a signature, by `secretText`, of its id, its
 * timestamp and its body, checked as a receiver checks one, with Node's own
 * HMAC and not the contract's signing.
 */
export const signedWell = (received: Received, secretText: string) => {
  const id = String(received.headers[webhookHeaders.id])
  const timestamp = String(received.headers[webhookHeaders.timestamp])
  const key = Buffer.from(secretText.slice("whsec_".length), "base64")
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(received.body).digest("base64")
  return received.headers[webhookHeaders.signature] === `v1,${expected}`
}
