// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Cause, Effect, Exit, Option, Schema, Stream } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"
import { EngineUnreachable, UnexpectedResponse } from "../src/ClientError.ts"
import { isEventStream } from "../src/EventStream.ts"
import { clients, rejection } from "./StandIn.ts"

/** A job's event as the Engine writes it: its id and name its payload's sequence and type. */
const frame = (data: { readonly type: string; readonly sequence: number; readonly [field: string]: unknown }) =>
  `id: ${data.sequence}\nevent: ${data.type}\ndata: ${JSON.stringify({ data, meta: { requestId: "r1" } })}\n\n`

/** The end of a Batch's events. */
const batchEnded = frame({ type: "batchEnded", sequence: 1, status: "completed" })

/** A page that succeeded, as a Batch's `pageEnded` carries it. */
const succeeded = {
  url: "https://example.com/",
  status: "succeeded",
  data: { url: "https://example.com/" },
  meta: {
    requestId: "r1",
    status: 200,
    verdict: "ok",
    mode: "http",
    session: { id: "s1", os: "windows" },
    cached: false,
    attempts: 1,
    timingsMs: { total: 12 },
    cost: { bytes: 100, browserMs: 0, price: 0 }
  }
}

/**
 * A page's end, then the Batch's: a stream the clients read whole, as a case
 * below holds, so that only its type can refuse it.
 */
const events = frame({ type: "pageEnded", sequence: 1, position: 0, page: succeeded }) +
  frame({ type: "batchEnded", sequence: 2, status: "completed" })

/**
 * A stand-in of an Engine on 127.0.0.1, closed with the scope, that answers
 * each request with status 200, a `Content-Type` field for each of `fields`,
 * as its bytes, and `body`, and then holds the connection open; with its URL
 * and a wait for `count` of its connections to have closed. Its answer is
 * written to the socket by hand, since Node's own server refuses to send
 * some of the bytes a field can hold.
 */
