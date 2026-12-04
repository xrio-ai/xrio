// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it, layer } from "@effect/vitest"
import { exportedAt, isolated, makeCollector } from "@xrio-dev/engine/test/Collector"
import { macosOnLinux } from "@xrio-dev/engine/test/OsRefusals"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { join } from "node:path"
import { BatchResponse, EngineOutdated, ErrorBody, JobEventResponse } from "xrio-contract"
import { EngineConnection, EngineNotReached } from "../src/EngineConnection.ts"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import { idleEngine } from "./IdleEngine.ts"
import { withoutShellProxies } from "./Proxies.ts"
import { listenerEngine, listening } from "./RestClient.ts"
import { xrio } from "./Xrio.ts"

// The client is given its key, but a proxy of the shell's could still carry its requests elsewhere.
withoutShellProxies()

const readBatch = Schema.decodeUnknownEffect(Schema.fromJsonString(BatchResponse))
const readEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(JobEventResponse))
const readError = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))

/**
 * Each flag's description in `help`, as the CLI writes a command's help, by
 * the flag's name: a line each, the name, its short names and its value's
 * kind, then two blanks or more, then the description.
 */
const flagDescriptions = (help: string): ReadonlyMap<string, string> =>
  new Map(
    help.split("\n").flatMap((line) => {
      const described = /^\s+(--[\w-]+)\S*(?: \S+)*\s{2,}(\S.*)$/u.exec(line)
      return described === null ? [] : [[described[1] ?? "", described[2] ?? ""] as const]
    })
  )

/** What `xrio crawl` says of `--format` beyond what `xrio batch` does: that a Crawl reads each page's links. */
const crawlsLinksSentence = "Each page's links are read to find more pages whether or not links is named"

describe("xrio batch", () => {
  it.effect("says in its help that each page's --timeout counts its wait for its Site's turn, as the contract's timeoutMs does", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["batch", "--help"])
      assert.strictEqual(help.code, 0, help.stderr)
      assert.strictEqual(
        flagDescriptions(help.stdout).get("--timeout"),
        "How many seconds each page may take, its wait for its Site's turn included, from 1 to 290; 60 by default"
      )
    }))

  it.effect("describes each flag it shares with xrio crawl as xrio crawl does, but for what a Crawl reads of each page's links", () =>
    Effect.gen(function*() {
      const batch = yield* xrio(["batch", "--help"])
      const crawl = yield* xrio(["crawl", "--help"])
      assert.strictEqual(batch.code, 0, batch.stderr)
      assert.strictEqual(crawl.code, 0, crawl.stderr)
      const crawls = flagDescriptions(crawl.stdout)
      const shared = [...flagDescriptions(batch.stdout)].filter(([flag]) => crawls.has(flag))
      // The page flags whose descriptions a job's commands give otherwise than xrio fetch, among those compared.
      assert.includeMembers(shared.map(([flag]) => flag), ["--format", "--blocked-page", "--timeout", "--action"])
      for (const [flag, description] of shared) {
        assert.strictEqual(
          crawls.get(flag),
          flag === "--format" ? description.replace(" (choices:", `. ${crawlsLinksSentence} (choices:`) : description,
          flag
        )
      }
    }))
})

