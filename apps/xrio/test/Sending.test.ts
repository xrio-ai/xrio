// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Batcher, Crawler, JobQueue, Jobs, Storage } from "@xrio-dev/engine"
import { crawlWebhooks } from "@xrio-dev/engine/test/CrawlWebhooks"
import { Effect, Exit, Fiber, Layer, Redacted, Schema, Stream, Tracer } from "effect"
import { HttpServer } from "effect/http"
import { createConnection, type Socket } from "node:net"
import { BatchRequest, type FetchResponse } from "xrio-contract"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import * as RawHttp from "./RawHttp.ts"
import { key } from "./RestClient.ts"

const loopback = "127.0.0.1"

/** Waits until `holds` does, looking every 10 ms, with no bound but the case's own limit. */
const waitUntil = (holds: () => boolean) =>
  Effect.gen(function*() {
    while (!holds()) yield* Effect.sleep("10 millis")
  })

/** A page's result of `markdown`, as a Fetch that loaded it returns it. */
const loadedAs = (url: string, markdown: string): FetchResponse => ({
  data: { url, markdown },
  meta: {
    requestId: `request of ${url}`,
    status: 200,
    verdict: "ok",
    mode: "http",
    session: { id: "session-1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 100 },
    cost: { bytes: markdown.length, browserMs: 0 }
  }
})

/**
 * Pages whose URL names a size in bytes, `https://large.example/<bytes>`, of
 * Markdown of that many characters; or, `https://slow.example/<ms>`, a short
 * page that ends after that many milliseconds. With the Batcher, the Crawler
 * and the reader of jobs the job routes read through, all on that one queue.
 */
const sizedPages = Jobs.layer.pipe(
  Layer.provideMerge(Layer.merge(Batcher.layer, Crawler.layer)),
  Layer.provide(crawlWebhooks),
  Layer.provide(JobQueue.layer({
    handlers: [
      JobQueue.handle(Batcher.kind, (request) => {
        const { hostname, pathname } = new URL(request.url)
        const number = Number(pathname.slice(1))
        return hostname === "slow.example"
          ? Effect.as(Effect.sleep(number), loadedAs(request.url, "slow"))
          : Effect.sync(() => loadedAs(request.url, "x".repeat(number)))
      })
    ],
    concurrency: 1
  })),
  Layer.provide(Storage.layerMemory),
  Layer.fresh
)

const listenerPort = Effect.map(
  HttpServer.HttpServer,
  ({ address }) => address._tag === "UnixPathAddress" ? 0 : address.port
)

/** A Batch of `urls`, which it submits. */
const submitted = (urls: ReadonlyArray<string>) =>
  Effect.flatMap(
    Batcher.Batcher,
    (batcher) => batcher.submit(Schema.decodeUnknownSync(BatchRequest)({ urls, mode: "http" }))
  )

/** A Batch of pages of `sizes`, its pages ended. */
const batchOf = (sizes: ReadonlyArray<number>) =>
  Effect.gen(function*() {
    const batch = yield* submitted(sizes.map((size, index) => `https://large.example/${size}?page=${index}`))
    yield* Stream.runDrain((yield* Batcher.Batcher).events(batch))
    return batch
  })

/**
 * A read of `batch`'s first part, or with `events`, a follower of its
 * events, on a connection of its own, which reads nothing of the answer, a
 * stalled client, until `drain`: then it reads what the connection gives
 * until it ends, and tells how many bytes of the body it had, and how many
 * its `Content-Length` gave, none for a stream of events. `started` waits,
 * with no bound of its own, until the answer's first bytes have come: the
 * server writes a part's answer only once its read holds a place to send in
 * and has read the part, so from then on that read is counted and holds its
 * place. A follower's stream says no such thing, as it can begin before any
 * of its reads has a place.
 */
const stalled = (port: number, batch: string, read: "pages" | "events" = "pages") =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = createConnection({ host: loopback, port })
      // Unread, the socket stays paused, so the server's writes back up once the buffers between fill. A paused
      // socket sees no end either, which comes behind what it has not read.
      socket.on("error", () => {})
      socket.write(
        `GET /v1/jobs/${batch}/${read} HTTP/1.1\r\nHost: ${loopback}\r\nAuthorization: Bearer ${key}\r\n\r\n`
      )
      const drain = Effect.promise(() =>
        new Promise<{ readonly bodyBytes: number; readonly length: number }>((resolve) => {
          const answer = answerRead()
          // Until the connection closes, or the whole body its `Content-Length` gives has come.
          socket.on("data", (chunk: Buffer) => {
            answer.add(chunk)
            if (answer.whole()) {
              socket.destroy()
              resolve(answer.sofar())
            }
          })
          socket.once("close", () => resolve(answer.sofar()))
          socket.resume()
        })
      )
      // A paused socket still takes what the system holds for it, up to its buffer, and counts it.
      const started = waitUntil(() => socket.bytesRead > 0)
      return { socket, drain, started }
    }),
    ({ socket }) => Effect.sync(() => socket.destroy())
  )

