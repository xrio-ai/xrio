// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ErrorBody } from "@xrio/contract"
import { Browser } from "@xrio/driver"
import { Effect, FileSystem, Schema } from "effect"
import { createServer, type Server } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { engineUnavailable, exitCodes, usageError } from "../src/ExitCode.ts"
import { xrio } from "./Xrio.ts"

// A browser that does not exist: nothing in these tests gets as far as starting one.
const noBrowser = ["--browser", "/nonexistent/xrio-browser"]

// Whether a headed browser can start here, as the command reads it: anywhere but on Linux without Xvfb.
const headedStarts = process.platform !== "linux" || await Effect.runPromise(
  Browser.virtualDisplayAvailable(Browser.environmentFrom(process.env)).pipe(Effect.provide(NodeServices.layer))
)

/** `count` URLs, each another page of one site. */
const urls = (count: number) => Array.from({ length: count }, (_, index) => `https://example.com/${index}`)

describe("xrio fetch, before any page is fetched", () => {
  it.effect("calls a URL that is not one an invalid request, and says why on standard error", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "not-a-url", ...noBrowser])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.strictEqual(ran.stdout, "")
      assert.match(ran.stderr, /^xrio: invalid_request: Expected an absolute URL/)
    }))

  it.effect("writes the error as JSON to standard output with --json", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "not-a-url", "--json", ...noBrowser])
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
      assert.deepStrictEqual([body.error.type, body.error.retryable], ["invalid_request", false])
      assert.match(body.error.requestId ?? "", /^[\da-f-]{36}$/)
      assert.strictEqual(ran.code, exitCodes.invalid_request)
    }))

  it.effect("writes several Formats only as JSON", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "https://example.com/", "-f", "links", "-f", "metadata", ...noBrowser])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, "--json")
    }))

  it.effect("writes several URLs only as JSON, and takes no more than 10", () =>
    Effect.gen(function*() {
      const plain = yield* xrio(["fetch", ...urls(2), ...noBrowser])
      assert.strictEqual(plain.code, exitCodes.invalid_request)
      assert.match(plain.stderr, /^xrio: invalid_request: Several URLs are written only as JSON: add --json/)
      const eleven = yield* xrio(["fetch", ...urls(11), "--json", ...noBrowser])
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(eleven.stdout.trim())
      assert.deepStrictEqual([eleven.code, body.error.type], [exitCodes.invalid_request, "invalid_request"])
      assert.include(body.error.message, "Expected at most 10 URLs; a Batch takes more")
      // Ten get as far as starting the Engine.
      assert.strictEqual((yield* xrio(["fetch", ...urls(10), "--json", ...noBrowser])).code, engineUnavailable)
    }))

  it.effect("exits with its own code when the Engine cannot start, and says why", () =>
    Effect.gen(function*() {
      const ran = yield* xrio([
        "fetch",
        "https://example.com/",
        ...noBrowser,
        "--location-database",
        "/nonexistent/location.mmdb"
      ])
      assert.strictEqual(ran.code, engineUnavailable)
      assert.match(ran.stderr, /^xrio: .*(location database|browser)/)
    }))

  it.effect("exits with the same code, naming the state directory's database, when a newer xrio wrote it", () =>
    Effect.gen(function*() {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      // A database at a version beyond any this xrio knows.
      const database = new DatabaseSync(`${directory}/engine.db`)
      database.exec("PRAGMA user_version = 1000")
      database.close()
      const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--state-directory", directory])
      assert.strictEqual(ran.code, engineUnavailable)
      assert.match(ran.stderr, /^xrio: The state directory's database cannot be used: .*newer Engine/)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("exits like an invalid request when it cannot read the command line, and 0 for help", () =>
    Effect.gen(function*() {
      assert.strictEqual((yield* xrio(["fetch", "--no-such-flag"])).code, usageError)
      assert.strictEqual((yield* xrio(["fetch"])).code, usageError)
      assert.strictEqual((yield* xrio(["fetch", "--help"])).code, 0)
    }))
})

describe("xrio fetch, refusing what it can before the browser starts", () => {
  it.effect("keeps the help for a command line it cannot read off standard output, even with --json", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "--no-such-flag", "--json"])
      assert.deepStrictEqual([ran.code, ran.stdout], [usageError, ""])
      assert.include(ran.stderr, "USAGE")
      // Asked for, the help is the output.
      const help = yield* xrio(["fetch", "--help"])
      assert.deepStrictEqual([help.code, help.stdout.includes("USAGE")], [0, true])
    }))

  it.effect("refuses with the code of what is wrong, without a browser to start", () =>
    Effect.gen(function*() {
      const cases = [
        [["http://10.0.0.1/"], exitCodes.forbidden_target],
        // A Mode the Fetcher carries out gets as far as starting the Engine; headed, on Linux, only with Xvfb.
        [["https://example.com/", "--mode", "http"], engineUnavailable],
        [["https://example.com/", "--mode", "headed"], headedStarts ? engineUnavailable : exitCodes.invalid_request],
        // Letting auto read a page in http gets as far as starting the Engine; with a named Mode, it does not.
        [["https://example.com/", "--http-in-auto"], engineUnavailable],
        [["https://example.com/", "--http-in-auto", "--mode", "auto"], engineUnavailable],
        [["https://example.com/", "--http-in-auto", "--mode", "headless"], exitCodes.invalid_request],
        [["https://example.com/", "--http-in-auto", "--mode", "http"], exitCodes.invalid_request],
        [["https://example.com/", "--country", "de"], exitCodes.invalid_request],
        [["https://example.com/", "--os", "android"], usageError],
        // Elsewhere than on Linux, only the machine's own; on Linux, it depends on the browser.
        [
          ["https://example.com/", "--os", "linux"],
          process.platform === "linux" ? engineUnavailable : exitCodes.invalid_request
        ],
        [["https://example.com/", "--allow", "bad entry!"], exitCodes.invalid_request],
        [["https://example.com/", "--referer", "/results"], exitCodes.invalid_request],
        // A referer the request can carry gets as far as starting the Engine.
        [["https://example.com/", "--referer", "https://www.example.org/"], engineUnavailable],
        [["https://example.com/", "--no-referer"], engineUnavailable],
        [["https://example.com/", "--no-humanize"], engineUnavailable],
        [["https://example.com/", "--referer", "https://www.example.org/", "--no-referer"], exitCodes.invalid_request],
        // A wait condition the request can carry gets as far as starting the Engine; two, or one in http Mode, do not.
        [["https://example.com/", "--wait-for-selector", "#price"], engineUnavailable],
        [["https://example.com/", "--wait-for-visible", "#price"], engineUnavailable],
        [["https://example.com/", "--wait-for-text", "In stock"], engineUnavailable],
        [["https://example.com/", "--wait-for-network-quiet"], engineUnavailable],
        [["https://example.com/", "--wait-ms", "2000"], engineUnavailable],
        [["https://example.com/", "--wait-for-selector", "#price", "--wait-ms", "2000"], exitCodes.invalid_request],
        [["https://example.com/", "--wait-for-network-quiet", "--mode", "http"], exitCodes.invalid_request],
        // Actions the request can carry get as far as starting the Engine; one that is no JSON, or no action, does not, nor any in http Mode.
        [["https://example.com/", "--action", "{\"type\":\"click\",\"selector\":\"#more\"}"], engineUnavailable],
        [
          [
            "https://example.com/",
            "--action",
            "{\"type\":\"type\",\"selector\":\"#q\",\"text\":\"rivers\\n\"}",
            "--action",
            "{\"type\":\"scroll\",\"y\":600}"
          ],
          engineUnavailable
        ],
        [["https://example.com/", "--action", "{\"type\":\"script\",\"code\":\"return 1\"}"], engineUnavailable],
        [["https://example.com/", "--action", "click #more"], exitCodes.invalid_request],
        [["https://example.com/", "--action", "{\"type\":\"click\"}"], exitCodes.invalid_request],
        [["https://example.com/", "--action", "{\"type\":\"script\",\"code\":\"\"}"], exitCodes.invalid_request],
        [
          ["https://example.com/", "--action", "{\"type\":\"click\",\"selector\":\"a\"}", "--mode", "http"],
          exitCodes.invalid_request
        ],
        [["https://example.com/", "--wait-for-text", ""], exitCodes.invalid_request],
        [["https://example.com/", "--wait-ms", "0"], usageError],
        [["https://example.com/", "--timeout", "0"], usageError],
        [["https://example.com/", "--max-age", "-1"], usageError],
        [["https://example.com/", "--max-age", "60"], engineUnavailable],
        [["https://example.com/", "--price-per-gigabyte", "-1"], usageError],
        [["https://example.com/", "--price-per-browser-hour", "an hour"], usageError],
        [["https://example.com/", "--price-per-gigabyte", "4.5", "--price-per-browser-hour", "0"], engineUnavailable],
        // Beyond 2^53 - 1, a rate could make a price overflow.
        [["https://example.com/", "--price-per-gigabyte", "1e308"], usageError],
        [["https://example.com/", "--echo-endpoint", "not a url"], usageError],
        [["https://example.com/", "--screenshot-area", "page"], exitCodes.invalid_request],
        [["https://example.com/", "--screenshot", "page.png", "--screenshot-area", "element"], usageError],
        // A refused page is asked for with or without its Screenshot.
        [["https://example.com/", "--blocked-page"], engineUnavailable],
        [["https://example.com/", "--screenshot", "page.png", "--mode", "http"], exitCodes.invalid_request],
        [["https://example.com/", "--screenshot", "page.png", "--screenshot-area", "page"], engineUnavailable],
        // For several URLs, what their pages share is refused before the
        // browser starts, and a URL the Guard refuses fails its page alone.
        [
          ["https://example.com/", "https://example.org/", "--json", "--mode", "http", "--wait-for-network-quiet"],
          exitCodes.invalid_request
        ],
        [["https://example.com/", "https://example.org/", "--json", "--country", "de"], exitCodes.invalid_request],
        [["https://example.com/", "not-a-url", "--json"], exitCodes.invalid_request],
        [["https://example.com/", "http://10.0.0.1/", "--json"], engineUnavailable],
        [
          ["https://example.com/", "https://example.org/", "--json", "--screenshot", "page.png"],
          exitCodes.invalid_request
        ]
      ] as const
      for (const [args, code] of cases) {
        const ran = yield* xrio(["fetch", ...args, ...noBrowser])
        assert.strictEqual(ran.code, code, `${args.join(" ")}: ${ran.stderr}`)
      }
    }))

  it.effect.skipIf(process.platform !== "linux")(
    "refuses --mode headed on Linux without Xvfb on the browser's PATH, before the browser starts, naming Xvfb",
    () =>
      Effect.gen(function*() {
        const empty = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        // The browser's environment is this process's own, not the settings' (`Settings.engineOptions`).
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const path = process.env["PATH"]
            process.env["PATH"] = empty
            return path
          }),
          (path) =>
            Effect.sync(() => {
              if (path === undefined) Reflect.deleteProperty(process.env, "PATH")
              else process.env["PATH"] = path
            })
        )
        const ran = yield* xrio(["fetch", "https://example.com/", "--mode", "headed", ...noBrowser])
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(ran.stderr, "Xvfb")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("names the state directory, before the browser starts, when it cannot keep its state there", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A file where the directory should be.
      const file = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      yield* fileSystem.writeFileString(file, "")
      const ran = yield* xrio(["fetch", "https://example.com/", "--state-directory", file, ...noBrowser])
      assert.strictEqual(ran.code, engineUnavailable)
      assert.isTrue(ran.stderr.startsWith(`xrio: The Engine's state cannot be kept at ${file}: `), ran.stderr)
      assert.include(ran.stderr, "--state-directory names where to keep it")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("says with --json, as an error body, why the Engine could not start", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "https://example.com/", "--json", ...noBrowser])
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
      assert.deepStrictEqual([ran.code, body.error.type], [engineUnavailable, "internal"])
    }))

  it.effect("reads the proxy from XRIO_PROXY: empty is none, and it must have -session-", () =>
    Effect.gen(function*() {
      const direct = yield* xrio(["fetch", "https://example.com/", "--country", "DE", ...noBrowser], {
        env: { XRIO_PROXY: "" }
      })
      assert.strictEqual(direct.code, exitCodes.invalid_request, direct.stderr)
      // Accepted, a country with it: it gets as far as starting the Engine.
      const proxied = yield* xrio(["fetch", "https://example.com/", "--country", "de", ...noBrowser], {
        env: { XRIO_PROXY: "http://user-country-us-session-abc:secret@127.0.0.1:8000" }
      })
      assert.strictEqual(proxied.code, engineUnavailable, proxied.stderr)
      assert.notInclude(proxied.stderr, "XRIO_PROXY cannot be used")
      const noSession = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
        env: { XRIO_PROXY: "http://user-country-us:secret@127.0.0.1:8000" }
      })
      assert.strictEqual(noSession.code, engineUnavailable)
      assert.include(noSession.stderr, "XRIO_PROXY cannot be used: its user name has no -session-")
      assert.notInclude(direct.stderr + proxied.stderr + noSession.stderr, "secret")
    }))

  it.effect("reads the maximum age from XRIO_MAX_AGE, in whole seconds of at least 0", () =>
    Effect.gen(function*() {
      for (const [value, code] of [["600", engineUnavailable], ["-1", usageError], ["soon", usageError]] as const) {
        const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser], { env: { XRIO_MAX_AGE: value } })
        assert.strictEqual(ran.code, code, `${value}: ${ran.stderr}`)
      }
    }))

  it.effect(
    "reads the number of Content workers from --content-workers or XRIO_CONTENT_WORKERS, from 0 to 64",
    () =>
      Effect.gen(function*() {
        for (
          const [value, code] of [["0", engineUnavailable], ["2", engineUnavailable], ["-1", usageError], [
            "65",
            usageError
          ], ["many", usageError]] as const
        ) {
          const fromFlag = yield* xrio(["fetch", "https://example.com/", "--content-workers", value, ...noBrowser])
          assert.strictEqual(fromFlag.code, code, `--content-workers ${value}: ${fromFlag.stderr}`)
          const fromVariable = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
            env: { XRIO_CONTENT_WORKERS: value }
          })
          assert.strictEqual(fromVariable.code, code, `XRIO_CONTENT_WORKERS=${value}: ${fromVariable.stderr}`)
        }
      }),
    60_000
  )

  it.effect("reads the rates from XRIO_PRICE_PER_GIGABYTE and XRIO_PRICE_PER_BROWSER_HOUR, each at least 0", () =>
    Effect.gen(function*() {
      for (const variable of ["XRIO_PRICE_PER_GIGABYTE", "XRIO_PRICE_PER_BROWSER_HOUR"]) {
        for (
          const [value, code] of [["4.5", engineUnavailable], ["0", engineUnavailable], ["-1", usageError], [
            "cheap",
            usageError
          ]] as const
        ) {
          const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser], { env: { [variable]: value } })
          assert.strictEqual(ran.code, code, `${variable}=${value}: ${ran.stderr}`)
        }
      }
    }))

  it.effect("refuses a name resolver that is not an https URL without credentials, as a command line it cannot read", () =>
    Effect.gen(function*() {
      for (const resolver of ["http://resolver.test/dns-query", "https://user:secret@resolver.test/dns-query"]) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--name-resolver", resolver, ...noBrowser])
        assert.strictEqual(ran.code, usageError, resolver)
      }
    }))

  it.effect("exits as for an internal failure when it cannot write its output", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "not-a-url", "--json", ...noBrowser], { failingStdout: true })
      assert.strictEqual(ran.code, exitCodes.internal)
      assert.include(ran.stderr, "cannot write to stdout")
    }))
})