const answering = (fields: ReadonlyArray<Uint8Array>, body: string) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const sockets = new Set<Socket>()
      let closed = 0
      const waiting: Array<{ readonly count: number; readonly resolve: () => void }> = []
      const server = createServer((socket) => {
        sockets.add(socket)
        socket.on("close", () => {
          closed += 1
          for (const each of waiting) if (closed >= each.count) each.resolve()
        })
        socket.once("data", () => {
          const sent = Buffer.from(body)
          socket.write(Buffer.concat([
            Buffer.from("HTTP/1.1 200 OK\r\n"),
            ...fields.flatMap((field) => [Buffer.from("Content-Type: "), field, Buffer.from("\r\n")]),
            Buffer.from(`Transfer-Encoding: chunked\r\n\r\n${sent.length.toString(16)}\r\n`),
            sent,
            Buffer.from("\r\n")
          ]))
        })
      })
      const closedConnections = (count: number) =>
        Effect.promise(() =>
          new Promise<void>((resolve) => {
            if (closed >= count) resolve()
            else waiting.push({ count, resolve })
          })
        )
      return new Promise<
        {
          readonly server: typeof server
          readonly sockets: Set<Socket>
          readonly closedConnections: typeof closedConnections
        }
      >((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, sockets, closedConnections })))
    }),
    ({ server, sockets }) =>
      Effect.sync(() => {
        for (const socket of sockets) socket.destroy()
        server.close()
      })
  ).pipe(
    Effect.map(({ closedConnections, server }) => {
      const address = server.address()
      return {
        url: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`,
        closedConnections
      }
    })
  )

/** A field's bytes: `text`'s own, as each character's code where all are under 0x100, and as UTF-8 otherwise. */
const bytes = (text: string) => Buffer.from(text, /^[\0-\xff]*$/.test(text) ? "latin1" : "utf8")

/**
 * A follow of a job's events through both clients, of an Engine that answers
 * with `fields` and `body`: the events each gave, each counted as it came,
 * so that a failure after some still shows them, its failure, and a wait for
 * both connections to have closed.
 */
const followed = (fields: ReadonlyArray<Uint8Array>, body: string) =>
  Effect.gen(function*() {
    const { closedConnections, url } = yield* answering(fields, body)
    const [client, promised] = yield* clients(url)
    const given: Array<unknown> = []
    const ended = yield* Stream.runForEach(client.jobs.events("job"), (event) =>
      Effect.sync(() => {
        given.push(event.data)
      })).pipe(Effect.result)
    const effect = { events: given, failure: ended._tag === "Failure" ? ended.failure : undefined }
    const promise = yield* Effect.promise(async () => {
      const each: Array<unknown> = []
      try {
        for await (const event of promised.jobs.events("job")) each.push(event.data)
        return { events: each, failure: undefined }
      } catch (failure) {
        return { events: each, failure }
      }
    })
    return { effect, promise, closedConnections }
  })

describe("A follow of a job's events", () => {
  it.effect.each([
    "text/event-stream",
    "text/event-stream; charset=utf-8",
    "text/event-stream ;charset=utf-8",
    "Text/Event-Stream",
    // A quoted value may hold a comma, a semicolon and an escaped quote; a parameter may be empty.
    "text/event-stream; charset=\"utf-8\"; note=\"a, b; \\\"c\\\"\"",
    "text/event-stream;",
    // A quoted value may hold any byte from 0x80, which HTTP takes as `obs-text`: here UTF-8's, there Latin-1's.
    "text/event-stream; note=\"\u2603\"",
    "text/event-stream; note=\"\u00e9\""
  ])(
    "reads an answer of server-sent events' content type with parameters or none, %j, through both clients",
    (type) =>
      Effect.gen(function*() {
        const { effect, promise } = yield* followed([bytes(type)], batchEnded)
        for (const each of [effect, promise]) {
          assert.isUndefined(each.failure)
          assert.deepStrictEqual(each.events, [{ type: "batchEnded", sequence: 1, status: "completed" }])
        }
      }).pipe(Effect.scoped)
  )

  it.effect("reads the stream the refusals below are given whole, typed as server-sent events, through both clients", () =>
    Effect.gen(function*() {
      const { effect, promise } = yield* followed([bytes("text/event-stream")], events)
      for (const each of [effect, promise]) {
        assert.isUndefined(each.failure)
        assert.deepStrictEqual(each.events, [
          { type: "pageEnded", sequence: 1, position: 0, page: succeeded },
          { type: "batchEnded", sequence: 2, status: "completed" }
        ])
      }
    }).pipe(Effect.scoped))

  it.effect.each<readonly [string, ReadonlyArray<string>, string, string]>([
    [
      "JSON",
      ["application/json"],
      JSON.stringify({ data: { status: "ok" }, meta: { requestId: "r1" } }),
      "application/json"
    ],
    ["a proxy's page", ["text/html"], "<html>A proxy's page</html>", "text/html"],
    ["a longer word", ["text/event-streams"], events, "text/event-streams"],
    ["a type that only begins so", ["text/event-stream-invalid"], events, "text/event-stream-invalid"],
    // A long s, sent as UTF-8, which Unicode's case rules fold to an s; the client reads each of its bytes.
    ["a long s", ["text/event-\u017ftream"], events, "text/event-\u00c5\u00bftream"],
    // A no-break space, sent as its one byte of Latin-1, which JavaScript's white space holds.
    [
      "a no-break space before its parameter",
      ["text/event-stream\u00a0; charset=utf-8"],
      events,
      "text/event-stream\u00a0; charset=utf-8"
    ],
    // Two fields, which the runtime's `fetch` joins with a comma, the first of server-sent events.
    [
      "two fields of two types",
      ["text/event-stream; charset=utf-8", "text/html"],
      events,
      "text/event-stream; charset=utf-8, text/html"
    ],
    [
      "two fields of one type",
      ["text/event-stream", "text/event-stream"],
      events,
      "text/event-stream, text/event-stream"
    ],
    // One field of two types, as an intermediary that joins two fields writes them.
    [
      "one field of two types",
      ["text/event-stream; charset=utf-8, text/html"],
      events,
      "text/event-stream; charset=utf-8, text/html"
    ],
    ["a parameter with no value", ["text/event-stream; charset"], events, "text/event-stream; charset"],
    ["an empty type", [""], events, "untyped"],
    ["no type", [], events, "untyped"]
  ])(
    "refuses an answer that is not server-sent events, %s, through both clients, and closes it",
    ([, fields, body, said]) =>
      Effect.gen(function*() {
        const { closedConnections, effect, promise } = yield* followed(fields.map(bytes), body)
        const reason = `it is ${said}, not server-sent events`
        for (const each of [effect, promise]) {
          assert.deepStrictEqual(each.events, [])
          assert.instanceOf(each.failure, UnexpectedResponse)
          assert.deepInclude(each.failure, { status: 200, reason })
        }
        // Each client's connection, its body never ended by the stand-in, closed by the client.
        yield* closedConnections(2)
      }).pipe(Effect.scoped)
  )

  it.effect("given a control character after the type, fails as the runtime's `fetch` refuses the answer, through both clients", () =>
    Effect.gen(function*() {
      const { url } = yield* answering([bytes("text/event-stream\u001c")], events)
      const [client, promised] = yield* clients(url)
      assert.instanceOf(yield* Effect.flip(Stream.runCollect(client.jobs.events("job"))), EngineUnreachable)
      assert.instanceOf(
        yield* rejection(async () => {
          for await (const event of promised.jobs.events("job")) void event
        }),
        EngineUnreachable
      )
    }).pipe(Effect.scoped))
})

/** The type of server-sent events, as the Engine writes it. */
const eventStream = "text/event-stream"

/**
 * Characters a field may hold, each given as its UTF-8 bytes: the letters
 * Unicode's case rules fold to an ASCII one, a long s, the Kelvin sign and
 * the dotted and dotless i; white space of Unicode's and JavaScript's beside
 * HTTP's space and tab; control characters, which the runtime's `fetch`
 * refuses before the check but another HTTP client may give it; those a
 * media type's parameters are written with; and HTTP's other separators,
 * which its grammar puts in no token.
 */
const fieldCharacters = [
  "\u017f",
  "\u212a",
  "\u0130",
  "\u0131",
  " ",
  "\t",
  "\u000b",
  "\u001c",
  "\u0000",
  "\u007f",
  "\u00a0",
  "\u2028",
  "\u3000",
  ";",
  "=",
  "\"",
  "\\",
  ",",
  "a",
  "-",
  "/",
  "(",
  ")",
  "<",
  ">",
  "@",
  ":",
  "?",
  "[",
  "]",
  "{",
  "}",
  "\u00e9",
  "\u2603"
] as const

/** A choice among `values`. */
const oneOf = <const Values extends ReadonlyArray<string>>(values: Values) => Arbitrary.schema(Schema.Literals(values))

/** Parameters as a server writes them, `; charset=utf-8` or `;note="a, b"`, or any text of the field's characters. */
const Parameters = Arbitrary.all({
  written: Arbitrary.schema(Schema.Boolean),
  text: Arbitrary.map(Arbitrary.array(oneOf(fieldCharacters), { maxLength: 12 }), (each) => each.join("")),
  parameters: Arbitrary.array(
    Arbitrary.all({
      space: oneOf(["", " ", "\t "]),
      value: oneOf(["utf-8", "\"utf-8\"", "\"a, b\"", "\"a; b\"", "\"\\\"\"", "\"\\", "\"\u2603\"", "a,b", ""])
    }),
    { maxLength: 3 }
  )
}).pipe(
  Arbitrary.map(({ parameters, text, written }) =>
    written ? parameters.map(({ space, value }) => `${space};${space}charset=${value}`).join("") : text
  )
)

/**
 * A field of the type of server-sent events in any case, one character of
 * it replaced by another or none, then parameters, as the runtime's `fetch`
 * gives a field: one character for each of its UTF-8 bytes.
 */
const ContentType = Arbitrary.all({
  capitals: Arbitrary.array(Arbitrary.schema(Schema.Boolean), {
    minLength: eventStream.length,
    maxLength: eventStream.length
  }),
  replaced: Arbitrary.schema(Schema.UndefinedOr(Schema.Struct({
    at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: eventStream.length - 1 })),
    by: Schema.Literals(fieldCharacters)
  }))),
  parameters: Parameters
}).pipe(
  Arbitrary.map(({ capitals, parameters, replaced }) => {
    const spelled = eventStream.split("").map((each, at) => capitals[at] === true ? each.toUpperCase() : each)
    if (replaced !== undefined) spelled[replaced.at] = replaced.by
    return Buffer.from(`${spelled.join("")}${parameters}`, "utf8").toString("latin1")
  })
)

const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"
const quoted = "\"(?:[\\t \\x21\\x23-\\x5b\\x5d-\\x7e\\x80-\\xff]|\\\\[\\t \\x21-\\x7e\\x80-\\xff])*\""
/**
 * A media type of server-sent events, as RFC 9110's grammar writes it, over
 * a field's bytes, each one character, whose case rules are ASCII's: the
 * type, then parameters, each a `;` and nothing or a token, `=` and a token
 * or a quoted string, with spaces and tabs around the `;`. The test's own
 * reading, apart from the SDK's: a pattern, where the SDK scans by hand.
 */
const grammar = new RegExp(`^text/event-stream[ \\t]*(?:;[ \\t]*(?:${token}=(?:${token}|${quoted})[ \\t]*)?)*$`, "i")

const child = fileURLToPath(new URL("FollowProcess.ts", import.meta.url))

/** How long the child may take to load the SDK's sources and say it started, which a busy machine slows. */
const startLimit = 20_000

/**
 * How long the child may take to read its control after it said it started,
 * which a busy machine slows too: on a hosted Windows runner, in 300 runs of
 * the cases below, the control's read took 47 to 192 ms as the child measured
 * it, while the child's start took up to 3,235 ms.
 */
const controlLimit = 10_000

/** How long the read after the control may take, at the least. */
const readLimit = 2_000

/**
 * How many times the control's read the read after it may take: the machine's
 * pace, measured in the same process just before, so that a slow moment of
 * the machine lengthens the bound with it. The control is the process's first
 * read, so it also pays for the first use of the clients' code, which the
 * read after it does not.
 */
const controlMultiple = 10

/**
 * The longest the helper below may give a process, given the limits above:
 * the start's bound, the control's, and the most the read after it may be
 * given, the multiple of the control's bound.
 */
const longestBounds = startLimit + controlLimit + Math.max(readLimit, controlMultiple * controlLimit)

/** A case's own limit: the helper's longest bounds, with 5 s for the stand-ins and the close. */
const caseLimit = longestBounds + 5_000

const startedLine = "started\n"

/** The lines before the JSON: `started`, then `control` and the time the process took to read its control, in ms. */
const controlLines = /^started\ncontrol (\d+)\n/

/**
 * What a Node process run with `args` prints, as JSON, after a line `started`
 * and a line `control` with the time its control's read took, as it measured
 * it; or a failure of the test when it has not said it started within
 * `limits.start` milliseconds, has not said it read its control within
 * `limits.control` milliseconds of starting, or has not ended within
 * `limits.read` milliseconds of that, or `controlMultiple` times the control's
 * time, at most `limits.control`, where that is longer. The process measures
 * its control itself, so that lines that reach this process together, as when
 * it was held, still give the control's time. The process is killed when a
 * time passes, or when the test is interrupted, and the read ends only once it
 * has exited, so that none is left running. `spawned` is given its handle.
 */
const inAProcess = (
  args: ReadonlyArray<string>,
  limits: { readonly start: number; readonly control: number; readonly read: number },
  spawned: (process: ChildProcess) => void = () => undefined
) =>
  Effect.callback<unknown>((resume) => {
    const reader = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] })
    spawned(reader)
    const closed = new Promise<void>((resolve) => reader.once("close", () => resolve()))
    let printed = ""
    let stopped: string | undefined
    const stopAfter = (milliseconds: number, why: string) =>
      setTimeout(() => {
        stopped = why
        reader.kill("SIGKILL")
      }, milliseconds)
    let timer = stopAfter(limits.start, `the process did not start within ${limits.start} ms`)
    let started = false
    // Where the JSON begins, once the control's line has come.
    let jsonFrom: number | undefined
    reader.stdout.setEncoding("utf8")
    reader.stdout.on("data", (chunk: string) => {
      printed += chunk
      // Both lines may come in one chunk: each is read in turn.
      if (!started && printed.startsWith(startedLine)) {
        started = true
        clearTimeout(timer)
        timer = stopAfter(
          limits.control,
          `the process did not read its control within ${limits.control} ms of starting`
        )
      }
      const lines = started && jsonFrom === undefined ? controlLines.exec(printed) : null
      if (lines !== null) {
        jsonFrom = lines[0].length
        clearTimeout(timer)
        const took = Number(lines[1])
        const bound = Math.max(limits.read, controlMultiple * Math.min(took, limits.control))
        timer = stopAfter(
          bound,
          `the process did not end within ${bound} ms of reading its control, which it says took ${took} ms`
        )
      }
    })
    reader.once("close", (code) => {
      clearTimeout(timer)
      if (stopped !== undefined) resume(Effect.die(new Error(stopped)))
      else if (code === 0 && jsonFrom !== undefined) resume(Effect.succeed(JSON.parse(printed.slice(jsonFrom))))
      else resume(Effect.die(new Error(`the process ended with ${String(code)}: ${printed}`)))
    })
    // On the test's interruption: Node sends no signal through the handle once the process has exited.
    return Effect.promise(() => {
      clearTimeout(timer)
      reader.kill("SIGKILL")
      return closed
    })
  })

/**
 * What `FollowProcess.ts` prints of a follow at `url`, read within
 * `readLimit` milliseconds, or `controlMultiple` times its follow at
 * `controlUrl` where that is longer, of that follow's end.
 */
const readInAProcess = (controlUrl: string, url: string) =>
  inAProcess([child, controlUrl, url], { start: startLimit, control: controlLimit, read: readLimit })

/**
 * A Node process that writes `lines` at once, and then exits by itself, with
 * status 3 and no signal, `longestBounds` after it starts: after any kill a
 * case below asserts, however late its lines reach the test, so that its own
 * exit never comes first; and within a case's limit, so that a helper that
 * loses its kill fails the case on the signal instead of waiting for an exit
 * that never comes.
 */
const writing = (lines: string) => [
  "-e",
  `process.stdout.write(${JSON.stringify(lines)}); setTimeout(() => process.exit(3), ${longestBounds})`
]

/**
 * A Node process whose control, it says, took a second, and whose read after
 * it then takes a second and ends with `{}`: past a read bound of 300 ms, and
 * within ten times the control's.
 */
const slowControl = [
  "-e",
  "process.stdout.write('started\\ncontrol 1000\\n'); setTimeout(() => process.stdout.write('{}'), 1_000)"
]

describe("A test's read in a process of its own", () => {
  it.effect.each(
    [
      [
        "does not say it started",
        writing(""),
        { start: 300, control: 300, read: 300 },
        "the process did not start within 300 ms"
      ],
      // The long start bound, so that a slow start on a busy machine cannot fail the case on another bound.
      [
        "says it started and does not read its control",
        writing(startedLine),
        { start: startLimit, control: 300, read: 300 },
        "the process did not read its control within 300 ms of starting"
      ],
      [
        "reads its control at once and does not end",
        writing("started\ncontrol 0\n"),
        { start: startLimit, control: controlLimit, read: 300 },
        "the process did not end within 300 ms of reading its control, which it says took 0 ms"
      ],
      [
        "reads its control in 100 ms and does not end",
        writing("started\ncontrol 100\n"),
        { start: startLimit, control: controlLimit, read: 300 },
        "the process did not end within 1000 ms of reading its control, which it says took 100 ms"
      ],
      // The multiple is taken of the control's own bound at most, so that a case's limit can hold every bound.
      [
        "says its control took longer than its bound and does not end",
        writing("started\ncontrol 99999\n"),
        { start: startLimit, control: 100, read: 300 },
        "the process did not end within 1000 ms of reading its control, which it says took 99999 ms"
      ]
    ] as const
  )(
    "kills a process that %s in its time, and ends only once it has exited",
    ([, args, limits, said]) =>
      Effect.gen(function*() {
        const spawned: Array<ChildProcess> = []
        const read = yield* Effect.exit(inAProcess(args, limits, (each) => spawned.push(each)))
        assert.isTrue(Exit.isFailure(read))
        if (Exit.isFailure(read)) assert.include(Cause.pretty(read.cause), said)
        // Set when the process has exited, which the read waited for.
        assert.strictEqual(spawned[0]?.signalCode, "SIGKILL")
      }),
    // The helper's bounds, which a slow start on a busy machine may reach, and not Vitest's default.
    { timeout: caseLimit }
  )

  it.effect(
    "lets a read past its own bound end within ten times its control's time",
    () =>
      Effect.gen(function*() {
        const read = yield* inAProcess(slowControl, { start: startLimit, control: controlLimit, read: 300 })
        assert.deepStrictEqual(read, {})
      }),
    { timeout: caseLimit }
  )

  // On the live clock, so that the time out interrupts the read after 300 ms of real time.
  it.live("kills the process when the test is interrupted, and ends only once it has exited", () =>
    Effect.gen(function*() {
      const spawned: Array<ChildProcess> = []
      const read = yield* inAProcess(
        writing(""),
        { start: startLimit, control: controlLimit, read: readLimit },
        (each) => spawned.push(each)
      ).pipe(Effect.timeoutOption("300 millis"))
      assert.isTrue(Option.isNone(read))
      assert.strictEqual(spawned[0]?.signalCode, "SIGKILL")
    }))
})

describe("A follow's content type", () => {
  it.prop(
    "is read as server-sent events exactly when its value is, by HTTP's grammar of a media type",
    [ContentType],
    ([value]) => assert.strictEqual(isEventStream(value), grammar.test(value), JSON.stringify(value)),
    { arbitrary: { runs: 2_000 } }
  )

  // Each part the grammar lets repeat, to 16,000 bytes, near the most of a head the runtime's `fetch` takes, 16 KiB,
  // the quoted pairs in one value with no end, then a comma, which no parameter holds, so that the whole field is
  // read before it is refused. A reading that backtracks takes time that grows without bound with such a field, read
  // before any byte of the body, and holds the thread all through, so that no timer of this process could end the
  // case: the read runs in a process of its own, killed once its time is up. That time is 2 s, or ten times the same
  // process's read of a control just before, where that is longer: a field of the same length whose comma comes right
  // after the type, which a reading from the type onward, as the SDK's is, refuses at that comma, so that the bound
  // follows the machine's pace at that moment.
  it.effect.each([
    ["a semicolon and a space", "; ".repeat(8_000)],
    ["a space", " ".repeat(16_000)],
    ["a tab", "\t".repeat(16_000)],
    ["an empty parameter", ";".repeat(16_000)],
    ["a parameter", ";a=b".repeat(4_000)],
    ["a quoted pair", `; a="${"\\\"".repeat(8_000)}`]
  ])(
    "of a long field that is not server-sent events, %s repeated, is refused in time of its length, through both clients",
    ([, parameters], { task }) =>
      Effect.gen(function*() {
        // The case's own limit holds every bound the helper may give, with 5 s for the stand-ins' setup and the close.
        assert.isAtLeast(task.timeout, caseLimit)
        const controlEngine = yield* answering([bytes(`${eventStream},${parameters}`)], batchEnded)
        const { url } = yield* answering([bytes(`${eventStream}${parameters},`)], batchEnded)
        const read = yield* readInAProcess(controlEngine.url, url)
        // No event given, and the refusal, through each client.
        assert.deepStrictEqual(read, {
          effect: { events: 0, failure: "UnexpectedResponse" },
          promise: { events: 0, failure: "UnexpectedResponse" }
        })
      }).pipe(Effect.scoped),
    { timeout: caseLimit }
  )
})