/** How many bytes of its body an answer read so far holds, and how many its `Content-Length` gives. */
const bodyOf = (read: Buffer) => {
  const end = read.indexOf("\r\n\r\n")
  const length = Number(/content-length: (\d+)/i.exec(read.toString("latin1", 0, end))?.[1] ?? Number.NaN)
  return { bodyBytes: end === -1 ? 0 : read.length - end - 4, length }
}

/**
 * An answer read as its bytes come, `add`ed chunk by chunk: `sofar` gives
 * what `bodyOf` gives of all of them, and `whole` whether the body its
 * `Content-Length` gives has come. It keeps the head alone and counts the
 * body's bytes, so that a read of an answer of 60 MB takes time, and
 * allocates, in proportion to it, where reading all it has again at each
 * chunk would do both in proportion to its square.
 */
const answerRead = () => {
  let head: Buffer | undefined = Buffer.alloc(0)
  let sofar = bodyOf(head)
  return {
    add: (chunk: Buffer) => {
      if (head === undefined) {
        sofar = { ...sofar, bodyBytes: sofar.bodyBytes + chunk.length }
        return
      }
      head = Buffer.concat([head, chunk])
      sofar = bodyOf(head)
      if (head.includes("\r\n\r\n")) head = undefined
    },
    sofar: () => sofar,
    whole: () => sofar.bodyBytes >= sofar.length
  }
}

/**
 * A follower of `batch`'s events, after the event numbered `lastSeen` when
 * given, that reads its stream whole: the events' names and ids, in order,
 * and when it ended.
 */
const follower = (port: number, batch: string, lastSeen?: number) =>
  Effect.promise(async () => {
    const response = await fetch(`http://${loopback}:${port}/v1/jobs/${batch}/events`, {
      headers: {
        authorization: `Bearer ${key}`,
        ...(lastSeen === undefined ? {} : { "last-event-id": String(lastSeen) })
      }
    })
    const text = await response.text()
    return { status: response.status, events: eventsIn(text), at: performance.now() }
  })

/** The events of a stream of server-sent events, as their names and ids, in order; keep-alive comments left out. */
const eventsIn = (text: string) =>
  text.split("\n\n").flatMap((block) => {
    const event = /^event: (.*)$/m.exec(block)?.[1]
    return event === undefined ? [] : [{ event, id: /^id: (.*)$/m.exec(block)?.[1] }]
  })

/** A read of `batch`'s first part that reads its answer whole, with when it ended and how many bytes it took. */
const reader = (port: number, batch: string) =>
  Effect.promise(async () => {
    const response = await fetch(`http://${loopback}:${port}/v1/jobs/${batch}/pages`, {
      headers: { authorization: `Bearer ${key}` }
    })
    const body = await response.text()
    return { status: response.status, bytes: Buffer.byteLength(body), at: performance.now() }
  })

/**
 * A read of `batch`'s first part that reads its answer slowly: at most 64 KiB
 * every `everyMs`, until it has the whole body its `Content-Length` gives,
 * or its connection closes first.
 */
const slowReader = (port: number, batch: string, everyMs: number) =>
  Effect.promise(() =>
    new Promise<{ readonly bodyBytes: number; readonly whole: boolean }>((resolve) => {
      const socket: Socket = createConnection({ host: loopback, port })
      socket.on("error", () => {})
      const answer = answerRead()
      const finish = () => {
        clearInterval(tick)
        socket.destroy()
        resolve({ bodyBytes: answer.sofar().bodyBytes, whole: answer.whole() })
      }
      const tick = setInterval(() => {
        const chunk: Buffer | null = socket.read(Math.min(64 * 1024, socket.readableLength)) ?? socket.read()
        if (chunk === null) return
        answer.add(chunk)
        if (answer.whole()) finish()
      }, everyMs)
      socket.once("close", finish)
      socket.write(`GET /v1/jobs/${batch}/pages HTTP/1.1\r\nHost: ${loopback}\r\nAuthorization: Bearer ${key}\r\n\r\n`)
    })
  )

