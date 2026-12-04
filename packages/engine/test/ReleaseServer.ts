// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createServer, type IncomingMessage } from "node:http"
import { signedList } from "./ReleaseSigning.ts"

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
 * How the server answers a path: a status, headers and a body, text or
 * bytes such as an archive's, sent after `delayMs` of the live clock if
 * given; `stall`, never to answer; or a `Split` answer, whose body ends
 * apart from its start.
 */
export type Answer =
  | readonly [status: number, headers: Readonly<Record<string, string>>, body: string | Uint8Array, delayMs?: number]
  | "stall"
  | Split

/**
 * An answer of 200 whose headers and the first half of `body` are sent
 * after `beginsAfterMs` of the live clock, and the rest `endsAfterMs` after
 * that, or never. With `everyMs`, a character of the rest is sent every
 * `everyMs` meanwhile, until all but its last character are sent. Its
 * timers end when the client closes, whenever it does.
 */
export interface Split {
  readonly body: string
  readonly beginsAfterMs: number
  readonly endsAfterMs: number | "never"
  readonly everyMs?: number
}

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
        /** How many timers of its split answers are live now, as a trickle left running is one. */
        readonly timers: () => number
        readonly close: () => void
      }
    >(
      (resume) => {
        const received: Array<Received> = []
        let open = 0
        // Every live timer of the split answers, each a timeout or an interval, which `clearInterval` ends alike.
        const live = new Set<NodeJS.Timeout>()
        const server = createServer((req, res) => {
          received.push(receivedOf(req))
          const answered = answer(req.url ?? "")
          if (answered === "stall") return
          if ("beginsAfterMs" in answered) {
            const { beginsAfterMs, body, endsAfterMs, everyMs } = answered
            let sent = Math.floor(body.length / 2)
            // This answer's timers, all ended at once when the client closes, whenever that is.
            const mine = new Set<NodeJS.Timeout>()
            const keep = (timer: NodeJS.Timeout) => {
              mine.add(timer)
              live.add(timer)
            }
            const stop = (timer: NodeJS.Timeout) => {
              clearInterval(timer)
              mine.delete(timer)
              live.delete(timer)
            }
            const after = (ms: number, run: () => void) => {
              const timer = setTimeout(() => {
                stop(timer)
                run()
              }, ms)
              keep(timer)
            }
            res.on("close", () => mine.forEach(stop))
            after(beginsAfterMs, () => {
              res.writeHead(200, { "content-type": "application/json" })
              res.write(body.slice(0, sent))
              if (everyMs !== undefined) {
                keep(setInterval(() => {
                  if (sent < body.length - 1) res.write(body.slice(sent, ++sent))
                }, everyMs))
              }
              if (endsAfterMs !== "never") {
                after(endsAfterMs, () => {
                  mine.forEach(stop)
                  res.end(body.slice(sent))
                })
              }
            })
            return
          }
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
            timers: () => live.size,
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

/** A list, signed by the test key, that names one security build of each of `versions` for `platform`. */
export const listOf = (versions: ReadonlyArray<string>, platform: string) =>
  signedList({
    issuedAt: 1,
    builds: versions.map((version) => ({
      version,
      security: true,
      downloads: { [platform]: { url: `${version}.tar.gz` } }
    }))
  })