describe("xrio batch, through an Engine's REST API", () => {
  // An Engine whose job queue runs no page, so that a Batch stays queued until it is cancelled.
  layer(listening.pipe(Layer.provideMerge(idleEngine)), { excludeTestServices: true })("of an Engine", (it) => {
    it.effect("submits a Batch and writes its id, then shows it, cancels it and follows it to its end", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const submitted = yield* xrio(["batch", "https://a.test/one", "https://a.test/two", "--mode", "http"], options)
        assert.strictEqual(submitted.code, 0, submitted.stderr)
        const id = submitted.stdout.trim()
        assert.match(submitted.stdout, /^\S+\n$/)

        const shown = yield* xrio(["job", "show", id], options)
        assert.strictEqual(shown.code, 0, shown.stderr)
        assert.strictEqual(
          shown.stdout,
          `${id} running: 2 pages, 0 succeeded, 0 failed, 0 cancelled, 0 running, 2 queued\n`
        )
        const shownJson = yield* xrio(["job", "show", id, "--json"], options)
        const read = yield* readBatch(shownJson.stdout.trim())
        assert.deepStrictEqual([read.data.id, read.data.status, read.data.pages.queued], [id, "running", 2])

        const cancelled = yield* xrio(["job", "cancel", id], options)
        assert.strictEqual(cancelled.code, 0, cancelled.stderr)
        const [line, kept] = cancelled.stdout.trimEnd().split("\n")
        assert.strictEqual(line, `${id} cancelled: 2 pages, 0 succeeded, 0 failed, 2 cancelled, 0 running, 0 queued`)
        assert.match(kept ?? "", /^Its results are kept until \d{4}-\d\d-\d\dT/)
        // The cancel again, with --json: the Batch as it then stands, already cancelled.
        const cancelledAgain = yield* xrio(["job", "cancel", id, "--json"], options)
        assert.strictEqual(cancelledAgain.code, 0, cancelledAgain.stderr)
        const cancelledJson = yield* readBatch(cancelledAgain.stdout.trim())
        assert.deepStrictEqual([cancelledJson.data.id, cancelledJson.data.status], [id, "cancelled"])

        // A page a cancel stopped has no event: the Batch's end is its one event.
        const followed = yield* xrio(["job", "events", id], options)
        assert.strictEqual(followed.code, 0, followed.stderr)
        assert.strictEqual(followed.stdout, "1 ended cancelled\n")
        const followedJson = yield* xrio(["job", "events", id, "--json"], options)
        assert.strictEqual(followedJson.code, 0, followedJson.stderr)
        const event = yield* readEvent(followedJson.stdout.trim())
        assert.deepStrictEqual(event.data, { type: "batchEnded", sequence: 1, status: "cancelled" })
      }))

    it.effect("writes the Batch as the Engine queued it with --json, its URLs from the command line and a file", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const fileSystem = yield* FileSystem.FileSystem
        const file = join(yield* fileSystem.makeTempDirectoryScoped(), "urls.txt")
        yield* fileSystem.writeFileString(file, "https://a.test/two\n\n  https://a.test/three  \r\n")
        const submitted = yield* xrio(["batch", "https://a.test/one", "--urls-file", file, "--json"], options)
        assert.strictEqual(submitted.code, 0, submitted.stderr)
        const queued = yield* readBatch(submitted.stdout.trim())
        assert.deepStrictEqual([queued.data.status, queued.data.pages.total], ["running", 3])
        yield* xrio(["job", "cancel", queued.data.id], options)
      }))

    it.effect("refuses what the Engine would before sending anything, with the code of an invalid request", () =>
      Effect.gen(function*() {
        // No Engine at all: what is refused is refused before one is reached, and one reached ends the run as a defect.
        const options = { connection: EngineConnection.of({ connect: () => Effect.die("no Engine is to be reached") }) }
        const none = yield* xrio(["batch"], options)
        assert.strictEqual(none.code, exitCodes.invalid_request)
        assert.match(none.stderr, /^xrio: invalid_request: /)
        const noneJson = yield* xrio(["batch", "--json"], options)
        assert.isString((yield* readError(noneJson.stdout.trim())).error.requestId)
        const httpWait = yield* xrio(
          ["batch", "https://a.test/", "--mode", "http", "--wait-ms", "10", "--json"],
          options
        )
        assert.strictEqual(httpWait.code, exitCodes.invalid_request, httpWait.stderr)
        const body = yield* readError(httpWait.stdout.trim())
        assert.strictEqual(body.error.type, "invalid_request")
        assert.isString(body.error.requestId)
        // On Linux, macOS, which no Session there presents, with why.
        if (process.platform === "linux") {
          const macos = yield* xrio(["batch", "https://a.test/", "--os", "macos", "--json"], options)
          assert.strictEqual(macos.code, exitCodes.invalid_request, macos.stderr)
          assert.strictEqual(
            (yield* readError(macos.stdout.trim())).error.message,
            `Cannot present macos: ${macosOnLinux}`
          )
        }
        // A request the contract's decoder refuses, under the command's id too.
        const notAUrl = yield* xrio(["batch", "not-a-url", "--json"], options)
        assert.strictEqual(notAUrl.code, exitCodes.invalid_request, notAUrl.stderr)
        assert.isString((yield* readError(notAUrl.stdout.trim())).error.requestId)
        const unreadable = yield* xrio(["batch", "--urls-file", "/nonexistent/urls.txt"], options)
        assert.strictEqual(unreadable.code, exitCodes.invalid_request)
        assert.include(unreadable.stderr, "--urls-file cannot be read")
        const unreadableJson = yield* xrio(["batch", "--urls-file", "/nonexistent/urls.txt", "--json"], options)
        assert.isString((yield* readError(unreadableJson.stdout.trim())).error.requestId)
      }))

    it.effect("exports none of a URL's secrets that a --urls-file path holds, when the file cannot be read", () =>
      Effect.gen(function*() {
        const collector = yield* makeCollector()
        // A path that reads as a URL with a password, with a tab after its scheme.
        const path = "https:\t//reader:PWSECRET4471@example.com/urls.txt"
        const ran = yield* xrio(["batch", "--urls-file", path, "--json"], {
          env: { XRIO_OTLP_ENDPOINT: collector.endpoint }
        })
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.notInclude(ran.stdout, "PWSECRET4471")
        assert.include(exportedAt(collector.received, "/v1/traces"), "xrio.batch.urlsIn")
        assert.notInclude(collector.received.map((sent) => sent.body).join("\n"), "PWSECRET4471")
      }).pipe(isolated))

    it.effect("ends with engineUnavailable where no Engine can be reached, saying why", () =>
      Effect.gen(function*() {
        // A connection that reaches none, as the finder gives when no Engine answers and none can be started.
        const connection = EngineConnection.of({
          connect: () =>
            Effect.fail(new EngineNotReached({ reason: "No Engine could be reached on /a/state: it exited" }))
        })
        const ran = yield* xrio(["batch", "https://a.test/"], { connection })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        assert.include(ran.stderr, "No Engine could be reached on /a/state: it exited")
      }))

    it.effect("ends with engine_outdated's code where the running Engine is older than its database, saying what to do", () =>
      Effect.gen(function*() {
        // A connection to an Engine that answered its settings request with engine_outdated (`settingsVerdict`).
        const message = "The database is at version 19 of its schema, from a newer release of xrio, and this Engine " +
          "knows 18, so it reads and writes nothing more there: stop this older xrio, or start it again on the newer " +
          "release"
        const connection = EngineConnection.of({
          connect: () => Effect.fail(new EngineOutdated({ message, databaseVersion: 19, knownVersion: 18 }))
        })
        const ran = yield* xrio(["batch", "https://a.test/"], { connection })
        assert.strictEqual(ran.code, exitCodes.engine_outdated, ran.stderr)
        assert.include(ran.stderr, `xrio: engine_outdated: ${message}`)
      }))

    it.effect("reads the URLs of a Batch from standard input with --urls-file -", () =>
      Effect.gen(function*() {
        const options = yield* listenerEngine
        const submitted = yield* xrio(["batch", "--urls-file", "-", "--json"], {
          ...options,
          stdin: "https://a.test/one\n\n https://a.test/two \n"
        })
        assert.strictEqual(submitted.code, 0, submitted.stderr)
        const queued = yield* readBatch(submitted.stdout.trim())
        assert.strictEqual(queued.data.pages.total, 2)
        yield* xrio(["job", "cancel", queued.data.id], options)
      }))
  })
})