/** The request for `batch`'s first part, or its events, on a connection that keeps alive. */
const requestOf = (batch: string, read: "pages" | "events" = "pages") =>
  `GET /v1/jobs/${batch}/${read} HTTP/1.1\r\nHost: ${loopback}\r\nAuthorization: Bearer ${key}\r\n\r\n`

/**
 * Requests on one connection, all sent at once, pipelined, whose answers the
 * client reads as they come, until `until` holds of what it has read: what
 * it read, and when.
 */
const pipelinedReading = (port: number, requests: ReadonlyArray<string>, until: (read: string) => boolean) =>
  Effect.promise(() =>
    new Promise<{ readonly text: string; readonly at: number }>((resolve) => {
      const socket = createConnection({ host: loopback, port })
      socket.on("error", () => {})
      const chunks: Array<Buffer> = []
      const finish = () => {
        socket.destroy()
        resolve({ text: Buffer.concat(chunks).toString("latin1"), at: performance.now() })
      }
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
        if (until(Buffer.concat(chunks).toString("latin1"))) finish()
      })
      socket.once("close", finish)
      socket.write(requests.join(""))
    })
  )

/**
 * A client on one connection kept alive: `read` sends a request and reads
 * its answer whole, by its `Content-Length`; `closed` waits until the
 * server closes the connection, telling how long after it was asked.
 */
const keptAlive = (port: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = createConnection({ host: loopback, port })
      socket.on("error", () => {})
      let buffered = Buffer.alloc(0)
      let waiting: ((answer: string) => void) | undefined
      let open = true
      const closedAt = new Promise<number>((resolve) => socket.once("close", () => resolve(performance.now())))
      void closedAt.then(() => {
        open = false
      })
      const answered = () => {
        const end = buffered.indexOf("\r\n\r\n")
        if (end === -1 || waiting === undefined) return
        const length = Number(/content-length: (\d+)/i.exec(buffered.toString("latin1", 0, end))?.[1] ?? 0)
        if (buffered.length < end + 4 + length) return
        const answer = buffered.toString("latin1", 0, end)
        buffered = buffered.subarray(end + 4 + length)
        const done = waiting
        waiting = undefined
        done(answer)
      }
      socket.on("data", (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk])
        answered()
      })
      const read = (request: string) =>
        Effect.promise(() =>
          new Promise<string>((resolve) => {
            waiting = resolve
            socket.write(request)
          })
        )
      const closed = Effect.promise(async () => {
        const asked = performance.now()
        return (await closedAt) - asked
      })
      return { socket, read, closed, isOpen: () => open }
    }),
    ({ socket }) => Effect.sync(() => socket.destroy())
  )

/**
 * A connection that sends `request` and reads all it is given:
 * `answered(until)` waits until what it has read holds `until`, and
 * `closed` until the server closes the connection, each telling when, and
 * the text read so far. Its socket is `RawHttp`'s, destroyed when the scope
 * closes.
 */
const watchedConnection = (port: number, request: string) =>
  Effect.gen(function*() {
    const socket = yield* RawHttp.connection(loopback, port)
    return yield* Effect.sync(() => {
      socket.on("error", () => {})
      let text = ""
      const changed = new Set<() => void>()
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1")
        for (const check of changed) check()
      })
      const closedAt = new Promise<number>((resolve) => socket.once("close", () => resolve(performance.now())))
      const answered = (until: (text: string) => boolean) =>
        Effect.promise(() =>
          new Promise<{ readonly at: number; readonly text: string }>((resolve) => {
            const check = () => {
              if (!until(text)) return
              changed.delete(check)
              resolve({ at: performance.now(), text })
            }
            changed.add(check)
            check()
          })
        )
      const closed = Effect.promise(async () => ({ at: await closedAt, text }))
      socket.write(request)
      return { socket, answered, closed }
    })
  })

/**
 * A follower of `batch`'s events that reads nothing past its first whole
 * event, a stalled client, until `drain`: then it reads what the connection
 * gives until it ends, and tells the ids of the whole events it had, in
 * order.
 */
