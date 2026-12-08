// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Array as Arr, Effect, FileSystem } from "effect"
import * as RequestTracing from "../src/RequestTracing.ts"
import { run } from "./RequestTracingProcess.ts"
import { LogLine, logLines, pathOnly } from "./TestProcess.ts"

/**
 * The log lines in a process's stderr, written as JSON, apart from what
 * Node's own debugging prints there.
 */
const jsonLogLines = (stderr: string) => logLines(stderr, (line) => line.startsWith("{"))

/** What a log line says, by its level, its message and what is on. */
const said = (line: typeof LogLine.Type) => [line.level, line.message, line.annotations["on"]]

/** What is on by the trace categories given alone. */
const tracing = (traceCategories: string | undefined) =>
  RequestTracing.requestRecordersIn({ traceCategories, debugEnabled: () => false })

/** What is on by the debugging sections `NODE_DEBUG` names alone. */
const debugging = (sections: ReadonlyArray<string>) =>
  RequestTracing.requestRecordersIn({
    traceCategories: undefined,
    debugEnabled: (section) => sections.includes(section)
  })

/**
 * Runs the process that warns, with `command` (`warn` in its own thread, or
 * `in-worker` in a worker thread), any trace file it writes going in a
 * folder of its own, and gives what it said, once it has ended well.
 */
const warned = (
  options: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>,
  command = "warn"
) =>
  Effect.gen(function*() {
    const traces = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    const filePattern = `--trace-event-file-pattern=${traces}/trace.log`
    const { stdout, stderr, exitCode } = yield* run([filePattern, ...options], [command], {
      ...pathOnly,
      ...environment
    })
    assert.deepStrictEqual([exitCode, stdout], [0, "done"], stderr)
    return (yield* jsonLogLines(stderr)).map(said)
  }).pipe(Effect.scoped)

/** The one warning, with what is on. */
const once = (...on: Arr.NonEmptyReadonlyArray<RequestTracing.RequestRecorder>) => [
  ["WARN", RequestTracing.warning(on), on.join(", ")]
]

/** The one warning in a worker thread, with what is on there. */
const onceInWorker = (...on: ReadonlyArray<RequestTracing.RequestRecorder>) => [
  ["WARN", RequestTracing.workerWarning(on), on.length === 0 ? undefined : on.join(", ")]
]

describe("RequestTracing.requestRecordersIn", () => {
  it("names the trace category node.http among others, and no other category", () => {
    assert.deepStrictEqual(tracing("node.http"), ["trace category node.http"])
    assert.deepStrictEqual(tracing("node.http,v8"), ["trace category node.http"])
    // `node.*` and `node` record no request; the list's last case is what `--trace-events-enabled` turns on.
    for (const categories of [undefined, "", "node", "node.*", "v8", "node,node.async_hooks,v8"]) {
      assert.deepStrictEqual(tracing(categories), [], String(categories))
    }
  })

  it("names each of http and https that NODE_DEBUG names, and nothing for another section", () => {
    assert.deepStrictEqual(debugging(["http"]), ["NODE_DEBUG http"])
    assert.deepStrictEqual(debugging(["https"]), ["NODE_DEBUG https"])
    assert.deepStrictEqual(debugging(["http", "https"]), ["NODE_DEBUG http", "NODE_DEBUG https"])
    assert.deepStrictEqual(debugging(["net", "tls"]), [])
  })
})

describe("RequestTracing.warning and RequestTracing.workerWarning", () => {
  it("say what each diagnostic on records: the trace a URL with its query, https's debugging the signature", () => {
    assert.strictEqual(
      RequestTracing.warning(["trace category node.http", "NODE_DEBUG http", "NODE_DEBUG https"]),
      "Node's own tracing or debugging of requests is on: trace category node.http is on, so the trace file holds the path and query of each request that gets an answer, a webhook URL's among them; NODE_DEBUG http is on, so the process's standard error holds each connection's host and port; NODE_DEBUG https is on, so the process's standard error holds each HTTPS request's headers, a webhook delivery's signature among them"
    )
    assert.notInclude(RequestTracing.warning(["trace category node.http"]), "signature")
    assert.notInclude(RequestTracing.warning(["NODE_DEBUG http"]), "signature")
  })

  it("in a worker thread, say that the Engine cannot tell whether Node traces requests, and whether NODE_DEBUG is on", () => {
    const cannotTell =
      "In a worker thread the Engine cannot tell whether Node traces its requests, since Node gives a worker no API of its own for the process's trace categories; when the trace category node.http is on, the trace file holds the path and query of each request that gets an answer, a webhook URL's among them."
    assert.strictEqual(RequestTracing.workerWarning([]), `${cannotTell} NODE_DEBUG names neither http nor https`)
    assert.strictEqual(
      RequestTracing.workerWarning(["NODE_DEBUG https"]),
      `${cannotTell} NODE_DEBUG https is on, so the process's standard error holds each HTTPS request's headers, a webhook delivery's signature among them`
    )
  })
})