/**
 * A stand-in OpenTelemetry collector at 127.0.0.1, at `endpoint`, which
 * keeps the path and body of each request it receives in `received` and
 * answers it with success, until the scope closes. The Engine's tests have
 * one too, which these tests cannot import: each package's tests compile
 * on their own.
 */
const makeCollector = Effect.acquireRelease(
  Effect.callback<{ readonly endpoint: string; readonly received: Array<string>; readonly server: Server }>(
    (resume) => {
      const received: Array<string> = []
      const server = createServer((req, res) => {
        let body = ""
        req.setEncoding("utf8")
        req.on("data", (chunk: string) => {
          body += chunk
        })
        req.on("end", () => {
          received.push(`${req.url} ${body}`)
          res.writeHead(200, { "content-type": "application/json" })
          res.end("{}")
        })
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.die("no port")
            : Effect.succeed({ endpoint: `http://127.0.0.1:${address.port}`, received, server })
        )
      })
    }
  ),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void))
    })
)

describe("xrio fetch's telemetry", () => {
  it.effect("sends its traces to the collector --otlp-endpoint or XRIO_OTLP_ENDPOINT names", () =>
    Effect.gen(function*() {
      const flagged = yield* makeCollector
      yield* xrio(["fetch", "not-a-url", ...noBrowser, "--otlp-endpoint", flagged.endpoint])
      assert.isTrue(flagged.received.some((sent) => sent.startsWith("/v1/traces ") && sent.includes("xrio.fetch")))
      const variable = yield* makeCollector
      yield* xrio(["fetch", "not-a-url", ...noBrowser], { env: { XRIO_OTLP_ENDPOINT: variable.endpoint } })
      assert.isTrue(variable.received.some((sent) => sent.startsWith("/v1/traces ") && sent.includes("xrio.fetch")))
    }).pipe(Effect.scoped))

  it.effect("sends nothing to a collector that only OpenTelemetry's own variables name", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector
      yield* xrio(["fetch", "not-a-url", ...noBrowser], {
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
          OTEL_TRACES_EXPORTER: "otlp",
          OTEL_METRICS_EXPORTER: "otlp",
          OTEL_LOGS_EXPORTER: "otlp"
        }
      })
      assert.deepStrictEqual(collector.received, [])
    }).pipe(Effect.scoped))

  it.effect("refuses a collector that is not an http or https URL without credentials", () =>
    Effect.gen(function*() {
      for (const endpoint of ["grpc://127.0.0.1:4317", "http://user:secret@127.0.0.1:4318"]) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--otlp-endpoint", endpoint, ...noBrowser])
        assert.strictEqual(ran.code, usageError, endpoint)
      }
    }))
})

describe("exit codes", () => {
  it("tells every type of error apart, from success and from an Engine that cannot start", () => {
    const codes = Object.values(exitCodes)
    assert.strictEqual(new Set([...codes, engineUnavailable, 0]).size, codes.length + 2)
    assert.strictEqual(usageError, exitCodes.invalid_request)
  })
})