const stalledAfterFirstEvent = (port: number, batch: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = createConnection({ host: loopback, port })
      socket.on("error", () => {})
      const chunks: Array<Buffer> = []
      const first = new Promise<void>((resolve) => {
        const onData = (chunk: Buffer) => {
          chunks.push(chunk)
          if (/\r\n\r\n[\s\S]*?\nid: \d+\n[\s\S]*?\n\n/.test(Buffer.concat(chunks).toString("latin1"))) {
            socket.pause()
            socket.removeListener("data", onData)
            resolve()
          }
        }
        socket.on("data", onData)
      })
      socket.write(requestOf(batch, "events"))
      const drain = Effect.promise(() =>
        new Promise<ReadonlyArray<string>>((resolve) => {
          socket.on("data", (chunk: Buffer) => chunks.push(chunk))
          socket.once("close", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            // Only whole events: each block that ends with its blank line.
            const whole = text.slice(0, text.lastIndexOf("\n\n") + 2)
            resolve(eventsIn(whole).flatMap(({ id }) => id === undefined ? [] : [id]))
          })
          socket.resume()
        })
      )
      return { socket, first: Effect.promise(() => first), drain }
    }),
    ({ socket }) => Effect.sync(() => socket.destroy())
  )

/**
 * A follower of `batch`'s events that reads slowly, at most 256 KiB every
 * `everyMs`, until its stream ends: when it first saw each event's id.
 */
const slowFollower = (port: number, batch: string, everyMs: number) =>
  Effect.promise(() =>
    new Promise<ReadonlyMap<string, number>>((resolve) => {
      const socket: Socket = createConnection({ host: loopback, port })
      socket.on("error", () => {})
      const seen = new Map<string, number>()
      let tail = ""
      const finish = () => {
        clearInterval(tick)
        socket.destroy()
        resolve(seen)
      }
      const tick = setInterval(() => {
        const chunk: Buffer | null = socket.read(Math.min(256 * 1024, socket.readableLength)) ?? socket.read()
        if (chunk === null) return
        const text = tail + chunk.toString("latin1")
        for (const [, id = ""] of text.matchAll(/\nid: (\d+)\n/g)) {
          if (!seen.has(id)) seen.set(id, performance.now())
        }
        if (text.includes("event: batchEnded")) finish()
        tail = text.slice(-64)
      }, everyMs)
      socket.once("close", finish)
      socket.write(requestOf(batch, "events"))
    })
  )

/** How many reads of a part the job routes made, as `countedPages` counts them. */
let partsRead = 0

/** `sizedPages`, with each read of a part through the job routes' reader counted in `partsRead`. */
const countedPages = Layer.effect(
  Jobs.Jobs,
  Effect.map(Jobs.Jobs, (jobs) =>
    Jobs.Jobs.of({
      ...jobs,
      pages: (job, options) =>
        Effect.suspend(() => {
          partsRead++
          return jobs.pages(job, options)
        })
    }))
).pipe(Layer.provideMerge(sizedPages))

/**
 * The listener on loopback, sending as `sending` says, on an Engine with no
 * browser whose Batches' pages are `pages`, `sizedPages` unless given.
 */
const serving = (
  sending: Server.ServerOptions["sending"],
  pages: typeof sizedPages = sizedPages
) =>
  Server.layer({ host: loopback, port: 0, key: Redacted.make(key), ...(sending === undefined ? {} : { sending }) })
    .pipe(
      Layer.provideMerge(Layer.merge(idleEngine, pages)),
      Layer.provideMerge(NodeServices.layer)
    )

// Two pages of 30 MB: an answer far larger than what the sockets between hold.
const large = [30_000_000, 30_000_000]

