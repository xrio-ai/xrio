// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage } from "node:http"

/** A request the server received: its request line, and its headers in order, as sent. */
export interface Received {
  readonly line: string
  readonly headers: ReadonlyArray<string>
}

const receivedOf = (req: IncomingMessage): Received => {
  const headers: Array<string> = []
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    headers.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`)
  }
  return { line: `${req.method} ${req.url} HTTP/${req.httpVersion}`, headers }
}

/**
 * How the server answers a path: a status, headers and a body, sent after
 * `delayMs` of the live clock if given; or `stall`, never to answer.
 */
export type Answer =
  | readonly [status: number, headers: Readonly<Record<string, string>>, body: string, delayMs?: number]
  | "stall"

/**
 * A server of release lists on 127.0.0.1, until the scope closes, that
 * answers each path as `answer` says, with each request it received.
 */
export const serveReleases = (answer: (path: string) => Answer) =>
  Effect.acquireRelease(
    Effect.callback<
      {
        readonly origin: string
        readonly received: Array<Received>
        /** How many connections to it are open now, as a read left running holds one. */
        readonly open: () => number
        readonly close: () => void
      }
    >(
      (resume) => {
        const received: Array<Received> = []
        let open = 0
        const server = createServer((req, res) => {
          received.push(receivedOf(req))
          const answered = answer(req.url ?? "")
          if (answered === "stall") return
          const [status, headers, body, delayMs = 0] = answered
          setTimeout(() => {
            res.writeHead(status, headers)
            res.end(body)
          }, delayMs)
        })
        server.on("connection", (socket) => {
          open += 1
          socket.on("close", () => {
            open -= 1
          })
        })
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          const port = address !== null && typeof address === "object" ? address.port : 0
          resume(Effect.succeed({
            origin: `http://127.0.0.1:${port}`,
            received,
            open: () => open,
            close: () => {
              server.closeAllConnections()
              server.close()
            }
          }))
        })
      }
    ),
    ({ close }) => Effect.sync(close)
  )

/** A list that names one security build of each of `versions` for `platform`. */
export const listOf = (versions: ReadonlyArray<string>, platform: string) =>
  JSON.stringify({
    builds: versions.map((version) => ({
      version,
      security: true,
      downloads: { [platform]: { url: `${version}.tar.gz` } }
    }))
  })