layer(NodeServices.layer, { excludeTestServices: true })("RequestTracing.warn, in a process of its own", (it) => {
  it.effect("warns once for the trace category node.http given in the process's arguments", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* warned(["--trace-event-categories", "v8,node.http"], {}),
        once("trace category node.http")
      )
    }))

  it.effect("warns once for the trace category node.http given in NODE_OPTIONS", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* warned([], { NODE_OPTIONS: "--trace-event-categories=node.http" }),
        once("trace category node.http")
      )
    }))

  it.effect("warns once for NODE_DEBUG naming http or https, read as Node reads it", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* warned([], { NODE_DEBUG: "net,HTTP" }), once("NODE_DEBUG http"))
      assert.deepStrictEqual(yield* warned([], { NODE_DEBUG: "https" }), once("NODE_DEBUG https"))
      assert.deepStrictEqual(yield* warned([], { NODE_DEBUG: "htt*" }), once("NODE_DEBUG http", "NODE_DEBUG https"))
      assert.deepStrictEqual(
        yield* warned(["--trace-event-categories", "node.http"], { NODE_DEBUG: "http,https" }),
        once("trace category node.http", "NODE_DEBUG http", "NODE_DEBUG https")
      )
    }))

  // The child process's exit determines completion because worker startup depends on host scheduling.
  it.effect.each<
    readonly [
      description: string,
      options: ReadonlyArray<string>,
      environment: Readonly<Record<string, string>>,
      on: ReadonlyArray<RequestTracing.RequestRecorder>
    ]
  >([
    ["with node.http tracing on", ["--trace-event-categories", "node.http"], {}, []],
    ["with neither diagnostic on", [], {}, []],
    ["with NODE_DEBUG naming https", [], { NODE_DEBUG: "https" }, ["NODE_DEBUG https"]],
    ["with NODE_DEBUG naming http and https", [], { NODE_DEBUG: "http,https" }, ["NODE_DEBUG http", "NODE_DEBUG https"]]
  ])(
    "warns once in a worker thread %s",
    ([, options, environment, on]) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* warned(options, environment, "in-worker"), onceInWorker(...on))
      }),
    { timeout: 0 }
  )

  it.effect("warns whatever minimum level the logs are given, as `xrio --log-level error` gives them", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* warned([], { NODE_DEBUG: "https", XRIO_TEST_LOG_LEVEL: "Error" }),
        once("NODE_DEBUG https")
      )
    }))

  it.effect("says nothing when neither is on, as with other categories and sections", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* warned([], {}), [])
      assert.deepStrictEqual(
        yield* warned(["--trace-event-categories", "node,node.*,v8"], { NODE_DEBUG: "net,tls" }),
        []
      )
    }))
})

layer(NodeServices.layer, { excludeTestServices: true })("Engine.layer", (it) => {
  it.effect("warns as it starts when Node's own debugging of requests is on, before anything else", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A browser that cannot start, so that the Engine stops once it has warned.
      const browser = `${yield* fileSystem.makeTempDirectoryScoped()}/browser`
      yield* fileSystem.writeFileString(browser, "#!/bin/sh\nexit 1\n")
      yield* fileSystem.chmod(browser, 0o755)
      const stateDirectory = yield* fileSystem.makeTempDirectoryScoped()
      const { stdout, stderr, exitCode } = yield* run([], ["engine", stateDirectory, browser], {
        ...pathOnly,
        NODE_DEBUG: "http"
      })
      assert.deepStrictEqual([exitCode, stdout], [0, "failed\ndone"], stderr)
      const [first] = yield* jsonLogLines(stderr)
      assert.deepStrictEqual(first === undefined ? [] : said(first), [
        "WARN",
        RequestTracing.warning(["NODE_DEBUG http"]),
        "NODE_DEBUG http"
      ])
    }).pipe(Effect.scoped))
})