layer(serving({ atOnce: 1, stallMs: 3_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending the answers of parts, one at a time",
  (it) => {
    it.effect(
      "ends a send that makes no progress, closing its connection, and gives its place to the next",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const big = yield* batchOf(large)
          const small = yield* batchOf([10])
          const started = performance.now()
          const stall = yield* stalled(port, big)
          // Queued behind the stalled send, which holds the one place.
          yield* Effect.sleep("200 millis")
          const next = yield* reader(port, small)
          assert.strictEqual(next.status, 200)
          // It waited for the place, which the stalled send gave back once three seconds had passed without
          // progress, where the stalled read itself takes about a second.
          assert.isAtLeast(next.at - started, 3_000)
          assert.isBelow(next.at - started, 20_000)
          // The stalled send was ended: its connection closed before the whole body.
          const read = yield* stall.drain
          assert.isAbove(read.length, 60_000_000)
          assert.isBelow(read.bodyBytes, read.length)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "ends a stalled send whose client keeps sending bytes, as it counts only what the system takes of what it sends",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const big = yield* batchOf(large)
          const small = yield* batchOf([10])
          const started = performance.now()
          const stall = yield* stalled(port, big)
          // The stalled client sends a byte every half second, of a request line that never ends, which Node's
          // socket timeout counts as activity: a stall timed by it would never be ended.
          stall.socket.write("GET /")
          yield* Effect.forkScoped(
            Effect.forever(Effect.andThen(Effect.sleep("500 millis"), Effect.sync(() => stall.socket.write("a"))))
          )
          yield* Effect.sleep("200 millis")
          const next = yield* reader(port, small)
          assert.strictEqual(next.status, 200)
          assert.isAtLeast(next.at - started, 3_000)
          assert.isBelow(next.at - started, 20_000)
          const read = yield* stall.drain
          assert.isBelow(read.bodyBytes, read.length)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
)

// A stall time far past the case's own limit, so that within the case nothing ends the stalled send, and the
// second read can be answered only by the place left beside it, however slow the machine.
layer(serving({ atOnce: 2, stallMs: 600_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending the answers of parts, two at a time",
  (it) => {
    it.effect("sends another answer beside a stalled one while a place is left", () =>
      Effect.gen(function*() {
        const port = yield* listenerPort
        const big = yield* batchOf(large)
        const small = yield* batchOf([10])
        const stall = yield* stalled(port, big)
        // The stalled read holds its place before the second read asks for one.
        yield* stall.started
        const next = yield* reader(port, small)
        assert.strictEqual(next.status, 200)
        // The stalled send was never ended: read on only now, it goes on to the end of its answer. So it held its
        // place while the second read was answered, in the place left beside it.
        const read = yield* stall.drain
        assert.deepStrictEqual([read.bodyBytes > 60_000_000, read.bodyBytes], [true, read.length])
      }).pipe(Effect.scoped), { timeout: 60_000 })
  }
)

layer(serving({ atOnce: 1, stallMs: 5_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending the answers of parts to a slow client",
  (it) => {
    it.effect(
      "lets a client that reads slowly, but goes on reading, take its whole answer",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const batch = yield* batchOf([12_000_000])
          // 64 KiB every 50 ms, much slower than the socket, which the system's buffers let go on only once a third
          // of them is free, a second or so at this pace, but well within the five seconds.
          const read = yield* slowReader(port, batch, 50)
          assert.isTrue(read.whole)
          assert.isAbove(read.bodyBytes, 12_000_000)
        }).pipe(Effect.scoped),
      { timeout: 120_000 }
    )
  }
)

layer(serving({ atOnce: 1, stallMs: 5_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending the answers of parts to a client that takes 256 KiB a second",
  (it) => {
    it.effect(
      "lets a client that takes 64 KiB every 250 ms take its whole answer, under a stall time of five seconds",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const batch = yield* batchOf([4_000_000])
          // 256 KiB a second, about a fifth of what the first test's client takes: the progress the stall watch sees
          // comes as the system takes each slice, which on loopback is when its buffers let it go on, a third or so of
          // them freed, about a megabyte, and that comes within the five seconds.
          const read = yield* slowReader(port, batch, 250)
          assert.isTrue(read.whole)
          assert.isAbove(read.bodyBytes, 4_000_000)
        }).pipe(Effect.scoped),
      { timeout: 120_000 }
    )
  }
)

layer(serving({ atOnce: 1, stallMs: 3_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending a follower's events, one read at a time",
  (it) => {
    it.effect(
      "gives a follower's read a place of its own, so that it waits while a stalled part's send holds the only one",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const big = yield* batchOf(large)
          const small = yield* batchOf([10])
          const started = performance.now()
          const stall = yield* stalled(port, big)
          yield* Effect.sleep("200 millis")
          const followed = yield* follower(port, small)
          assert.strictEqual(followed.status, 200)
          assert.deepStrictEqual(followed.events.map(({ event }) => event), ["pageEnded", "batchEnded"])
          // Its read waited for the place, which the stalled send gave back once three seconds had passed without
          // progress.
          assert.isAtLeast(followed.at - started, 3_000)
          assert.isBelow(followed.at - started, 20_000)
          yield* stall.drain
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "keeps a stalled follower's place while the system has not taken its event",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          // One page of 30 MB: its event goes to the socket in slices, far more of them than the system takes while
          // its client reads nothing, so that Node holds the rest.
          const big = yield* batchOf([30_000_000])
          const small = yield* batchOf([10])
          const started = performance.now()
          const stall = yield* stalled(port, big, "events")
          yield* Effect.sleep("500 millis")
          // Another read waits for the place until the stalled follower's send is ended, three seconds without progress.
          const next = yield* reader(port, small)
          assert.strictEqual(next.status, 200)
          assert.isAtLeast(next.at - started, 3_000)
          yield* stall.drain
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "ends a follower whose send makes no progress, gives its place back, and goes on after the last event it had",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          // A small page first, which the follower takes whole, then three of 30 MB, in the same read.
          const big = yield* batchOf([10, 30_000_000, 30_000_000, 30_000_000])
          const small = yield* batchOf([10])
          const started = performance.now()
          const stall = yield* stalledAfterFirstEvent(port, big)
          yield* stall.first
          // Another read waits for the place the stalled follower holds, until its send is ended.
          const next = yield* reader(port, small)
          assert.strictEqual(next.status, 200)
          assert.isAtLeast(next.at - started, 3_000)
          assert.isBelow(next.at - started, 20_000)
          // Its connection was closed before the stream's end, the first event at least taken whole.
          const had = yield* stall.drain
          assert.isAbove(had.length, 0)
          assert.notInclude(had, "5")
          // A follower that asks again after the last event it had gets every one after it, so that the two
          // connections together give each event once, to the end.
          const resumed = yield* follower(port, big, Number(had.at(-1)))
          assert.deepStrictEqual(resumed.events.at(-1), { event: "batchEnded", id: "5" })
          assert.deepStrictEqual([...had, ...resumed.events.map(({ id }) => id)], ["1", "2", "3", "4", "5"])
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
)

layer(serving({ atOnce: 1, stallMs: 2_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending a follower's events while it waits",
  (it) => {
    it.effect(
      "keeps a follower that waits for a slow page longer than a stall's time, its stream kept alive",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          // A page that ends after five seconds, more than twice the two seconds a send may make no progress.
          const batch = yield* submitted(["https://slow.example/5000"])
          const started = performance.now()
          const followed = yield* follower(port, batch)
          assert.strictEqual(followed.status, 200)
          assert.deepStrictEqual(followed.events.map(({ event }) => event), ["pageEnded", "batchEnded"])
          assert.isAtLeast(followed.at - started, 5_000)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
)

layer(serving({ atOnce: 2, stallMs: 3_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Serving one request on a connection",
  (it) => {
    it.effect(
      "answers a request pipelined behind another with Node's 503, and the first's answer whole",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const big = yield* batchOf([2_000_000])
          const small = yield* batchOf([10])
          // A part of 2 MB, and behind it on the same connection a small one, which the listener does not serve.
          const read = yield* pipelinedReading(port, [requestOf(big), requestOf(small)], () => false)
          const second = read.text.indexOf("HTTP/1.1 503")
          assert.isAbove(second, 0)
          const first = bodyOf(Buffer.from(read.text.slice(0, second), "latin1"))
          assert.match(read.text, /^HTTP\/1\.1 200 OK/)
          assert.isAbove(first.length, 2_000_000)
          assert.strictEqual(first.bodyBytes, first.length)
          assert.match(read.text.slice(0, second), /connection: close/i)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "serves no second request on a connection, and tells its client to close it",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const small = yield* batchOf([10])
          const client = yield* keptAlive(port)
          const answer = yield* client.read(requestOf(small))
          assert.include(answer, "200 OK")
          assert.match(answer, /connection: close/i)
          // A client that keeps the connection all the same gets Node's 503 for its second request, which no route
          // serves.
          const second = yield* client.read(requestOf(small))
          assert.include(second, "503 Service Unavailable")
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "closes a connection its client keeps once a part's answer is written, after Node's idle time",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const small = yield* batchOf([10])
          const client = yield* keptAlive(port)
          assert.include(yield* client.read(requestOf(small)), "200 OK")
          // Node's idle time is five seconds and one of grace; a connection whose timeout was cleared stays open.
          const after = yield* client.closed.pipe(Effect.timeout("15 seconds"))
          assert.isAbove(after, 4_000)
          assert.isBelow(after, 10_000)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "closes a connection its client keeps once a follower's stream has ended, after Node's idle time",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const ended = yield* batchOf([10])
          const client = yield* watchedConnection(port, requestOf(ended, "events"))
          // The stream's last chunk, after its batchEnded.
          const end = yield* client.answered((text) => text.includes("event: batchEnded") && text.endsWith("0\r\n\r\n"))
          const closed = yield* client.closed.pipe(Effect.timeout("15 seconds"))
          assert.isAbove(closed.at - end.at, 4_000)
          assert.isBelow(closed.at - end.at, 10_000)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )

    it.effect(
      "sees its client's close once an answer is written",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const small = yield* batchOf([10])
          const client = yield* keptAlive(port)
          assert.include(yield* client.read(requestOf(small)), "200 OK")
          // The client ends its side, as `Connection: close` asks: the Engine sees it and closes at once, well
          // before Node's idle time, which is all a connection it did not read would close at.
          client.socket.end()
          const after = yield* client.closed.pipe(Effect.timeout("15 seconds"))
          assert.isBelow(after, 2_000)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
)

/** A request for `batch`'s first part in HTTP/1.0 that asks to keep its connection. */
const keepAliveOf10 = (batch: string) =>
  `GET /v1/jobs/${batch}/pages HTTP/1.0\r\nConnection: keep-alive\r\nAuthorization: Bearer ${key}\r\n\r\n`

layer(serving({ atOnce: 2, stallMs: 3_000 }, countedPages), { excludeTestServices: true, timeout: 60_000 })(
  "Serving one request on a connection, of HTTP/1.0",
  (it) => {
    it.effect(
      "serves one of two pipelined HTTP/1.0 requests that ask to keep their connection, and closes it",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          const small = yield* batchOf([10])
          const readsBefore = partsRead
          // Node counts requests of HTTP/1.1 alone against its limit, so the second reaches the Engine.
          const client = yield* watchedConnection(port, keepAliveOf10(small) + keepAliveOf10(small))
          const { text } = yield* client.closed.pipe(Effect.timeout("15 seconds"))
          assert.lengthOf(text.match(/^HTTP\/1\.1 200/gm) ?? [], 1)
          assert.match(text, /^connection: close\r$/im)
          assert.notMatch(text, /keep-alive/i)
          yield* Effect.sleep("500 millis")
          assert.strictEqual(partsRead, readsBefore + 1)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
)

/**
 * Each read's wait for a place to send in, as the spans of
 * `RestApi.holdPlaceForSend` that this tracer, given to the listener, records:
 * a span is open while its read waits for its place, and ends once the read
 * has it, or no longer waits for it.
 */
const placeWaits: Array<Tracer.Span> = []
const watchingPlaceWaits = Tracer.make({
  span: (options) => {
    const span = Tracer.nativeTracer.span(options)
    if (options.name === "RestApi.holdPlaceForSend") placeWaits.push(span)
    return span
  }
})

// A stall time far past the case's own limit, so that the one place is freed by the drain alone, after the gone
// client's wait has ended, however slow the machine.
layer(
  serving({ atOnce: 1, stallMs: 600_000 }, countedPages).pipe(
    Layer.provide(Layer.succeed(Tracer.Tracer, watchingPlaceWaits))
  ),
  { excludeTestServices: true, timeout: 60_000 }
)(
  "Sending to a client gone while it waits",
  (it) => {
    it.effect("reads nothing for a client that goes while its read waits for a place", () =>
      Effect.gen(function*() {
        const port = yield* listenerPort
        const big = yield* batchOf(large)
        const small = yield* batchOf([10])
        const stall = yield* stalled(port, big)
        // The stalled read holds the one place, and was counted.
        yield* stall.started
        const readsBefore = partsRead
        const waitsBefore = placeWaits.length
        // A client that asks for a part, and goes once its read waits behind the stalled one.
        const gone = createConnection({ host: loopback, port })
        gone.on("error", () => {})
        gone.write(requestOf(small))
        yield* waitUntil(() => placeWaits.length > waitsBefore)
        const wait = placeWaits[waitsBefore]
        assert.isDefined(wait, "a wait for a place began")
        gone.destroy()
        // Its wait ends, interrupted, while the stalled read still holds the place.
        yield* waitUntil(() => wait.status._tag === "Ended")
        assert.isTrue(wait.status._tag === "Ended" && Exit.hasInterrupts(wait.status.exit))
        // Once the stalled send is read to its end, the place is free. Places are given in the order asked, so a
        // read asked for now would wait behind the gone client's, were that still waiting: once it is answered, the
        // gone client's read would have run before it.
        yield* stall.drain
        const after = yield* reader(port, small)
        assert.strictEqual(after.status, 200)
        assert.strictEqual(partsRead, readsBefore + 1)
      }).pipe(Effect.scoped), { timeout: 60_000 })
  }
)

layer(serving({ atOnce: 1, stallMs: 5_000 }), { excludeTestServices: true, timeout: 120_000 })(
  "Sending a slow follower's events, one read at a time",
  (it) => {
    it.effect(
      "gives a slow follower's place back once a read is sent, so that a read waiting for it goes before its next",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          // Two pages of 70 MB, each a read of its own, since together they pass a part's bound.
          const big = yield* batchOf([70_000_000, 70_000_000])
          const small = yield* batchOf([10])
          const following = yield* Effect.forkScoped(slowFollower(port, big, 10))
          yield* Effect.sleep("500 millis")
          // A part's read, sent while the follower takes its first event, waits for the place.
          const next = yield* reader(port, small)
          const seen = yield* Fiber.join(following)
          assert.strictEqual(next.status, 200)
          // It is answered before the follower's second read is sent: the follower gave the place back between them.
          assert.isBelow(next.at, seen.get("2") ?? 0)
          assert.isTrue(seen.has("3"))
        }).pipe(Effect.scoped),
      { timeout: 120_000 }
    )
  }
)

layer(serving({ atOnce: 1, stallMs: 3_000 }), { excludeTestServices: true, timeout: 60_000 })(
  "Sending a part pipelined behind a follower",
  (it) => {
    it.effect(
      "answers a part pipelined behind a follower's stream with Node's 503, and the follower's stream whole",
      () =>
        Effect.gen(function*() {
          const port = yield* listenerPort
          // A Batch whose page ends after three seconds, followed first on the connection, and a part's read behind
          // it, with one place: the part's read is not served, so it takes no place the follower needs.
          const slow = yield* submitted(["https://slow.example/3000"])
          const small = yield* batchOf([10])
          const other = yield* batchOf([10])
          const both = yield* Effect.forkScoped(
            pipelinedReading(
              port,
              [requestOf(slow, "events"), requestOf(small)],
              (read) => read.includes("HTTP/1.1 503")
            )
          )
          yield* Effect.sleep("500 millis")
          // A read on another connection is answered, while the follower waits for its page.
          const next = yield* reader(port, other)
          assert.strictEqual(next.status, 200)
          // The follower gets its page's event and its end, and the part's read Node's 503 behind them.
          const read = yield* Fiber.join(both)
          assert.include(read.text, "event: pageEnded")
          assert.isBelow(read.text.indexOf("event: batchEnded"), read.text.indexOf("HTTP/1.1 503"))
          assert.notInclude(read.text, `"pages":[`)
        }).pipe(Effect.scoped),
      { timeout: 60_000 }
    )
  }
)

describe("Server.layer's way of sending", () => {
  it.effect("refuses a number of reads at once, a stall time or a keep-alive interval it cannot use, naming it, its least and its most", () =>
    Effect.gen(function*() {
      for (
        const [sending, setting, value, atLeast, atMost] of [
          [{ atOnce: 0, stallMs: 30_000 }, "atOnce", 0, 1, undefined],
          [{ atOnce: 4, stallMs: 500 }, "stallMs", 500, 1_000, 2_147_483_647],
          [{ atOnce: 1.5, stallMs: 30_000 }, "atOnce", 1.5, 1, undefined],
          // One past the most Node's timers hold, which Node would run after 1 ms.
          [{ atOnce: 4, stallMs: 2_147_483_648 }, "stallMs", 2_147_483_648, 1_000, 2_147_483_647],
          [{ atOnce: 4, stallMs: 30_000, keepAliveMs: 0 }, "keepAliveMs", 0, 1, 2_147_483_647],
          [{ atOnce: 4, stallMs: 30_000, keepAliveMs: 2_147_483_648 }, "keepAliveMs", 2_147_483_648, 1, 2_147_483_647]
        ] as const
      ) {
        const refused = yield* Effect.flip(Layer.build(serving(sending)))
        assert.deepStrictEqual(
          refused._tag === "SendingInvalid"
            ? [refused.setting, refused.value, refused.atLeast, refused.atMost]
            : [refused._tag],
          [setting, value, atLeast, atMost]
        )
      }
    }).pipe(Effect.scoped))
})
