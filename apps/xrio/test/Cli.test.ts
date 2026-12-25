// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, UserNamespaces } from "@xrio-ai/driver"
import {
  type HostSigns,
  noUsableSandboxKept,
  noUsableSandboxOutput,
  noUsableSandboxScript,
  procWith,
  restrictedHost,
  unrestrictedHost
} from "@xrio-ai/driver/test/RestrictedHost"
import { browserScript } from "@xrio-ai/driver/test/StandInBrowser"
import { exportedAt, makeCollector } from "@xrio-ai/engine/test/Collector"
import { maxMindDb, temporaryFile } from "@xrio-ai/engine/test/MaxMindDb"
import { macosOnLinux } from "@xrio-ai/engine/test/OsRefusals"
import { openedStateDirectory, systemPath, tempFolder } from "@xrio-ai/engine/test/Paths"
import { unusedPort } from "@xrio-ai/engine/test/Servers"
import { Effect, FileSystem, Option, Redacted, Schema, Terminal } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"
import { ErrorBody, isFullyQualifiedOn, makeEngineKey, replacementMeaning, webhookSecretForm } from "xrio-contract"
import { givesWizardValue, subcommandsFor } from "../src/Cli.ts"
import { EngineConnection } from "../src/EngineConnection.ts"
import {
  engineNotRunning,
  engineRunning,
  engineUnavailable,
  exitCodes,
  notUpdated,
  usageError
} from "../src/ExitCode.ts"
import { jsonLine, printableLine, valueCut } from "../src/Output.ts"
import { builtInReleaseList } from "../src/Settings.ts"
import { namings } from "./BackendNames.ts"
import { nameRefused } from "./HeaderReasons.ts"
import { pressed, quietTerminal, scriptedTerminal, typed, xrio } from "./Xrio.ts"

// A browser that does not exist, by a path absolute on this system, on Windows on the current drive: nothing in these
// tests gets as far as starting one.
const missingBrowser = resolve("/nonexistent/xrio-browser")
const noBrowser = ["--browser", missingBrowser]

/**
 * Whether this system reads the Linux places and paths some cases give
 * `xrio`, such as a working directory `/work/here`, a home `/home/someone`
 * or a browser `/opt/chrome`, whose text, as `xrio` reads, cleans or escapes
 * it, is the case's subject: `xrio` reads a place by the system it runs on,
 * and Windows reads such a path as one from the current drive's root, which
 * it refuses, joins one with its own separator, and allows no colon in a
 * folder's name, while a drive's colon makes a fully qualified path read as
 * a URL to the cleaning of secrets. Those cases hold how Linux reads its
 * paths, and are skipped on Windows, whose reading
 * SettingsWindowsPaths.test.ts holds.
 */
const readsLinuxPlaces = process.platform !== "win32"

// What `xrio` tells a user with no location database to do, which no cut of the line may take away.
const locationDatabaseAdvice = "No location database. Where no setting names one, xrio browser install fetches the "
  + "one this release was tested with, from the release list, and makes the build this release pins the default "
  + "browser. After an xrio browser update that installed a newer build, run xrio browser update again instead, "
  + "which fetches that build's and keeps it. Or name any MaxMind DB file with city records with --location-database."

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
        resolve("/nonexistent/location.mmdb"),
        // No Content workers, whose warning on a machine of little memory, as a hosted runner, would come first.
        "--content-workers",
        "0"
      ])
      assert.strictEqual(ran.code, engineUnavailable)
      assert.match(ran.stderr, /^xrio: .*(location database|browser)/)
    }))

  it.effect("exits with the same code, naming the state directory's database, when a newer xrio wrote it", () =>
    Effect.gen(function*() {
      // Opened as an Engine opens one, so that it is private, and on Windows passes its access list on to the database.
      const directory = yield* openedStateDirectory
      // A database at a version beyond any this xrio knows.
      const database = new DatabaseSync(join(directory, "engine.db"))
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

/**
 * `xrio` with `args`, on a host whose `/proc` holds `signs`, with the
 * browser at `browser` and a location database it can read: the Engine
 * gets as far as starting the browser.
 */
const onHost = (signs: HostSigns, browser: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const root = yield* procWith(signs)
    const locationDatabase = yield* temporaryFile(maxMindDb([]))
    return yield* xrio([...args, "--browser", browser, "--location-database", locationDatabase]).pipe(
      Effect.provideService(UserNamespaces.ProcRoot, root)
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const LogRecord = Schema.fromJsonString(Schema.Struct({
  message: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown)
}))

/** The browser's lines in the log `xrio --log-level debug` writes to standard error. */
const browserLogged = (stderr: string) =>
  stderr.split("\n").flatMap((line) => {
    const record = Schema.decodeUnknownOption(LogRecord)(line)
    return Option.isSome(record) && record.value.annotations["source"] === "browser" ? [record.value.message] : []
  })

/** Commands whose Engine starts the browser in the command's own process: one logs at debug. */
const startingCommands = [
  ["fetch", "https://example.com/", "--in-process"],
  ["--log-level", "debug", "fetch", "https://example.com/", "--in-process"],
  ["serve", "--port", String(unusedPort)]
]

/**
 * Runs each of `startingCommands` on a host whose `/proc` holds `signs`,
 * with a browser that runs `script`, and checks what holds for each: it
 * ends with `engineUnavailable`, writes the line `printed`, logs Chromium's
 * line cut after its first sentence, at debug alone, and never writes
 * `no-sandbox`. Gives the error's message of `xrio fetch --in-process
 * --json`, which writes no `no-sandbox` either.
 */
const checkedOnEveryStart = (signs: HostSigns, script: string, printed: string) =>
  Effect.gen(function*() {
    const browser = yield* browserScript(script)
    for (const command of startingCommands) {
      const ran = yield* onHost(signs, browser, command)
      const named = command.join(" ")
      assert.strictEqual(ran.code, engineUnavailable, named)
      assert.include(ran.stderr.split("\n"), printed, named)
      // Logged wherever it is among the browser's lines, further back than those printed too.
      assert.strictEqual(browserLogged(ran.stderr).includes(noUsableSandboxKept), command.includes("debug"), named)
      assert.notInclude(ran.stderr, "no-sandbox", named)
    }
    const json = yield* onHost(signs, browser, ["fetch", "https://example.com/", "--in-process", "--json"])
    assert.notInclude(json.stdout + json.stderr, "no-sandbox")
    return (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())).error.message
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("xrio on a host whose browser's sandbox cannot start", () => {
  it.effect.skipIf(process.platform !== "linux")(
    "says the host restricts user namespaces, and what prints the profile, as the browser ends as it did",
    () =>
      Effect.gen(function*() {
        const message = yield* checkedOnEveryStart(
          restrictedHost,
          noUsableSandboxScript,
          `xrio: ${Browser.userNamespacesRestricted}`
        )
        // The message alone: none of the browser's lines, whose stack names its path.
        assert.strictEqual(message, Browser.userNamespacesRestricted)
      })
  )

  // A stand-in browser written as a shell script, of Chromium's sandbox on Linux, which Windows does not run.
  it.effect.skipIf(process.platform === "win32")(
    "prints and logs Chromium's line for a sandbox it cannot start up to its first sentence",
    () =>
      Effect.gen(function*() {
        // The line last, among the lines xrio prints, on a host without the restriction.
        const message = yield* checkedOnEveryStart(
          unrestrictedHost,
          `printf '%s\\n' '${noUsableSandboxOutput[0]}' >&2\nexit 1`,
          noUsableSandboxKept
        )
        assert.include(message.split("\n"), noUsableSandboxKept)
      })
  )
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
        const empty = yield* tempFolder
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

  it.effect.skipIf(process.platform !== "linux")(
    "refuses --os macos on Linux before an Engine or its browser starts, with why, before headed Mode",
    () =>
      Effect.gen(function*() {
        const message = `Cannot present macos: ${macosOnLinux}`
        // Through the running Engine, as xrio fetch runs by default, whose connection would find or start one; and in
        // its own process.
        const noEngine = {
          connection: EngineConnection.of({ connect: () => Effect.die("no Engine is to be reached") })
        }
        for (const options of [noEngine, {}]) {
          const ran = yield* xrio(["fetch", "https://example.com/", "--os", "macos", ...noBrowser], options)
          assert.deepStrictEqual([ran.code, ran.stderr.trim()], [
            exitCodes.invalid_request,
            `xrio: invalid_request: ${message}`
          ])
          // Whether or not a headed browser could start here, macOS is refused first, as the Engine refuses it.
          const headed = yield* xrio(
            ["fetch", "https://example.com/", "https://example.org/", "--json", "--mode", "headed", "--os", "macos"],
            options
          )
          assert.strictEqual(headed.code, exitCodes.invalid_request, headed.stderr)
          const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(headed.stdout.trim())
          assert.strictEqual(body.error.message, message)
        }
      })
  )

  it.effect("names the state directory, before the browser starts, when it cannot keep its state there", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A file where the directory should be.
      const file = `${yield* tempFolder}/state`
      yield* fileSystem.writeFileString(file, "")
      const ran = yield* xrio(["fetch", "https://example.com/", "--state-directory", file, ...noBrowser])
      assert.strictEqual(ran.code, engineUnavailable)
      // Named as the system resolves it, as the Engine checked it, where a temporary folder may be under a link.
      const named = yield* systemPath(file)
      assert.isTrue(
        ran.stderr.startsWith(`xrio: The Engine's state cannot be kept at ${printableLine(named)}: `),
        ran.stderr
      )
      assert.include(ran.stderr, "--state-directory names where to keep it")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("refuses an action with a field it does not take, naming it, as every interface decodes a request", () =>
    Effect.gen(function*() {
      const visibel = "{\"type\":\"wait\",\"for\":{\"type\":\"selector\",\"selector\":\"main\",\"visibel\":true}}"
      for (const pages of [["https://example.com/"], ["https://example.com/", "https://example.org/"]]) {
        const ran = yield* xrio(["fetch", ...pages, "--action", visibel, "--json", ...noBrowser])
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
        assert.include(body.error.message, `["actions"][0]["for"]["visibel"]`)
      }
    }))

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
      assert.strictEqual(noSession.code, usageError)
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

/** A config file of `text`, in a directory of its own, removed with the scope. */
const configFile = (text: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = join(yield* tempFolder, "xrio.yaml")
    yield* fileSystem.writeFileString(path, text)
    return path
  }).pipe(Effect.provide(NodeServices.layer))

/**
 * The row `xrio config show` writes for `key`: where the setting came from,
 * and its value; and what is in effect, in a column of its own, where the
 * row has one.
 */
const shownRow = (stdout: string, key: string) => {
  // The key and the source hold no space; the value, JSON, may hold any, and what is in effect ends the row.
  const row = stdout.split("\n").find((line) => line.split(/ +/)[0] === key)
  const [, source, rest] = /^\S+ +(\S+) {2,}(.*)$/u.exec(row ?? "") ?? []
  const [, value, effective] = /^(.*?)(?: {2}(\(in effect: [^)]*\)))?$/u.exec(rest ?? "") ?? []
  return effective === undefined ? { source, value } : { source, value, effective }
}

/** Where `xrio config show`, with `args` and the variables `env`, says the Site's most requests in flight came from. */
const show = (args: ReadonlyArray<string>, env: Record<string, string | undefined>) =>
  Effect.map(xrio(["config", "show", ...args], { env }), (ran) => shownRow(ran.stdout, "siteLimits.maxInFlight"))

// U+FFFD, which Node puts in place of bytes it cannot read as UTF-8.
const replacementCharacter = "\uFFFD"
const unreadableRefusal =
  `Expected a path without a NUL character, U+FFFD or an unpaired surrogate: ${replacementMeaning}. `
  + "An unpaired surrogate is written as U+FFFD's bytes, so it would name another file too"

/**
 * What the setting's help and schema say of it, written out, so that a test
 * holds its words and not only how often it names each backend: it says the
 * Engine has a backend of its own, and not which.
 */
const searchBackendDescription =
  "The Search Backend a Search whose request names none searches on, and no other: bing or duckduckgo; without it, the "
  + "Engine's own, in which case a Search its site refuses, whose results page cannot be read or, fetched once more, "
  + "is not taken as an answer to the query, as one with too few results for a first page or with results about "
  + "something else, or whose results page the site's limits, as a refusal's Retry-After or the Engine's own interval "
  + "between its requests, hold past the time it has left, is tried once more on another backend; where that other "
  + "backend's first results page is read without a browser, it is also asked for beside the first, but for a query "
  + "whose results page on the first shows a part only a browser's page holds, and in full, whatever the query, once "
  + "half the Search's time has passed without an answer; the first backend to answer with results about the query "
  + "answers, or else one with results about something else; before half that time, the other answers while the first "
  + "still loads only with as many results as the Search wants; once, of the Searches that name none, start on the "
  + "first and end while it is not held, the other has answered two in a row with results, in time, the first having "
  + "ended without an answer the Searcher takes about the query, but for an end on a page the site's limits held past "
  + "the time left that the site had not refused first, or not having ended yet once its page read without a browser "
  + "had been asked of its site, such Searches start on the other for ten minutes, the first then asked beside it as "
  + "the other is asked beside the first otherwise, but for a query whose first results page either backend reads only "
  + "in a browser, and one that ends there without results, but for an error of the Engine's own, is tried once more "
  + "on the first while it has time left"

/** The line of a command's help that describes `--search-backend`, without its indent and the space before the text. */
const helpLine = (help: string) =>
  (help.split("\n").find((line) => line.trim().startsWith("--search-backend")) ?? "").trim().replace(/ {2,}/u, " ")

/**
 * The folder `ownSettings`' paths are in: the root; or on Windows a folder of
 * the file's own, its name naming no backend, removed after its cases, since
 * Windows refuses a browser directory to be made in a folder other accounts
 * may add to, as a drive's root.
 */
const ownRoot = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "xrio-")) : "/"
afterAll(() => {
  if (ownRoot !== "/") rmSync(ownRoot, { recursive: true, force: true })
})

/**
 * `text` with `root` written `<root>` wherever it stands: as given and as the
 * system resolves it, each as it is, as a value's JSON in a line writes it
 * (`jsonLine`), and as other text in a line writes it (`printableLine`), so
 * that a name the folder's path holds is not counted as `xrio`'s own. The
 * root, `/`, is left as it is.
 */
const withoutRoot = (root: string, text: string) =>
  root === "/"
    ? text
    : [root, realpathSync.native(root)]
      .flatMap((path) => [path, jsonLine(path).slice(1, -1), printableLine(path)])
      .reduce((rest, path) => rest.replaceAll(path, "<root>"), text)

/**
 * The variables and the place of a `config show` given no path of the machine
 * running it or of the run: no browser, location database or XDG folder of the
 * machine's, and no config file; its state and browser folders, its working
 * folder and its home are fixed paths in `root`, so that every path it prints
 * is one of these or made from them.
 */
const settingsIn = (root: string) => ({
  env: {
    XRIO_BROWSER_PATH: undefined,
    XRIO_LOCATION_DATABASE: undefined,
    XRIO_CONFIG: undefined,
    XRIO_STATE_DIRECTORY: join(root, "work", "here", "state"),
    XRIO_BROWSER_DIRECTORY: join(root, "work", "here", "browsers"),
    XDG_CONFIG_HOME: undefined,
    XDG_CACHE_HOME: undefined,
    XDG_DATA_HOME: undefined,
    // Where Windows' defaults are made from, which no other system reads.
    LOCALAPPDATA: process.platform === "win32" ? join(root, "home", "someone", "AppData", "Local") : undefined
  },
  place: {
    workingDirectory: join(root, "work", "here"),
    platform: process.platform,
    home: join(root, "home", "someone")
  }
})

/** `settingsIn` the folder whose name names no backend, `ownRoot`. */
const ownSettings = settingsIn(ownRoot)

/**
 * What `config show` writes to standard error when `name` is given as the
 * Search Backend by its flag, its variable and its key in a config file, in
 * that order, each checked to exit 2 with nothing on standard output; the
 * file's path is written `<file>`.
 */
const backendRefusals = (name: string) =>
  Effect.gen(function*() {
    const file = yield* configFile(`search:\n  backend: ${name}\n`)
    const ran = [
      yield* xrio(["config", "show", "--search-backend", name], ownSettings),
      yield* xrio(["config", "show"], { ...ownSettings, env: { ...ownSettings.env, XRIO_SEARCH_BACKEND: name } }),
      yield* xrio(["config", "show"], { ...ownSettings, env: { ...ownSettings.env, XRIO_CONFIG: file } })
    ]
    for (const { code, stdout } of ran) assert.deepStrictEqual([code, stdout], [usageError, ""], name)
    return ran.map(({ stderr }) => stderr.replace(printableLine(file), "<file>"))
  })

describe("the Search Backend's setting", () => {
  it.effect("names no backend as the Engine's own: in all of config show, only one named, and the help, the schema and a refusal in their own neutral words", () =>
    Effect.gen(function*() {
      // The temporary folder the run makes its own folders in, at a path that holds every name `namings` counts: none of it
      // is shown.
      const fileSystem = yield* FileSystem.FileSystem
      const temporary = `${yield* tempFolder}/bing-duckduckgo-google`
      yield* fileSystem.makeDirectory(temporary)
      const before = process.env["TMPDIR"]
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (before === undefined) delete process.env["TMPDIR"]
          else process.env["TMPDIR"] = before
        })
      )
      process.env["TMPDIR"] = temporary
      // Its own folders in one whose name holds every name too, with a format character between two, which a line
      // writes escaped. config show writes paths under it, which are masked, in each form a line writes them, before
      // the names are counted.
      const root = join(yield* tempFolder, "bing\u200Educkduckgo-google")
      yield* fileSystem.makeDirectory(root)
      assert.notInclude(namings(root), 0)
      const settings = settingsIn(root)
      const shown = yield* xrio(["config", "show"], settings)
      assert.strictEqual(shown.code, 0, shown.stderr)
      assert.deepStrictEqual(shownRow(shown.stdout, "search.backend"), { source: "default", value: "(unset)" })
      // Unset, no line of what config show writes names a backend.
      assert.deepStrictEqual(namings(withoutRoot(root, `${shown.stdout}${shown.stderr}`)), [0, 0, 0])
      const named = yield* xrio(["config", "show", "--search-backend", "duckduckgo"], settings)
      assert.deepStrictEqual(shownRow(named.stdout, "search.backend"), {
        source: "--search-backend",
        value: JSON.stringify("duckduckgo")
      })
      // Named, the one it names and no other.
      assert.deepStrictEqual(namings(withoutRoot(root, `${named.stdout}${named.stderr}`)), [0, 1, 0])
      const schema = JSON.parse((yield* xrio(["config", "schema"])).stdout)
      assert.deepStrictEqual(schema.properties.search.properties.backend, {
        type: "string",
        enum: ["bing", "duckduckgo"],
        description: searchBackendDescription
      })
      const flagLine =
        `--search-backend string ${searchBackendDescription} (or XRIO_SEARCH_BACKEND, or search.backend in xrio.yaml)`
      assert.strictEqual(helpLine((yield* xrio(["fetch", "--help"])).stdout), flagLine)
      assert.strictEqual(helpLine((yield* xrio(["config", "show", "--help"])).stdout), flagLine)
      const refused = yield* xrio(["config", "show", "--search-backend", "another"])
      assert.deepStrictEqual([refused.code, refused.stdout, refused.stderr], [
        usageError,
        "",
        `xrio: --search-backend cannot be used: Expected "bing" | "duckduckgo"\n`
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses google by its flag, its variable and its key in xrio.yaml, in the words of any other name", () =>
    Effect.gen(function*() {
      const google = yield* backendRefusals("google")
      assert.deepStrictEqual(google, yield* backendRefusals("altavista"))
      assert.deepStrictEqual(google, [
        `xrio: --search-backend cannot be used: Expected "bing" | "duckduckgo"\n`,
        `xrio: XRIO_SEARCH_BACKEND cannot be used: Expected "bing" | "duckduckgo"\n`,
        `xrio: search.backend in <file> cannot be used: Expected "bing" | "duckduckgo"\n`
      ])
    }).pipe(Effect.scoped))
})

describe("xrio's settings", () => {
  it.effect("takes each setting from its flag, or else its variable, or else the config file, or else its default", () =>
    Effect.gen(function*() {
      const file = yield* configFile("siteLimits:\n  maxInFlight: 3\n")
      // No limit in flight unless one is set.
      assert.deepStrictEqual(yield* show([], {}), { source: "default", value: "(unset)" })
      assert.deepStrictEqual(yield* show([], { XRIO_CONFIG: file }), { source: "file", value: "3" })
      assert.deepStrictEqual(yield* show(["--config", file], {}), { source: "file", value: "3" })
      assert.deepStrictEqual(
        yield* show(["--config", file], { XRIO_SITE_MAX_IN_FLIGHT: "4" }),
        { source: "XRIO_SITE_MAX_IN_FLIGHT", value: "4" }
      )
      assert.deepStrictEqual(
        yield* show(["--config", file, "--site-max-in-flight", "5"], { XRIO_SITE_MAX_IN_FLIGHT: "4" }),
        { source: "--site-max-in-flight", value: "5" }
      )
      const ran = yield* xrio(["config", "show", "--config", file])
      assert.include(ran.stdout, `Config file: ${jsonLine(file)}\n`)
      assert.strictEqual(ran.code, 0)
      // Nor any interval or backoff: each is 0 by default, and the longest backoff caps one only once it is set.
      const defaults = yield* xrio(["config", "show"])
      assert.deepStrictEqual(
        ["siteLimits.intervalMs", "siteLimits.backoffMs", "siteLimits.maxBackoffMs"].map((key) =>
          shownRow(defaults.stdout, key)
        ),
        [{ source: "default", value: "0" }, { source: "default", value: "0" }, { source: "default", value: "60000" }]
      )
    }).pipe(Effect.scoped))

  it.effect("gives the Engine the settings of the config file, as it does its flags'", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A file where the directory should be.
      const state = `${yield* tempFolder}/state`
      yield* fileSystem.writeFileString(state, "")
      const file = yield* configFile(`stateDirectory: ${state}\n`)
      const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
        env: { XRIO_CONFIG: file, XRIO_STATE_DIRECTORY: undefined }
      })
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      const named = yield* systemPath(state)
      assert.isTrue(
        ran.stderr.startsWith(`xrio: The Engine's state cannot be kept at ${printableLine(named)}: `),
        ran.stderr
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect(
    "reads a relative path in the config file from the file's folder, wherever xrio runs",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const file = yield* configFile("stateDirectory: state\nlocationDatabase: ../db.mmdb\nbrowser: out/chrome\n")
        const folder = dirname(file)
        // A file where the state directory should be, beside the config file and not in the working directory, which
        // is a folder of its own, so that the case fails if either is read for the other.
        yield* fileSystem.writeFileString(join(folder, "state"), "")
        const place = {
          workingDirectory: yield* tempFolder,
          platform: process.platform === "win32" ? "win32" : "linux",
          home: folder
        } as const
        const shown = yield* xrio(["config", "show", "--config", file], {
          env: { XRIO_STATE_DIRECTORY: undefined, XRIO_LOCATION_DATABASE: undefined, XRIO_BROWSER_PATH: undefined },
          place
        })
        assert.strictEqual(shown.code, 0, shown.stderr)
        assert.deepStrictEqual(
          ["stateDirectory", "locationDatabase", "browser"].map((key) =>
            JSON.parse(shownRow(shown.stdout, key).value ?? "")
          ),
          // Joined to the file's folder by this system's separator, as written.
          [`${folder}${sep}state`, `${folder}${sep}../db.mmdb`, `${folder}${sep}out/chrome`]
        )
        const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--config", file], {
          env: { XRIO_STATE_DIRECTORY: undefined },
          place
        })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        const named = yield* systemPath(join(folder, "state"))
        assert.isTrue(
          ran.stderr.startsWith(`xrio: The Engine's state cannot be kept at ${printableLine(named)}: `),
          ran.stderr
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(readsLinuxPlaces)(
    "reads a leading ~/ in the config file's paths as the home folder, and refuses ~ before a user's name",
    () =>
      Effect.gen(function*() {
        // A bare ~ is YAML's null, which has no value, so the home folder alone is written in quotes.
        const file = yield* configFile("stateDirectory: ~/state\nlocationDatabase: \"~\"\nbrowser: ~/bin/chrome\n")
        const env = { XRIO_STATE_DIRECTORY: undefined, XRIO_LOCATION_DATABASE: undefined, XRIO_BROWSER_PATH: undefined }
        const place = { workingDirectory: "/work/here", platform: "linux", home: "/home/someone" } as const
        // The root as the home folder stays the root.
        const root = yield* xrio(["config", "show", "--config", file], { env, place: { ...place, home: "/" } })
        assert.strictEqual(JSON.parse(shownRow(root.stdout, "locationDatabase").value ?? ""), "/")
        const shown = yield* xrio(["config", "show", "--config", file], { env, place })
        assert.strictEqual(shown.code, 0, shown.stderr)
        assert.deepStrictEqual(
          ["stateDirectory", "locationDatabase", "browser"].map((key) =>
            JSON.parse(shownRow(shown.stdout, key).value ?? "")
          ),
          ["/home/someone/state", "/home/someone", "/home/someone/bin/chrome"]
        )
        // In a flag, the shell has read ~ already, so one left is a folder's name.
        const flagged = yield* xrio(["config", "show", "--state-directory", "~/state"], { env, place })
        assert.strictEqual(JSON.parse(shownRow(flagged.stdout, "stateDirectory").value ?? ""), "/work/here/~/state")
        for (
          const [text, key, flag] of [
            ["stateDirectory: ~other/state\n", "stateDirectory", "--state-directory"],
            ["browser: ~other\n", "browser", "--browser"]
          ] as const
        ) {
          // Refused though a flag gives the setting, as every value is checked where it is written.
          const refused = yield* xrio(["config", "show", "--config", yield* configFile(text), flag, "/srv/given"], {
            env,
            place
          })
          assert.strictEqual(refused.code, usageError, text)
          assert.include(refused.stderr, `${key} in `, text)
          assert.include(refused.stderr, "a path that starts with ~ and a user's name is not read", text)
          assert.notInclude(refused.stderr, "other", text)
        }
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(readsLinuxPlaces)(
    "shows a format character as an escape, in config show and in a refusal, so that no path reads as another",
    () =>
      Effect.gen(function*() {
        // A right-to-left override, a zero-width space, a byte order mark, a soft hyphen and a language tag.
        const browser = "/opt/\u202Eexe.chrome\u200B\uFEFF\u00AD\u{E0001}"
        const shown = yield* xrio(["config", "show", "--browser", browser])
        assert.strictEqual(shown.code, 0, shown.stderr)
        const value = shownRow(shown.stdout, "browser").value ?? ""
        assert.strictEqual(value, "\"/opt/\\u202eexe.chrome\\u200b\\ufeff\\u00ad\\udb40\\udc01\"")
        assert.strictEqual(JSON.parse(value), browser)
        const refused = yield* xrio(["config", "show", "--config", "/nonexistent/\u202Elmay.yaml"])
        assert.strictEqual(refused.code, usageError)
        assert.include(refused.stderr, "No config file at /nonexistent/\\u202elmay.yaml, which --config names")
        assert.notInclude(refused.stdout + refused.stderr + shown.stdout, "\u202E")
        // The text of an escape is told apart from the character, its backslash doubled.
        const written = yield* xrio(["config", "show", "--config", "/nonexistent/\\u202elmay.yaml"])
        assert.include(written.stderr, "No config file at /nonexistent/\\\\u202elmay.yaml, which --config names")
        // A refusal as the Engine starts too, with --json as well.
        const fileSystem = yield* FileSystem.FileSystem
        const state = `${yield* tempFolder}/\u200Bstate`
        yield* fileSystem.writeFileString(state, "")
        for (const json of [[], ["--json"]]) {
          const started = yield* xrio([
            "fetch",
            "https://example.com/",
            ...noBrowser,
            "--state-directory",
            state,
            ...json
          ])
          assert.strictEqual(started.code, engineUnavailable, started.stderr)
          assert.include(started.stdout + started.stderr, "\\u200bstate")
          assert.notInclude(started.stdout + started.stderr, "\u200B")
        }
        // There too, the text of an escape shows apart from the character.
        const textual = `${dirname(state)}/\\u200bstate`
        yield* fileSystem.writeFileString(textual, "")
        const apart = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--state-directory", textual])
        assert.include(apart.stderr, "\\\\u200bstate")
        // And in a refused --action, which xrio builds itself.
        const action = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--action", "bad\u200Bvalue"])
        const actionText = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--action", "bad\\u200bvalue"])
        assert.include(action.stderr, "--action bad\\u200bvalue is not JSON")
        assert.include(actionText.stderr, "--action bad\\\\u200bvalue is not JSON")
        // And in what the command line's parser says of an argument.
        const parsed = yield* xrio(["serve", "--port", "12\u200B"])
        assert.strictEqual(parsed.code, usageError)
        assert.include(parsed.stderr, "\"12\\u200b\"")
        assert.notInclude(parsed.stderr, "\u200B")
        // And where the command line asks for shell completions.
        for (const args of [["--completions", "bash\u200B"], ["--completions=bash\u200B"]]) {
          const completions = yield* xrio(args)
          assert.notInclude(completions.stdout + completions.stderr, "\u200B", args.join(" "))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("writes a config file's key on one line, though it holds what reads as a refused field's line", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* tempFolder
      yield* fileSystem.writeFileString(
        `${folder}/xrio.yaml`,
        "\"x\\n  at [\\\"y\\\"]\\nxrio: listening on http://127.0.0.1:4000/\": 1\n"
      )
      const place = { workingDirectory: folder, platform: process.platform, home: folder }
      const ran = yield* xrio(["config", "show"], { env: { XRIO_CONFIG: undefined }, place })
      assert.strictEqual(ran.code, usageError)
      assert.strictEqual(ran.stderr.trimEnd().split("\n").length, 1, ran.stderr)
      assert.include(ran.stderr, "x\\u000a  at [\"y\"]\\u000axrio: listening")
      const host = yield* xrio(["serve", ...noBrowser, "--host", "0.0.0.0\n  at [x]\nxrio: listening"])
      assert.strictEqual(host.stderr.trimEnd().split("\n").length, 1, host.stderr)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes a refused request's field on a line of its own, as the contract puts it", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--country", "usa"])
      assert.strictEqual(ran.code, usageError, ran.stderr)
      const lines = ran.stderr.trimEnd().split("\n")
      assert.strictEqual(lines.at(-1), "  at [\"country\"]", ran.stderr)
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "refuses a default or the user's own file made from a relative HOME, naming it",
    () =>
      Effect.gen(function*() {
        const place = { workingDirectory: "/work/here", platform: "linux", home: "relative-home" } as const
        const unset = { XDG_DATA_HOME: undefined, XDG_CACHE_HOME: undefined, XDG_CONFIG_HOME: undefined }
        const state = yield* xrio(["config", "show", "--location-database", "/srv/db.mmdb"], {
          env: { ...unset, XRIO_STATE_DIRECTORY: undefined },
          place
        })
        assert.strictEqual(state.code, usageError)
        assert.include(
          state.stderr,
          "The default state directory cannot be made: HOME is not an absolute path, and XDG_DATA_HOME is unset, empty "
            + "or relative. Set HOME to an absolute path, or name the state directory with --state-directory, "
            + "XRIO_STATE_DIRECTORY or stateDirectory in xrio.yaml"
        )
        const file = yield* xrio(["config", "show"], { env: { ...unset, XRIO_CONFIG: undefined }, place })
        assert.strictEqual(file.code, usageError)
        assert.include(
          file.stderr,
          "The user's own config file cannot be found: HOME is not an absolute path, and XDG_CONFIG_HOME is unset, "
            + "empty or relative. Set HOME to an absolute path, or name a config file with --config or XRIO_CONFIG"
        )
        // Named elsewhere, nothing is made from HOME, and it is not refused.
        const named = yield* xrio(["config", "show", "--location-database", "/srv/db.mmdb"], { env: unset, place })
        assert.strictEqual(named.code, 0, named.stderr)
        // The browser directory's default is made only where it is needed, as to install a build.
        const update = yield* xrio(["browser", "update", "--location-database", "/srv/db.mmdb"], {
          env: { ...unset, XRIO_BROWSER_DIRECTORY: undefined },
          place
        })
        assert.strictEqual(update.code, usageError)
        assert.include(
          update.stderr,
          "The default browser directory cannot be made: HOME is not an absolute path, and XDG_CACHE_HOME is unset, "
            + "empty or relative. Set HOME to an absolute path, or name the browser directory with --browser-directory, "
            + "XRIO_BROWSER_DIRECTORY or browserDirectory in xrio.yaml"
        )
        // The user's own file is always looked for, so a working directory's file does not stand in for it.
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* tempFolder
        yield* fileSystem.writeFileString(`${folder}/xrio.yaml`, "pricePerGigabyte: 4.5\n")
        const local = yield* xrio(["config", "show", "--location-database", "/srv/db.mmdb"], {
          env: { ...unset, XRIO_CONFIG: undefined },
          place: { ...place, workingDirectory: folder }
        })
        assert.strictEqual(local.code, usageError)
        assert.include(local.stderr, "The user's own config file cannot be found: HOME is not an absolute path")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a path holding U+FFFD, naming the setting and why", () =>
    Effect.gen(function*() {
      for (
        const [args, env, named] of [
          [["--state-directory", `/srv/a${replacementCharacter}b`], {}, "--state-directory"],
          [["--browser", `/opt/${replacementCharacter}/chrome`], {}, "--browser"],
          [[], { XRIO_LOCATION_DATABASE: `/srv/${replacementCharacter}.mmdb` }, "XRIO_LOCATION_DATABASE"]
        ] as const
      ) {
        const ran = yield* xrio(["config", "show", ...args], { env })
        assert.strictEqual(ran.code, usageError, named)
        assert.include(ran.stderr, `${printableLine(named)} cannot be used: ${unreadableRefusal}`, named)
      }
      for (
        const [args, env, named] of [
          // Fully qualified on this system, so that Windows reads them as far as their U+FFFD.
          [["--config", join(resolve("/srv"), `${replacementCharacter}.yaml`)], {}, "--config"],
          [[], { XRIO_CONFIG: join(resolve("/srv"), `${replacementCharacter}.yaml`) }, "XRIO_CONFIG"]
        ] as const
      ) {
        const ran = yield* xrio(["config", "show", ...args], { env })
        assert.strictEqual(ran.code, usageError, named)
        assert.include(
          ran.stderr,
          `${printableLine(named)} cannot be used: it holds U+FFFD. ${replacementMeaning}. Name it without U+FFFD\n`,
          named
        )
      }
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "refuses a path made from a folder whose name holds U+FFFD, a default included",
    () =>
      Effect.gen(function*() {
        const place = {
          workingDirectory: `/work/${replacementCharacter}`,
          platform: "linux",
          home: "/home/someone"
        } as const
        const relative = yield* xrio(["config", "show", "--state-directory", "state"], { place })
        assert.strictEqual(relative.code, usageError)
        assert.include(
          relative.stderr,
          "--state-directory cannot be used: it is read from the working directory, whose name holds U+FFFD. "
            + `${replacementMeaning}. Give it as an absolute path`
        )
        const named = yield* xrio(["config", "show", "--config", "xrio.yaml"], { place })
        assert.strictEqual(named.code, usageError)
        assert.include(
          named.stderr,
          "--config cannot be used: it is read from the working directory, whose name holds U+FFFD. "
            + `${replacementMeaning}. Give it as an absolute path\n`
        )
        const fromHere = yield* xrio(["config", "show"], { env: { XRIO_CONFIG: undefined }, place })
        assert.strictEqual(fromHere.code, usageError)
        assert.include(fromHere.stderr, "The config file in the working directory cannot be looked for")
        const home = {
          workingDirectory: "/work/here",
          platform: "linux",
          home: `/home/${replacementCharacter}`
        } as const
        const defaulted = yield* xrio(["config", "show", "--location-database", "/srv/db.mmdb"], {
          env: { XRIO_STATE_DIRECTORY: undefined, XDG_DATA_HOME: undefined },
          place: home
        })
        assert.strictEqual(defaulted.code, usageError)
        assert.include(defaulted.stderr, "The default state directory cannot be made: HOME holds U+FFFD")
        // An XDG folder used in HOME's place is checked where it is chosen, so that the refusal names the variable.
        const fromXdg = yield* xrio(["config", "show", "--location-database", "/srv/db.mmdb"], {
          env: { XRIO_STATE_DIRECTORY: undefined, XDG_DATA_HOME: `/srv/${replacementCharacter}/../data` },
          place: { ...home, home: "/home/someone" }
        })
        assert.strictEqual(fromXdg.code, usageError)
        assert.include(fromXdg.stderr, "The default state directory cannot be made: XDG_DATA_HOME holds U+FFFD")
        const own = yield* xrio(["config", "show"], {
          env: { XRIO_CONFIG: undefined, XDG_CONFIG_HOME: undefined },
          place: home
        })
        assert.strictEqual(own.code, usageError)
        assert.include(own.stderr, "The user's own config file cannot be found: HOME holds U+FFFD")
      })
  )

  it.effect.runIf(readsLinuxPlaces)(
    "refuses a user's own file's folder holding U+FFFD, since that file is always read, a folder's file or none",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* tempFolder
        yield* fileSystem.writeFileString(`${folder}/xrio.yaml`, "pricePerGigabyte: 4.5\n")
        const place = { workingDirectory: folder, platform: "linux", home: "/home/someone" } as const
        const env = { XRIO_CONFIG: undefined, XDG_CONFIG_HOME: `/srv/${replacementCharacter}` }
        for (const workingDirectory of [folder, "/nonexistent"]) {
          const ran = yield* xrio(["config", "show"], { env, place: { ...place, workingDirectory } })
          assert.strictEqual(ran.code, usageError, workingDirectory)
          assert.include(ran.stderr, "The user's own config file cannot be found: XDG_CONFIG_HOME holds U+FFFD")
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(readsLinuxPlaces)(
    "refuses a working directory holding U+FFFD before its file is compared with the user's own, though they are one",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const root = yield* tempFolder
        yield* fileSystem.makeDirectory(`${root}/${replacementCharacter}`)
        yield* fileSystem.writeFileString(`${root}/${replacementCharacter}/xrio.yaml`, "")
        yield* fileSystem.makeDirectory(`${root}/config`)
        yield* fileSystem.symlink(`${root}/${replacementCharacter}`, `${root}/config/xrio`)
        const ran = yield* xrio(["config", "show"], {
          env: { XRIO_CONFIG: undefined, XDG_CONFIG_HOME: `${root}/config` },
          place: { workingDirectory: `${root}/${replacementCharacter}`, platform: "linux", home: "/home/someone" }
        })
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.include(
          ran.stderr,
          "The config file in the working directory cannot be looked for: the working directory's name holds U+FFFD. "
            + `${replacementMeaning}. Name a config file by its absolute path with --config or XRIO_CONFIG`
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(readsLinuxPlaces)(
    "refuses U+FFFD in a config file: a ~/ from such a HOME, a byte that is no UTF-8, an unpaired surrogate",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const folder = yield* tempFolder
        const env = { XRIO_STATE_DIRECTORY: undefined }
        const home = { workingDirectory: folder, platform: "linux", home: `/home/${replacementCharacter}` } as const
        yield* fileSystem.writeFileString(`${folder}/tilde.yaml`, "stateDirectory: ~/state\n")
        const tilde = yield* xrio(
          ["config", "show", "--config", `${folder}/tilde.yaml`, "--location-database", "/srv/db.mmdb"],
          { env, place: home }
        )
        assert.strictEqual(tilde.code, usageError)
        assert.include(tilde.stderr, "cannot be used: it starts with ~, and HOME holds U+FFFD")
        // A byte that is no UTF-8 in the file, which reading it puts U+FFFD in place of.
        yield* fileSystem.writeFile(
          `${folder}/bytes.yaml`,
          Uint8Array.from([...new TextEncoder().encode("stateDirectory: /srv/a"), 0xff, 0x0a])
        )
        const bytes = yield* xrio(["config", "show", "--config", `${folder}/bytes.yaml`], { env })
        assert.strictEqual(bytes.code, usageError)
        assert.include(bytes.stderr, `cannot be used: ${unreadableRefusal}`)
        yield* fileSystem.writeFileString(`${folder}/surrogate.yaml`, "stateDirectory: \"/srv/a\\uD800\"\n")
        const surrogate = yield* xrio(["config", "show", "--config", `${folder}/surrogate.yaml`], { env })
        assert.strictEqual(surrogate.code, usageError)
        assert.include(surrogate.stderr, `cannot be used: ${unreadableRefusal}`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.runIf(readsLinuxPlaces)(
    "reads a relative path in a flag or a variable from the working directory, and shows a browser's name as given",
    () =>
      Effect.gen(function*() {
        const place = { workingDirectory: "/work/here", platform: "linux", home: "/home/someone" } as const
        const ran = yield* xrio(
          ["config", "show", "--state-directory", "state", "--browser", "xrio-no-such-browser"],
          { env: { XRIO_LOCATION_DATABASE: "data/../db.mmdb" }, place }
        )
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(
          ["stateDirectory", "locationDatabase", "browser"].map((key) =>
            JSON.parse(shownRow(ran.stdout, key).value ?? "")
          ),
          ["/work/here/state", "/work/here/data/../db.mmdb", "xrio-no-such-browser"]
        )
        const absolute = yield* xrio(["config", "show", "--state-directory", "/srv/xrio/", "--browser", "./chrome"], {
          place
        })
        assert.deepStrictEqual(
          ["stateDirectory", "browser"].map((key) => JSON.parse(shownRow(absolute.stdout, key).value ?? "")),
          ["/srv/xrio/", "/work/here/./chrome"]
        )
      })
  )

  it.effect("refuses a value its setting cannot take, from a flag, a variable or the file, naming where it came from", () =>
    Effect.gen(function*() {
      for (
        const [key, flag, variable, value] of [
          ["siteLimits.maxInFlight", "--site-max-in-flight", "XRIO_SITE_MAX_IN_FLIGHT", "0"],
          ["siteLimits.intervalMs", "--site-interval-ms", "XRIO_SITE_INTERVAL_MS", "-1"],
          ["browserLimits.maxMemoryMiB", "--browser-max-memory-mib", "XRIO_BROWSER_MAX_MEMORY_MIB", "0"],
          ["browserLimits.checkIntervalMs", "--browser-check-interval-ms", "XRIO_BROWSER_CHECK_INTERVAL_MS", "0"],
          ["minFreeBytes", "--min-free-bytes", "XRIO_MIN_FREE_BYTES", "-1"],
          ["directExitIpMaxAgeMs", "--direct-exit-ip-max-age-ms", "XRIO_DIRECT_EXIT_IP_MAX_AGE_MS", "-1"],
          ["jobs.maxStoredBytes", "--job-max-stored-bytes", "XRIO_JOB_MAX_STORED_BYTES", "0"]
        ] as const
      ) {
        const fromFlag = yield* xrio(["fetch", "https://example.com/", flag, value, ...noBrowser])
        assert.strictEqual(fromFlag.code, usageError, `${flag} ${value}: ${fromFlag.stderr}`)
        assert.include(fromFlag.stderr, flag)
        const fromVariable = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
          env: { [variable]: value }
        })
        assert.strictEqual(fromVariable.code, usageError, `${variable}=${value}`)
        assert.match(fromVariable.stderr, new RegExp(`^xrio: invalid_request: ${variable} cannot be used: Expected `))
        const [group, name] = key.split(".")
        const file = yield* configFile(name === undefined ? `${group}: ${value}\n` : `${group}:\n  ${name}: ${value}\n`)
        const fromFile = yield* xrio(["fetch", "https://example.com/", "--config", file, ...noBrowser])
        assert.strictEqual(fromFile.code, usageError, `${key}: ${value}`)
        assert.include(
          fromFile.stderr,
          `xrio: invalid_request: ${key} in ${printableLine(file)} cannot be used: Expected `
        )
        assert.strictEqual(fromVariable.stdout + fromFile.stdout, "")
      }
      // Each is taken at its bound.
      const bounds = yield* configFile(
        "siteLimits:\n  maxInFlight: 1\n  intervalMs: 0\nminFreeBytes: 0\ndirectExitIpMaxAgeMs: 0\n"
      )
      assert.strictEqual(
        (yield* xrio(["fetch", "https://example.com/", "--config", bounds, ...noBrowser])).code,
        engineUnavailable
      )
    }).pipe(Effect.scoped))

  it.effect("refuses a value the file holds that it cannot take, even where a flag or a variable wins over it", () =>
    Effect.gen(function*() {
      const file = yield* configFile("siteLimits:\n  maxInFlight: 0\n")
      for (
        const [args, env] of [
          [["--site-max-in-flight", "3"], {}],
          [[], { XRIO_SITE_MAX_IN_FLIGHT: "3" }]
        ] as const
      ) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--config", file, ...args, ...noBrowser], { env })
        assert.strictEqual(ran.code, usageError)
        assert.include(ran.stderr, `siteLimits.maxInFlight in ${printableLine(file)} cannot be used: Expected `)
      }
      const variable = yield* xrio(["fetch", "https://example.com/", "--site-max-in-flight", "3", ...noBrowser], {
        env: { XRIO_SITE_MAX_IN_FLIGHT: "0" }
      })
      assert.strictEqual(variable.code, usageError)
      assert.include(variable.stderr, "XRIO_SITE_MAX_IN_FLIGHT cannot be used: Expected ")
    }).pipe(Effect.scoped))

  it.effect("refuses a pinned Mode whose key is no Site, or whose Mode is none, by its place, before the Engine starts", () =>
    Effect.gen(function*() {
      const file = yield* configFile("playbooks:\n  pinnedModes:\n    example.org: http\n    www.example.com: headed\n")
      const ran = yield* xrio(["fetch", "https://example.com/", "--config", file, ...noBrowser])
      assert.strictEqual(ran.code, usageError)
      assert.include(
        ran.stderr,
        `playbooks.pinnedModes in ${printableLine(file)} cannot be used: its entry 2 is not written as its Site is`
      )
      // A key is never written: a mistaken one, as a URL, can hold a password.
      const listed = yield* configFile("playbooks:\n  pinnedModes: [example.com]\n")
      assert.include(
        (yield* xrio(["config", "show", "--config", listed])).stderr,
        "it must be a mapping of Sites to Modes"
      )
      for (
        const pins of [
          "\"http://user:secret-password@example.com/\": headed",
          "\"user:secret-password@example.com\": headed",
          "example.com: fast",
          "\"http://user:secret-password@example.com/\": fast"
        ]
      ) {
        const mistaken = yield* configFile(`playbooks:\n  pinnedModes:\n    ${pins}\n`)
        const refused = yield* xrio(["config", "show", "--config", mistaken])
        assert.strictEqual(refused.code, usageError, pins)
        assert.include(
          refused.stderr,
          `playbooks.pinnedModes in ${printableLine(mistaken)} cannot be used: its entry 1`
        )
        assert.notInclude(refused.stdout + refused.stderr, "secret-password")
      }
      const pinned = yield* configFile("playbooks:\n  pinnedModes:\n    example.com: headed\n")
      const shown = yield* xrio(["config", "show", "--config", pinned])
      assert.deepStrictEqual(shownRow(shown.stdout, "playbooks.pinnedModes"), {
        source: "file",
        value: "{\"example.com\":\"headed\"}"
      })
    }).pipe(Effect.scoped))

  it.effect("shows beside a setting what the Engine makes of it, where that is another value", () =>
    Effect.gen(function*() {
      const unset = yield* xrio(["config", "show"])
      assert.deepStrictEqual(shownRow(unset.stdout, "keepCachedForMs"), {
        source: "default",
        value: "(unset)",
        effective: "(in effect: 604800000)"
      })
      assert.match(shownRow(unset.stdout, "contentWorkers").effective ?? "", /^\(in effect: \d+\)$/)
      assert.deepStrictEqual(shownRow(unset.stdout, "nameResolver"), { source: "default", value: "(unset)" })
      // An empty list or map is JSON too.
      assert.deepStrictEqual(shownRow(unset.stdout, "allow"), { source: "default", value: "[]" })
      assert.deepStrictEqual(shownRow(unset.stdout, "playbooks.pinnedModes"), { source: "default", value: "{}" })
      // The cache keeps a result at least as long as it may be returned.
      const longer = yield* xrio(["config", "show", "--max-age", "864000"])
      assert.strictEqual(shownRow(longer.stdout, "keepCachedForMs").effective, "(in effect: 864000000)")
      const shorter = yield* xrio(["config", "show", "--max-age", "60", "--keep-cached-for-ms", "1"])
      assert.deepStrictEqual(shownRow(shorter.stdout, "keepCachedForMs"), {
        source: "--keep-cached-for-ms",
        value: "1",
        effective: "(in effect: 60000)"
      })
      const given = yield* xrio(["config", "show", "--content-workers", "3"])
      assert.deepStrictEqual(shownRow(given.stdout, "contentWorkers"), { source: "--content-workers", value: "3" })
    }))

  it.effect("reads the private destinations from --allow, or else XRIO_ALLOW, separated by commas, or else the file", () =>
    Effect.gen(function*() {
      const file = yield* configFile("allow: [intranet.test]\n")
      const fromFile = yield* xrio(["config", "show", "--config", file])
      assert.deepStrictEqual(shownRow(fromFile.stdout, "allow"), { source: "file", value: "[\"intranet.test\"]" })
      const fromVariable = yield* xrio(["config", "show", "--config", file], {
        env: { XRIO_ALLOW: "10.0.0.0/8, ,192.168.1.5" }
      })
      assert.deepStrictEqual(shownRow(fromVariable.stdout, "allow"), {
        source: "XRIO_ALLOW",
        value: "[\"10.0.0.0/8\",\"192.168.1.5\"]"
      })
      const fromFlag = yield* xrio(["config", "show", "--config", file, "--allow", "a.test", "--allow", "b.test"], {
        env: { XRIO_ALLOW: "10.0.0.0/8" }
      })
      assert.deepStrictEqual(shownRow(fromFlag.stdout, "allow"), {
        source: "--allow",
        value: "[\"a.test\",\"b.test\"]"
      })
    }).pipe(Effect.scoped))

  it.effect("refuses a private destination the Guard cannot read, wherever it is written", () =>
    Effect.gen(function*() {
      const file = yield* configFile("allow: [bad/site]\n")
      for (
        const args of [
          ["config", "show", "--config", file],
          ["config", "show", "--config", file, "--allow", "10.0.0.0/8"],
          ["fetch", "https://example.com/", "--config", file, ...noBrowser]
        ]
      ) {
        const ran = yield* xrio(args)
        assert.strictEqual(ran.code, usageError, args.join(" "))
        assert.include(
          ran.stderr,
          `allow in ${
            printableLine(file)
          } cannot be used: its entry 1 is not a host name, an IP address or a CIDR range`
        )
      }
      const flagged = yield* xrio(["config", "show", "--allow", "10.0.0.0/8", "--allow", "bad/site"])
      assert.include(flagged.stderr, "--allow cannot be used: its entry 2 is not a host name")
      const variable = yield* xrio(["config", "show"], { env: { XRIO_ALLOW: "10.0.0.0/8, bad/site" } })
      assert.strictEqual(variable.code, usageError)
      assert.include(variable.stderr, "XRIO_ALLOW cannot be used: its entry 2 is not a host name")
      // The webhooks' own list, read and refused as the pages' is, each by its own names.
      const webhookFlagged = yield* xrio([
        "config",
        "show",
        "--webhook-allow",
        "127.0.0.1",
        "--webhook-allow",
        "bad/site"
      ])
      assert.strictEqual(webhookFlagged.code, usageError)
      assert.include(webhookFlagged.stderr, "--webhook-allow cannot be used: its entry 2 is not a host name")
      const webhookVariable = yield* xrio(["config", "show"], { env: { XRIO_WEBHOOK_ALLOW: "bad/site" } })
      assert.strictEqual(webhookVariable.code, usageError)
      assert.include(webhookVariable.stderr, "XRIO_WEBHOOK_ALLOW cannot be used: its entry 1 is not a host name")
      const spaced = yield* xrio(["config", "show", "--webhook-allow", "127.0.0.1 "])
      assert.strictEqual(spaced.code, usageError)
      assert.include(spaced.stderr, "which XRIO_WEBHOOK_ALLOW reads otherwise")
      // An entry is never written: a mistaken one, as a URL, can hold a password.
      const url = yield* configFile("allow: [\"http://user:secret-password@intranet.test/\"]\n")
      const shown = yield* xrio(["config", "show", "--config", url])
      assert.strictEqual(shown.code, usageError)
      assert.notInclude(shown.stdout + shown.stderr, "secret-password")
    }).pipe(Effect.scoped))

  it.effect("refuses a URL flag with credentials without writing them", () =>
    Effect.gen(function*() {
      for (const args of [["config", "show"], ["fetch", "https://example.com/", ...noBrowser]]) {
        const ran = yield* xrio([...args, "--otlp-endpoint", "http://user:secret-password@127.0.0.1:4318"])
        assert.strictEqual(ran.code, usageError)
        assert.include(ran.stderr, "--otlp-endpoint cannot be used: Expected a URL without a user name or password")
        assert.notInclude(ran.stdout + ran.stderr, "secret-password")
      }
    }))

  it.effect("reads the release check as true or false, on by default with the built-in list, and off by flag, variable or xrio.yaml", () =>
    Effect.gen(function*() {
      // Without the values the tests run with, so that the defaults show.
      const unset = { env: { XRIO_RELEASE_CHECK: undefined, XRIO_RELEASE_LIST: undefined } }
      const shown = yield* xrio(["config", "show"], unset)
      assert.strictEqual(shown.code, 0, shown.stderr)
      assert.deepStrictEqual(shownRow(shown.stdout, "releaseCheck"), { source: "default", value: "true" })
      assert.deepStrictEqual(shownRow(shown.stdout, "releaseList"), {
        source: "default",
        value: JSON.stringify(builtInReleaseList)
      })
      const named = yield* xrio(["config", "show", "--release-list", "https://releases.test/browsers.json"], unset)
      assert.deepStrictEqual(shownRow(named.stdout, "releaseList"), {
        source: "--release-list",
        value: "\"https://releases.test/browsers.json\""
      })
      const byFlag = yield* xrio(["config", "show", "--release-check", "false"], unset)
      assert.deepStrictEqual(shownRow(byFlag.stdout, "releaseCheck"), { source: "--release-check", value: "false" })
      const byVariable = yield* xrio(["config", "show"], { env: { XRIO_RELEASE_CHECK: "false" } })
      assert.deepStrictEqual(shownRow(byVariable.stdout, "releaseCheck"), {
        source: "XRIO_RELEASE_CHECK",
        value: "false"
      })
      const file = yield* configFile("releaseCheck: false\n")
      const byFile = yield* xrio(["config", "show", "--config", file], unset)
      assert.strictEqual(shownRow(byFile.stdout, "releaseCheck")?.value, "false")
      for (const value of ["yes", "1", "TRUE"]) {
        const ran = yield* xrio(["config", "show", "--release-check", value])
        assert.strictEqual(ran.code, usageError, value)
        assert.include(ran.stderr, "--release-check cannot be used: Expected \"true\" | \"false\"")
      }
    }))

  it.effect("reads autoUpdate as true or false by flag, variable or xrio.yaml, off by default, and refuses it on with the release check off", () =>
    Effect.gen(function*() {
      const on = ["--release-check", "true", "--release-list", "https://releases.test/browsers.json"]
      const shown = yield* xrio(["config", "show", ...on])
      assert.strictEqual(shown.code, 0, shown.stderr)
      assert.deepStrictEqual(shownRow(shown.stdout, "autoUpdate"), { source: "default", value: "false" })
      const byVariable = yield* xrio(["config", "show", ...on], { env: { XRIO_AUTO_UPDATE: "true" } })
      assert.deepStrictEqual(shownRow(byVariable.stdout, "autoUpdate"), { source: "XRIO_AUTO_UPDATE", value: "true" })
      const byFlag = yield* xrio(["config", "show", ...on, "--auto-update", "true"])
      assert.deepStrictEqual(shownRow(byFlag.stdout, "autoUpdate"), { source: "--auto-update", value: "true" })
      const file = yield* configFile("autoUpdate: true\n")
      const byFile = yield* xrio(["config", "show", ...on, "--config", file])
      assert.strictEqual(shownRow(byFile.stdout, "autoUpdate")?.value, "true")
      for (const value of ["yes", "1", "TRUE"]) {
        const ran = yield* xrio(["config", "show", ...on, "--auto-update", value])
        assert.strictEqual(ran.code, usageError, value)
        assert.include(ran.stderr, "--auto-update cannot be used: Expected \"true\" | \"false\"")
      }
      for (const args of [["config", "show"], ["fetch", "https://example.com/", ...noBrowser]]) {
        const ran = yield* xrio([...args, "--auto-update", "true"])
        assert.strictEqual(ran.code, usageError)
        assert.include(
          ran.stderr,
          "--auto-update turns autoUpdate on, and the release check, whose finding it installs, is off: turn it on "
            + "with --release-check true, XRIO_RELEASE_CHECK or releaseCheck in xrio.yaml"
        )
      }
    }))

  it.effect("reads siteLimits.honorRetryAfter as true or false by flag, variable or xrio.yaml, off by default, and refuses a longest Retry-After without it", () =>
    Effect.gen(function*() {
      const key = "siteLimits.honorRetryAfter"
      const shown = yield* xrio(["config", "show"])
      assert.strictEqual(shown.code, 0, shown.stderr)
      assert.deepStrictEqual(shownRow(shown.stdout, key), { source: "default", value: "false" })
      const byVariable = yield* xrio(["config", "show"], { env: { XRIO_SITE_HONOR_RETRY_AFTER: "true" } })
      assert.deepStrictEqual(shownRow(byVariable.stdout, key), { source: "XRIO_SITE_HONOR_RETRY_AFTER", value: "true" })
      const byFlag = yield* xrio(["config", "show", "--site-honor-retry-after", "true"])
      assert.deepStrictEqual(shownRow(byFlag.stdout, key), { source: "--site-honor-retry-after", value: "true" })
      const file = yield* configFile("siteLimits:\n  honorRetryAfter: true\n  maxRetryAfterMs: 30000\n")
      const byFile = yield* xrio(["config", "show", "--config", file])
      assert.strictEqual(byFile.code, 0, byFile.stderr)
      assert.strictEqual(shownRow(byFile.stdout, key)?.value, "true")
      for (const args of [["config", "show"], ["fetch", "https://example.com/", ...noBrowser]]) {
        const ran = yield* xrio([...args, "--site-max-retry-after-ms", "30000"])
        assert.strictEqual(ran.code, usageError)
        assert.include(
          ran.stderr,
          "--site-max-retry-after-ms caps the Retry-After honored, and Retry-After is not honored: turn it on with "
            + "--site-honor-retry-after true, XRIO_SITE_HONOR_RETRY_AFTER or siteLimits.honorRetryAfter in xrio.yaml"
        )
      }
    }))

  it.effect("refuses a release list in plain http but on this machine's loopback address, or with credentials", () =>
    Effect.gen(function*() {
      for (
        const [list, why] of [
          [
            "http://releases.test/browsers.json",
            "Expected an https URL, or an http one to this machine's loopback address"
          ],
          ["https://user:secret-password@releases.test/b.json", "Expected a URL without a user name or password"]
        ] as const
      ) {
        const ran = yield* xrio(["config", "show", "--release-list", list])
        assert.strictEqual(ran.code, usageError, list)
        assert.include(ran.stderr, `--release-list cannot be used: ${why}`)
        assert.notInclude(ran.stderr, "secret-password")
      }
      const loopback = yield* xrio(["config", "show", "--release-list", "http://127.0.0.1:8080/browsers.json"])
      assert.strictEqual(loopback.code, 0, loopback.stderr)
    }))

  it.effect("refuses a config file with an unknown key, or one --config names that is not there, as JSON with --json", () =>
    Effect.gen(function*() {
      const file = yield* configFile("siteLimits:\n  maxInflight: 3\n")
      const ran = yield* xrio(["fetch", "https://example.com/", "--config", file, ...noBrowser])
      assert.strictEqual(ran.code, usageError)
      assert.strictEqual(
        ran.stderr,
        `xrio: invalid_request: The config file ${
          printableLine(file)
        } cannot be used: siteLimits.maxInflight is no setting of xrio's\n`
      )
      const json = yield* xrio(["fetch", "https://example.com/", "--json", "--config", `${file}.missing`, ...noBrowser])
      const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
      assert.deepStrictEqual([json.code, body.error.type], [usageError, "invalid_request"])
      assert.strictEqual(body.error.message, `No config file at ${file}.missing, which --config names`)
      const shown = yield* xrio(["config", "show", "--config", file])
      assert.strictEqual(shown.code, usageError)
      assert.include(shown.stderr, "siteLimits.maxInflight is no setting of xrio's")
    }).pipe(Effect.scoped))

  it.effect("refuses a number flag it cannot read as an invalid request, written as JSON with --json", () =>
    Effect.gen(function*() {
      for (const [flag, value] of [["--site-max-in-flight", "2.5"], ["--playbook-probe-share", "invalid"]] as const) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--json", flag, value, ...noBrowser])
        assert.strictEqual(ran.code, usageError)
        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(ran.stdout.trim())
        assert.strictEqual(body.error.type, "invalid_request")
        assert.include(body.error.message, `${flag} cannot be used: Expected `)
        assert.notInclude(body.error.message, value)
      }
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "writes a config file's path on one line, its control characters escaped",
    () =>
      Effect.gen(function*() {
        const ran = yield* xrio(["config", "show", "--config", "/nonexistent/\u001b[2Jnew\nline.yaml"])
        assert.strictEqual(ran.code, usageError)
        assert.include(ran.stderr, "No config file at /nonexistent/\\u001b[2Jnew\\u000aline.yaml, which --config names")
        assert.notInclude(ran.stderr, "\u001b")
        assert.strictEqual(ran.stderr.trimEnd().split("\n").length, 1)
      })
  )

  it.effect("refuses a URL setting with a control character or space at either end, which the URL Standard reads otherwise", () =>
    Effect.gen(function*() {
      for (
        const url of [
          "https://:\t@collector.test/",
          "https:/\t/user:secret-password@collector.test/",
          "\u0000https://collector.test/",
          "https://collector.test/ "
        ]
      ) {
        const ran = yield* xrio(["config", "show", "--otlp-endpoint", url])
        assert.strictEqual(ran.code, usageError, url)
        assert.include(ran.stderr, "--otlp-endpoint cannot be used: Expected ")
        assert.notInclude(ran.stderr, "secret-password")
      }
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "writes each setting's value as JSON on one line, so that no value makes a row of its own",
    () =>
      Effect.gen(function*() {
        const browser = "/opt/chrome\nproxy XRIO_PROXY (unset)\tx\u2028y\u2029z\u007f\u0085"
        const ran = yield* xrio(["config", "show", "--browser", browser])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(shownRow(ran.stdout, "browser"), {
          source: "--browser",
          value: "\"/opt/chrome\\nproxy XRIO_PROXY (unset)\\tx\\u2028y\\u2029z\\u007f\\u0085\""
        })
        assert.strictEqual(ran.stdout.split("\n").filter((line) => line.startsWith("proxy ")).length, 1)
      })
  )

  it.effect.runIf(readsLinuxPlaces)(
    "writes a value that reads back as itself, a tab apart from the text that escapes one",
    () =>
      Effect.gen(function*() {
        for (
          const browser of ["/opt/a\tb", "/opt/a\\u0009b", "/opt/a\\tb", "/opt/(unset)", "/opt/\"quoted\"", "/opt/a  b"]
        ) {
          const ran = yield* xrio(["config", "show", "--browser", browser])
          assert.strictEqual(ran.code, 0, ran.stderr)
          assert.strictEqual(JSON.parse(shownRow(ran.stdout, "browser").value ?? ""), browser)
        }
      })
  )

  it.effect("writes negative zero with its sign", () =>
    Effect.gen(function*() {
      const negativeZero = yield* xrio(["config", "show", "--max-age=-0", "--keep-cached-for-ms=-0"], ownSettings)
      assert.strictEqual(negativeZero.code, 0, negativeZero.stderr)
      assert.isTrue(Object.is(JSON.parse(shownRow(negativeZero.stdout, "maxAge").value ?? ""), -0))
      // -0 is 0 to the Engine, so what is in effect is no other value.
      assert.deepStrictEqual(shownRow(negativeZero.stdout, "keepCachedForMs"), {
        source: "--keep-cached-for-ms",
        value: "-0"
      })
    }))

  it.effect("refuses a setting the file gives no value, whichever file it is", () =>
    Effect.gen(function*() {
      for (
        const [text, key] of [["siteLimits:\n  maxInFlight:\n", "siteLimits.maxInFlight"], [
          "proxy:\n",
          "proxy"
        ]] as const
      ) {
        const file = yield* configFile(text)
        const ran = yield* xrio(["config", "show", "--config", file])
        assert.strictEqual(ran.code, usageError, key)
        assert.include(ran.stderr, `${key} in ${printableLine(file)} cannot be used: it has no value`)
      }
    }).pipe(Effect.scoped))

  it.effect("names the file of a refused setting as a line writes it, a backslash before a u doubled", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // On Windows the backslash before user-temp is the separator; elsewhere it is a character of the folder's name.
      const folder = join(yield* tempFolder, process.platform === "win32" ? "user-temp" : "a\\user-temp")
      yield* fileSystem.makeDirectory(folder)
      const file = join(folder, "xrio.yaml")
      yield* fileSystem.writeFileString(file, "proxy:\n")
      const ran = yield* xrio(["config", "show", "--config", file])
      assert.strictEqual(ran.code, usageError, ran.stderr)
      assert.include(ran.stderr, `proxy in ${printableLine(file)} cannot be used: it has no value`)
      assert.include(ran.stderr, "\\\\user-temp")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses an empty path, or one with a NUL, naming where it came from", () =>
    Effect.gen(function*() {
      const file = yield* configFile("browser: \"\"\n")
      for (const args of [["config", "show", "--config", file], ["fetch", "https://example.com/", "--config", file]]) {
        const ran = yield* xrio(args, { env: { XRIO_BROWSER_PATH: undefined } })
        assert.strictEqual(ran.code, usageError)
        assert.include(
          ran.stderr,
          `browser in ${printableLine(file)} cannot be used: Expected a value with a length of at least 1`
        )
      }
      const nul = yield* configFile("stateDirectory: \"/srv/xrio\\0\"\n")
      const withNul = yield* xrio(["config", "show", "--config", nul])
      assert.strictEqual(withNul.code, usageError)
      assert.include(
        withNul.stderr,
        `stateDirectory in ${printableLine(nul)} cannot be used: Expected a path without a NUL character`
      )
      const flagged = yield* xrio(["config", "show", "--state-directory", ""])
      assert.strictEqual(flagged.code, usageError)
      assert.include(flagged.stderr, "--state-directory cannot be used: Expected a value with a length of at least 1")
    }).pipe(Effect.scoped))

  it.effect("refuses from a file found in the working directory a key of each of the four kinds, naming where to set it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* tempFolder
      const home = yield* tempFolder
      const path = join(directory, "xrio.yaml")
      // Neither --config nor XRIO_CONFIG; a home folder of the test's own, whatever system runs it; and neither of
      // the release check's variables the tests run with, which would win over the file's key.
      const env = {
        XRIO_CONFIG: undefined,
        XDG_CONFIG_HOME: undefined,
        XRIO_RELEASE_CHECK: undefined,
        XRIO_RELEASE_LIST: undefined
      }
      const place = { workingDirectory: directory, platform: process.platform, home }
      const proxy = "http://user-session-a:secret@127.0.0.1:8000"
      // The secret's base64 part, after its prefix, which no run may write, refused or shown, and the secret.
      const webhookSecretBase64 = Buffer.alloc(32, 9).toString("base64")
      const webhookSecret = `whsec_${webhookSecretBase64}`
      const run = (args: ReadonlyArray<string>, extra: Record<string, string | undefined> = {}) =>
        xrio(args, { env: { ...env, TEST_PROXY: proxy, TEST_WEBHOOK_SECRET: webhookSecret, ...extra }, place })
      // The secret's refusals, wherever it came from, also say how it is set.
      const endings: Readonly<Record<string, string>> = {
        webhookSecret: ". The webhooks' secret is set by XRIO_WEBHOOK_SECRET, or by webhookSecret in xrio.yaml naming "
          + "the variable that holds it"
      }
      for (
        const [text, key, words, instead] of [
          [
            `browser: ${JSON.stringify(resolve("/tmp/not-a-browser"))}\n`,
            "browser",
            "names a program to run, or has one installed",
            "--browser, XRIO_BROWSER_PATH"
          ],
          [
            "otlpEndpoint: http://127.0.0.1:4318\n",
            "otlpEndpoint",
            "names a place data is sent, or whether it is sent",
            "--otlp-endpoint, XRIO_OTLP_ENDPOINT"
          ],
          ["proxy: ${TEST_PROXY}\n", "proxy", "names a place data is sent, or whether it is sent", "XRIO_PROXY"],
          // Nor the secret a Crawl's webhook deliveries are signed with, which would let a folder's file choose what
          // a receiver takes as this Engine's.
          [
            "webhookSecret: ${TEST_WEBHOOK_SECRET}\n",
            "webhookSecret",
            "names a place data is sent, or whether it is sent",
            "XRIO_WEBHOOK_SECRET"
          ],
          // Neither turned on nor off there, nor pointed at another list: whether and where Xrio asks is the user's.
          [
            "releaseCheck: false\n",
            "releaseCheck",
            "names a place data is sent, or whether it is sent",
            "--release-check, XRIO_RELEASE_CHECK"
          ],
          // Nor autoUpdate, which installs the browser the next Engine runs.
          [
            "autoUpdate: false\n",
            "autoUpdate",
            "names a program to run, or has one installed",
            "--auto-update, XRIO_AUTO_UPDATE"
          ],
          [
            "releaseList: https://releases.test/browsers.json\n",
            "releaseList",
            "names a place data is sent, or whether it is sent",
            "--release-list, XRIO_RELEASE_LIST"
          ],
          [
            `stateDirectory: ${JSON.stringify(resolve("/tmp/elsewhere"))}\n`,
            "stateDirectory",
            "names where state lives or how long it is kept, or a file the Engine reads as its own",
            "--state-directory, XRIO_STATE_DIRECTORY"
          ],
          [
            "keepCachedForMs: 0\n",
            "keepCachedForMs",
            "names where state lives or how long it is kept, or a file the Engine reads as its own",
            "--keep-cached-for-ms, XRIO_KEEP_CACHED_FOR_MS"
          ],
          ["allow: [10.0.0.0/8]\n", "allow", "relaxes a refusal or a bound", "--allow, XRIO_ALLOW"],
          // Nor the webhooks' own list, which would open the Engine's own network to a webhook.
          [
            "webhookAllow: [10.0.0.0/8]\n",
            "webhookAllow",
            "relaxes a refusal or a bound",
            "--webhook-allow, XRIO_WEBHOOK_ALLOW"
          ],
          [
            "siteLimits:\n  maxInFlight: 50\n",
            "siteLimits.maxInFlight",
            "relaxes a refusal or a bound",
            "--site-max-in-flight, XRIO_SITE_MAX_IN_FLIGHT"
          ],
          // Nor turn off the Retry-After the user's own settings honor.
          [
            "siteLimits:\n  honorRetryAfter: false\n",
            "siteLimits.honorRetryAfter",
            "relaxes a refusal or a bound",
            "--site-honor-retry-after, XRIO_SITE_HONOR_RETRY_AFTER"
          ],
          // Nor let the Engine return a read before the browser's, which can hold less of the page.
          [
            "completeReadsInAuto: eager\n",
            "completeReadsInAuto",
            "relaxes a refusal or a bound",
            "--complete-reads-in-auto, XRIO_COMPLETE_READS_IN_AUTO"
          ],
          [
            "browserLimits:\n  maxMemoryMiB: 65536\n",
            "browserLimits.maxMemoryMiB",
            "relaxes a refusal or a bound",
            "--browser-max-memory-mib, XRIO_BROWSER_MAX_MEMORY_MIB"
          ],
          // One with neither a flag nor a variable, whose only other place is the user's own file.
          [
            "playbooks:\n  pinnedModes:\n    example.com: http\n",
            "playbooks.pinnedModes",
            "relaxes a refusal or a bound",
            ""
          ],
          // One with no value is refused as one of its kind, with where to set it.
          ["browser:\n", "browser", "names a program to run, or has one installed", "--browser, XRIO_BROWSER_PATH"]
        ] as const
      ) {
        yield* fileSystem.writeFileString(path, text)
        for (const args of [["config", "show"], ["fetch", "https://example.com/", ...noBrowser]]) {
          const ran = yield* run(args)
          assert.strictEqual(ran.code, usageError, `${key}: ${args.join(" ")}`)
          assert.notInclude(ran.stdout + ran.stderr, webhookSecretBase64, key)
          assert.include(
            ran.stderr,
            `${key} in ${
              printableLine(path)
            } cannot be set there: a file found in the working directory, which someone else may `
              + `have written, may not set a key that ${words}. Remove it from this file and set it with `
              + `${instead === "" ? "" : `${instead} or `}the user's own file, or name this file with --config or `
              + `XRIO_CONFIG${endings[key] ?? ""}\n`
          )
        }
        if (text.endsWith(":\n")) continue
        // Named with --config or XRIO_CONFIG, the same file sets it: without the harness's own variables,
        // which would win over the file.
        const unset = { XRIO_STATE_DIRECTORY: undefined, XRIO_BROWSER_PATH: undefined }
        const named = yield* run(["config", "show", "--config", path], unset)
        assert.strictEqual(named.code, 0, named.stderr)
        assert.strictEqual(shownRow(named.stdout, key).source, "file", key)
        const variable = yield* run(["config", "show"], { ...unset, XRIO_CONFIG: path })
        assert.strictEqual(variable.code, 0, variable.stderr)
        assert.strictEqual(shownRow(variable.stdout, key).source, "file", key)
        for (const ran of [named, variable]) assert.notInclude(ran.stdout + ran.stderr, webhookSecretBase64, key)
      }
      // A key of none of the four kinds it sets, and config show names the file as found there.
      yield* fileSystem.writeFileString(path, "pricePerGigabyte: 4.5\n")
      const harmless = yield* run(["config", "show"])
      assert.strictEqual(harmless.code, 0, harmless.stderr)
      assert.deepStrictEqual(shownRow(harmless.stdout, "pricePerGigabyte"), { source: "folder-file", value: "4.5" })
      // The line says what such a file may not set, each of the four kinds in the words its refusal gives.
      assert.include(
        harmless.stdout,
        `Working directory's file (folder-file): ${jsonLine(path)}: it may set no key that names a program to `
          + "run, or has one installed; or that names a place data is sent, or whether it is sent; or that names where "
          + "state lives or how long it is kept, or a file the Engine reads as its own; or that relaxes a refusal or a "
          + "bound\n"
      )
      // A key with no value, of none of the kinds, is refused as before.
      yield* fileSystem.writeFileString(path, "pricePerGigabyte:\n")
      const empty = yield* run(["config", "show"])
      assert.strictEqual(empty.code, usageError)
      assert.include(
        empty.stderr,
        `pricePerGigabyte in ${printableLine(path)} cannot be used: it has no value`
      )
      // The user's own file takes every key, and is still theirs when xrio runs in its folder.
      yield* fileSystem.remove(path)
      const own = join(home, ".config", "xrio")
      yield* fileSystem.makeDirectory(own, { recursive: true })
      yield* fileSystem.writeFileString(join(own, "xrio.yaml"), "allow: [10.0.0.0/8]\n")
      for (const workingDirectory of [directory, own]) {
        const ran = yield* xrio(["config", "show"], { env, place: { ...place, workingDirectory } })
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(shownRow(ran.stdout, "allow"), { source: "user-file", value: "[\"10.0.0.0/8\"]" })
        assert.notInclude(ran.stdout, "Working directory's file")
      }
      // On macOS too, where the user's file is ~/.config/xrio/xrio.yaml itself: a place read where macOS's paths are.
      if (readsLinuxPlaces) {
        const macOS = yield* xrio(["config", "show"], { env, place: { ...place, platform: "darwin" } })
        assert.deepStrictEqual(shownRow(macOS.stdout, "allow"), { source: "user-file", value: "[\"10.0.0.0/8\"]" })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads the user's own file, and a working directory's file over it, for the keys it may set", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const home = yield* tempFolder
      const folder = yield* tempFolder
      yield* fileSystem.makeDirectory(join(home, ".config", "xrio"), { recursive: true })
      // The user's stricter limit, and a price the folder's file sets too.
      yield* fileSystem.writeFileString(
        join(home, ".config", "xrio", "xrio.yaml"),
        "siteLimits:\n  maxInFlight: 1\npricePerGigabyte: 2\n"
      )
      const env = { XRIO_CONFIG: undefined, XDG_CONFIG_HOME: undefined }
      const place = { workingDirectory: folder, platform: process.platform, home }
      // A folder's file that sets only a price keeps the user's limit, which no longer falls back to its default.
      yield* fileSystem.writeFileString(join(folder, "xrio.yaml"), "pricePerGigabyte: 4.5\n")
      const both = yield* xrio(["config", "show"], { env, place })
      assert.strictEqual(both.code, 0, both.stderr)
      assert.deepStrictEqual(shownRow(both.stdout, "siteLimits.maxInFlight"), { source: "user-file", value: "1" })
      // A key set in both: the folder's file wins, where it may set it.
      assert.deepStrictEqual(shownRow(both.stdout, "pricePerGigabyte"), { source: "folder-file", value: "4.5" })
      assert.include(
        both.stdout,
        `User's own file (user-file): ${jsonLine(join(home, ".config", "xrio", "xrio.yaml"))}`
      )
      // A key the folder's file may not set is still refused, though the user's own file sets it too.
      yield* fileSystem.writeFileString(join(folder, "xrio.yaml"), "siteLimits:\n  maxInFlight: 8\n")
      const relaxed = yield* xrio(["config", "show"], { env, place })
      assert.strictEqual(relaxed.code, usageError)
      assert.include(
        relaxed.stderr,
        `siteLimits.maxInFlight in ${printableLine(join(folder, "xrio.yaml"))} cannot be set there`
      )
      // A file named with --config or XRIO_CONFIG is the only file read: the user's limit is not.
      const named = join(folder, "named.yaml")
      yield* fileSystem.writeFileString(named, "pricePerGigabyte: 9\n")
      for (const [args, variables] of [[["--config", named], env], [[], { ...env, XRIO_CONFIG: named }]] as const) {
        const alone = yield* xrio(["config", "show", ...args], { env: variables, place })
        assert.strictEqual(alone.code, 0, alone.stderr)
        assert.deepStrictEqual(shownRow(alone.stdout, "pricePerGigabyte"), { source: "file", value: "9" })
        assert.deepStrictEqual(shownRow(alone.stdout, "siteLimits.maxInFlight"), {
          source: "default",
          value: "(unset)"
        })
        assert.notInclude(alone.stdout, "User's own file")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("checks every file's value, the user's own refused though the folder's file sets the same key", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const home = yield* tempFolder
      const folder = yield* tempFolder
      yield* fileSystem.makeDirectory(join(home, ".config", "xrio"), { recursive: true })
      yield* fileSystem.writeFileString(join(home, ".config", "xrio", "xrio.yaml"), "pricePerGigabyte: -1\n")
      yield* fileSystem.writeFileString(join(folder, "xrio.yaml"), "pricePerGigabyte: 4.5\n")
      const ran = yield* xrio(["config", "show"], {
        env: { XRIO_CONFIG: undefined, XDG_CONFIG_HOME: undefined },
        place: { workingDirectory: folder, platform: process.platform, home }
      })
      assert.strictEqual(ran.code, usageError)
      assert.include(
        ran.stderr,
        `pricePerGigabyte in ${printableLine(join(home, ".config", "xrio", "xrio.yaml"))} cannot be used`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.runIf(readsLinuxPlaces)(
    "on macOS, reads ~/Library/Preferences's file as the folder's when xrio runs there and ~/.config's is read",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const home = yield* tempFolder
        const preferences = join(home, "Library", "Preferences", "xrio")
        yield* fileSystem.makeDirectory(join(home, ".config", "xrio"), { recursive: true })
        yield* fileSystem.makeDirectory(preferences, { recursive: true })
        yield* fileSystem.writeFileString(join(home, ".config", "xrio", "xrio.yaml"), "pricePerGigabyte: 2\n")
        yield* fileSystem.writeFileString(join(preferences, "xrio.yaml"), "pricePerGigabyte: 4.5\n")
        const env = { XRIO_CONFIG: undefined }
        const ran = yield* xrio(["config", "show"], {
          env,
          place: { workingDirectory: preferences, platform: "darwin", home }
        })
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.deepStrictEqual(shownRow(ran.stdout, "pricePerGigabyte"), { source: "folder-file", value: "4.5" })
        // A folder's file with no user's own file read is not said to be applied over one.
        yield* fileSystem.remove(join(home, ".config"), { recursive: true })
        yield* fileSystem.remove(join(home, "Library"), { recursive: true })
        const folder = yield* tempFolder
        yield* fileSystem.writeFileString(join(folder, "xrio.yaml"), "pricePerGigabyte: 4.5\n")
        const alone = yield* xrio(["config", "show"], {
          env,
          place: { workingDirectory: folder, platform: "darwin", home }
        })
        assert.strictEqual(alone.code, 0, alone.stderr)
        assert.include(alone.stdout, "Working directory's file (folder-file): ")
        assert.notInclude(alone.stdout, "applied over the user's own")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("asks for the browser when nothing names it", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "https://example.com/"], { env: { XRIO_BROWSER_PATH: undefined } })
      assert.strictEqual(ran.code, usageError)
      assert.include(
        ran.stderr,
        "Name the browser to run: --browser, XRIO_BROWSER_PATH or browser in xrio.yaml; or install the build this "
          + "release pins with xrio browser install"
      )
    }))

  it.effect("reads the proxy from XRIO_PROXY, or from the variable the file names, and never shows it", () =>
    Effect.gen(function*() {
      const proxy = "http://user-session-abc:secret-password@127.0.0.1:8000"
      const fromVariable = yield* xrio(["config", "show"], { env: { XRIO_PROXY: proxy } })
      assert.deepStrictEqual(shownRow(fromVariable.stdout, "proxy"), {
        source: "XRIO_PROXY",
        value: "(set, not shown)"
      })
      const file = yield* configFile("proxy: ${TEST_PROXY}\n")
      const fromFile = yield* xrio(["config", "show", "--config", file], { env: { TEST_PROXY: proxy } })
      assert.deepStrictEqual(shownRow(fromFile.stdout, "proxy"), { source: "file", value: "(set, not shown)" })
      assert.deepStrictEqual(shownRow((yield* xrio(["config", "show"])).stdout, "proxy"), {
        source: "default",
        value: "(unset)"
      })
      // XRIO_PROXY wins over the file.
      const both = yield* xrio(["config", "show", "--config", file], {
        env: { XRIO_PROXY: proxy, TEST_PROXY: proxy }
      })
      assert.strictEqual(shownRow(both.stdout, "proxy").source, "XRIO_PROXY")
      // Taken from the file's variable: one without -session- cannot be used, said without the URL.
      const noSession = yield* xrio(["fetch", "https://example.com/", "--config", file, ...noBrowser], {
        env: { TEST_PROXY: "http://user-country-us:secret-password@127.0.0.1:8000" }
      })
      assert.strictEqual(noSession.code, usageError)
      assert.include(noSession.stderr, `proxy in ${printableLine(file)} cannot be used: its user name has no -session-`)
      // xrio config show refuses it as fetch does, and one the file names even where XRIO_PROXY wins.
      const shownNoSession = yield* xrio(["config", "show"], {
        env: { XRIO_PROXY: "http://user-country-us:secret-password@127.0.0.1:8000" }
      })
      assert.strictEqual(shownNoSession.code, usageError)
      assert.include(shownNoSession.stderr, "XRIO_PROXY cannot be used: its user name has no -session-")
      const overridden = yield* xrio(["config", "show", "--config", file], {
        env: { XRIO_PROXY: proxy, TEST_PROXY: "http://user-country-us:secret-password@127.0.0.1:8000" }
      })
      assert.strictEqual(overridden.code, usageError)
      assert.include(
        overridden.stderr,
        `proxy in ${printableLine(file)} cannot be used: its user name has no -session-`
      )
      // Written without its scheme, its user name reads as one, which the refusal does not name.
      const schemeless = yield* xrio(["config", "show", "--config", file], {
        env: { TEST_PROXY: "user-session-abc:secret-password@127.0.0.1:8000" }
      })
      assert.strictEqual(schemeless.code, usageError)
      assert.include(
        schemeless.stderr,
        `proxy in ${printableLine(file)} cannot be used: it does not start with http: or socks5:`
      )
      assert.notInclude(schemeless.stderr, "user-session-abc")
      for (const ran of [fromVariable, fromFile, both, noSession, shownNoSession, overridden, schemeless]) {
        assert.notInclude(ran.stdout + ran.stderr, "secret-password")
      }
    }).pipe(Effect.scoped))

  it.effect("reads the collector's headers from XRIO_OTLP_HEADERS, or from the variable the file names, and never shows them", () =>
    Effect.gen(function*() {
      const headers = "Authorization=Bearer%20COLLECTORSECRET7319"
      const fromVariable = yield* xrio(["config", "show"], { env: { XRIO_OTLP_HEADERS: headers } })
      assert.deepStrictEqual(shownRow(fromVariable.stdout, "otlpHeaders"), {
        source: "XRIO_OTLP_HEADERS",
        value: "(set, not shown)"
      })
      const file = yield* configFile("otlpHeaders: ${TEST_HEADERS}\n")
      const fromFile = yield* xrio(["config", "show", "--config", file], { env: { TEST_HEADERS: headers } })
      assert.deepStrictEqual(shownRow(fromFile.stdout, "otlpHeaders"), { source: "file", value: "(set, not shown)" })
      assert.deepStrictEqual(shownRow((yield* xrio(["config", "show"])).stdout, "otlpHeaders"), {
        source: "default",
        value: "(unset)"
      })
      // XRIO_OTLP_HEADERS wins over the file, which is checked all the same.
      const both = yield* xrio(["config", "show", "--config", file], {
        env: { XRIO_OTLP_HEADERS: headers, TEST_HEADERS: headers }
      })
      assert.strictEqual(shownRow(both.stdout, "otlpHeaders").source, "XRIO_OTLP_HEADERS")
      const overridden = yield* xrio(["fetch", "https://example.com/", "--config", file, ...noBrowser], {
        env: { XRIO_OTLP_HEADERS: headers, TEST_HEADERS: "Authorization COLLECTORSECRET7319" }
      })
      assert.strictEqual(overridden.code, usageError)
      assert.include(overridden.stderr, `otlpHeaders in ${printableLine(file)} cannot be used: header 1 has no "="`)
      // The file holds no secret: headers written in it are refused, and so is a variable it names that is unset.
      const written = yield* configFile(`otlpHeaders: ${headers}\n`)
      const literal = yield* xrio(["config", "show", "--config", written])
      assert.strictEqual(literal.code, usageError)
      assert.include(
        literal.stderr,
        `otlpHeaders in ${
          printableLine(written)
        } must name the environment variable that holds the collector's headers, `
          + "as ${MY_HEADERS}"
      )
      // Left out explicitly, so that a variable of the same name where the tests run does not count.
      const unset = yield* xrio(["config", "show", "--config", file], { env: { TEST_HEADERS: undefined } })
      assert.strictEqual(unset.code, usageError)
      assert.include(unset.stderr, `otlpHeaders in ${printableLine(file)} names TEST_HEADERS, which is unset or empty`)
      for (const ran of [fromVariable, fromFile, both, overridden, literal, unset]) {
        assert.notInclude(ran.stdout + ran.stderr, "COLLECTORSECRET7319")
      }
    }).pipe(Effect.scoped))

  it.effect("reads the webhooks' secret from XRIO_WEBHOOK_SECRET, or from the variable the file names, and never shows it", () =>
    Effect.gen(function*() {
      const secret = `whsec_${Buffer.alloc(32, 4).toString("base64")}`
      // Out of the contract's form: 16 bytes, fewer than it takes.
      const short = `whsec_${Buffer.alloc(16, 4).toString("base64")}`
      const fromVariable = yield* xrio(["config", "show"], { env: { XRIO_WEBHOOK_SECRET: secret } })
      assert.deepStrictEqual(shownRow(fromVariable.stdout, "webhookSecret"), {
        source: "XRIO_WEBHOOK_SECRET",
        value: "(set, not shown)"
      })
      const file = yield* configFile("webhookSecret: ${TEST_WEBHOOK_SECRET}\n")
      const fromFile = yield* xrio(["config", "show", "--config", file], { env: { TEST_WEBHOOK_SECRET: secret } })
      assert.deepStrictEqual(shownRow(fromFile.stdout, "webhookSecret"), { source: "file", value: "(set, not shown)" })
      // Never the text the key holds either, which a user may have pasted a secret into.
      assert.notInclude(fromFile.stdout + fromFile.stderr, "TEST_WEBHOOK_SECRET")
      assert.deepStrictEqual(shownRow((yield* xrio(["config", "show"])).stdout, "webhookSecret"), {
        source: "default",
        value: "(unset)"
      })
      // Each place is checked against the contract's form, the file's too where the variable wins over it.
      const badVariable = yield* xrio(["config", "show"], { env: { XRIO_WEBHOOK_SECRET: short } })
      assert.strictEqual(badVariable.code, usageError)
      assert.include(
        badVariable.stderr,
        `XRIO_WEBHOOK_SECRET cannot be used: it is not a webhook's secret, ${webhookSecretForm}`
      )
      const overridden = yield* xrio(["config", "show", "--config", file], {
        env: { XRIO_WEBHOOK_SECRET: secret, TEST_WEBHOOK_SECRET: short }
      })
      assert.strictEqual(overridden.code, usageError)
      assert.include(
        overridden.stderr,
        `webhookSecret in ${printableLine(file)} cannot be used: it is not a webhook's secret`
      )
      // The file holds no secret: one written in it is refused, and so is a variable it names that is unset.
      const written = yield* configFile(`webhookSecret: ${secret}\n`)
      const literal = yield* xrio(["config", "show", "--config", written])
      assert.strictEqual(literal.code, usageError)
      assert.include(
        literal.stderr,
        `webhookSecret in ${
          printableLine(written)
        } must name the environment variable that holds the webhooks' secret, `
          + "as ${MY_WEBHOOK_SECRET}"
      )
      const unset = yield* xrio(["config", "show", "--config", file], { env: { TEST_WEBHOOK_SECRET: undefined } })
      assert.strictEqual(unset.code, usageError)
      assert.include(unset.stderr, `webhookSecret in ${printableLine(file)} names a variable that is unset or empty`)
      // A secret pasted without its prefix, of letters and digits alone, reads as the name of an unset variable: the
      // refusal names the key and the file, and quotes nothing the key holds.
      const bare = Buffer.alloc(32, 65).toString("base64").replace(/=+$/u, "")
      const bareFile = yield* configFile(`webhookSecret: \${${bare}}\n`)
      const bareRan = yield* xrio(["config", "show", "--config", bareFile])
      assert.strictEqual(bareRan.code, usageError)
      assert.include(
        bareRan.stderr,
        `webhookSecret in ${printableLine(bareFile)} names a variable that is unset or empty`
      )
      assert.notInclude(bareRan.stdout + bareRan.stderr, bare)
      // Nor does any other refusal of the variable the key names, each of which the proxy's and the collector's
      // name. Each is refused as Linux reads it, whatever system runs the test, since which variables the default
      // folders are made of depends on the system, as the proxy's test for Windows has it.
      const linux = { workingDirectory: "/work/here", platform: "linux", home: "/home/someone" } as const
      const refusedNames = {
        XDG_DATA_HOME: "a variable xrio reads for another setting or a default it shows",
        // On Linux no default is made from these, and the browser is given them.
        LOCALAPPDATA: "a variable the browser is given",
        USERPROFILE: "a variable the browser is given",
        XRIO_HOST: "one of xrio's own variables",
        NODE_OPTIONS: "a variable an Engine a client starts is not given",
        LC_WEBHOOK_SECRET: "a variable the browser is given",
        OTEL_WEBHOOK_SECRET: "one of OpenTelemetry's own variables, which xrio leaves unread"
      }
      for (const [variable, why] of Object.entries(refusedNames)) {
        const refusedFile = yield* configFile(`webhookSecret: \${${variable}}\n`)
        // NODE_OPTIONS holds one that Node takes, since the command's own Node reads it too.
        const value = variable === "NODE_OPTIONS" ? "--max-old-space-size=4096" : secret
        const ran = yield* xrio(["config", "show", "--config", refusedFile], {
          env: { [variable]: value },
          place: linux
        })
        assert.strictEqual(ran.code, usageError, variable)
        assert.include(ran.stderr, `webhookSecret in ${printableLine(refusedFile)} names ${why}`, variable)
        assert.notInclude(ran.stdout + ran.stderr, variable)
        assert.notInclude(ran.stdout + ran.stderr, secret.slice("whsec_".length))
      }
      // A secret pasted in the variable's place, of letters and digits alone, so that it reads as a variable's name,
      // which is unset: refused as a secret, and quoted nowhere.
      const named = `whsec_${Buffer.alloc(24, 65).toString("base64")}`
      const pasted = yield* configFile(`webhookSecret: \${${named}}\n`)
      const inPlace = yield* xrio(["config", "show", "--config", pasted])
      assert.strictEqual(inPlace.code, usageError)
      assert.include(
        inPlace.stderr,
        `webhookSecret in ${
          printableLine(pasted)
        } holds a webhook's secret where the name of the variable that holds the webhooks' `
          + "secret goes"
      )
      assert.notInclude(inPlace.stdout + inPlace.stderr, named.slice("whsec_".length))
      // The same without its base64 padding, which the contract's form refuses: 32 bytes of 0x41 are 43 letters and
      // one `=`, which the paste leaves out; and with its prefix in capitals. Refused as a secret all the same, and
      // quoted nowhere.
      for (
        const otherForm of [
          `whsec_${Buffer.alloc(32, 65).toString("base64").replace(/=+$/u, "")}`,
          `WHSEC_${"A".repeat(44)}`
        ]
      ) {
        const unpadded = yield* configFile(`webhookSecret: \${${otherForm}}\n`)
        const ran = yield* xrio(["config", "show", "--config", unpadded])
        assert.strictEqual(ran.code, usageError)
        assert.include(
          ran.stderr,
          `webhookSecret in ${printableLine(unpadded)} holds a webhook's secret where the name of the variable`
        )
        assert.notInclude(ran.stdout + ran.stderr, otherForm.slice("whsec_".length))
      }
      // Each refusal names both places the secret is set, whichever it came from.
      for (const ran of [badVariable, overridden, literal, unset, bareRan, inPlace]) {
        assert.include(
          ran.stderr,
          "The webhooks' secret is set by XRIO_WEBHOOK_SECRET, or by webhookSecret in xrio.yaml naming the variable "
            + "that holds it"
        )
      }
      for (const ran of [fromVariable, fromFile, badVariable, overridden, literal, unset]) {
        assert.notInclude(ran.stdout + ran.stderr, secret.slice("whsec_".length))
        assert.notInclude(ran.stdout + ran.stderr, short.slice("whsec_".length))
      }
    }).pipe(Effect.scoped))

  it.effect("reads the proxy and the collector's headers from a variable whose name reads as a webhook's secret, and quotes no such name", () =>
    Effect.gen(function*() {
      const secrets = {
        proxy: { variable: "WHSEC_PROXY", value: "http://user-session-abc:secret-password@127.0.0.1:8000" },
        otlpHeaders: { variable: "whsec_HEADERS", value: "Authorization=Bearer%20COLLECTORSECRET7319" }
      }
      for (const [key, { value, variable }] of Object.entries(secrets)) {
        // A variable of the user's own with such a name is read, as any other.
        const file = yield* configFile(`${key}: \${${variable}}\n`)
        const ran = yield* xrio(["config", "show", "--config", file], { env: { [variable]: value } })
        assert.strictEqual(ran.code, 0, `${key}: ${ran.stderr}`)
        assert.deepStrictEqual(shownRow(ran.stdout, key), { source: "file", value: "(set, not shown)" })
        // A webhook's secret pasted in its place, which names a variable that is unset, is quoted nowhere.
        const pasted = `whsec_${Buffer.alloc(32, 65).toString("base64").replace(/=+$/u, "")}`
        const pastedFile = yield* configFile(`${key}: \${${pasted}}\n`)
        const refused = yield* xrio(["config", "show", "--config", pastedFile])
        assert.strictEqual(refused.code, usageError, key)
        assert.include(refused.stderr, `${key} in ${printableLine(pastedFile)} names a variable that is unset or empty`)
        assert.notInclude(refused.stdout + refused.stderr, pasted.slice("whsec_".length))
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a secret the file names by a variable the browser is given, OpenTelemetry's or xrio's own", () =>
    Effect.gen(function*() {
      const secrets = {
        otlpHeaders: "Authorization=Bearer%20COLLECTORSECRET7319",
        proxy: "http://user-session-abc:COLLECTORSECRET7319@127.0.0.1:8000"
      }
      for (const [key, value] of Object.entries(secrets)) {
        for (
          const variable of [
            "LC_COLLECTOR_SECRET",
            "lc_collector_secret",
            "OTEL_EXPORTER_OTLP_HEADERS",
            // xrio's own, such as xrio serve's XRIO_HOST, which it prints when it refuses a host off
            // loopback, and one no command reads.
            "XRIO_HOST",
            "XRIO_COLLECTOR_SECRET"
          ]
        ) {
          const file = yield* configFile(`${key}: \${${variable}}\n`)
          for (
            const args of [
              ["config", "show", "--config", file],
              ["fetch", "https://example.com/", "--config", file, ...noBrowser]
            ]
          ) {
            const ran = yield* xrio(args, { env: { [variable]: value } })
            assert.strictEqual(ran.code, usageError, `${key}, ${variable}: ${args.join(" ")}`)
            const why = variable.startsWith("OTEL_")
              ? "one of OpenTelemetry's own, which xrio leaves unread"
              : variable.startsWith("XRIO_")
              ? "one of xrio's own variables"
              : "a variable the browser is given"
            assert.include(ran.stderr, `${key} in ${printableLine(file)} names ${variable}, ${why}`)
            assert.notInclude(ran.stdout + ran.stderr, "COLLECTORSECRET7319")
          }
        }
      }
      // NODE_OPTIONS, which an Engine a client starts is not given, is refused before its value is read. Its value is
      // one Node takes, since the command's own Node reads it too.
      for (const key of ["proxy", "otlpHeaders"]) {
        const file = yield* configFile(`${key}: \${NODE_OPTIONS}\n`)
        const ran = yield* xrio(["config", "show", "--config", file], {
          env: { NODE_OPTIONS: "--max-old-space-size=4096" }
        })
        assert.strictEqual(ran.code, usageError, key)
        assert.include(
          ran.stderr,
          `${key} in ${printableLine(file)} names NODE_OPTIONS, which an Engine a client starts is not given`
        )
      }
      // xrio serve refuses the reference before it reads its host, so it never prints it.
      const file = yield* configFile("otlpHeaders: ${XRIO_HOST}\n")
      const served = yield* xrio(["serve", "--config", file], {
        env: { XRIO_HOST: "Authorization=Bearer%20COLLECTORSECRET7319" }
      })
      assert.strictEqual(served.code, usageError)
      assert.include(
        served.stderr,
        `otlpHeaders in ${printableLine(file)} names XRIO_HOST, one of xrio's own variables`
      )
      assert.notInclude(served.stdout + served.stderr, "COLLECTORSECRET7319")
    }).pipe(Effect.scoped))

  it.effect("refuses a proxy the file names by another setting's variable, which xrio config show would show", () =>
    Effect.gen(function*() {
      const proxy = "http://user-session-abc:secret-password@127.0.0.1:8000"
      // Another setting's variable, or one a default path xrio shows is made of on Linux, whatever system runs the
      // test: Windows makes its default paths of other variables, as the test below has it.
      const place = { workingDirectory: "/work/here", platform: "linux", home: "/home/someone" } as const
      for (
        const variable of [
          "XRIO_BROWSER_PATH",
          "HOME",
          "XDG_DATA_HOME",
          "XDG_CACHE_HOME",
          "XRIO_CONFIG"
        ]
      ) {
        const file = yield* configFile(`proxy: \${${variable}}\n`)
        for (
          const args of [
            ["config", "show", "--config", file],
            ["fetch", "https://example.com/", "--config", file, ...noBrowser]
          ]
        ) {
          const ran = yield* xrio(args, { env: { [variable]: proxy }, place })
          assert.strictEqual(ran.code, usageError, `${variable}: ${args.join(" ")}`)
          assert.include(
            ran.stderr,
            `proxy in ${printableLine(file)} names ${variable}, a variable xrio reads for another setting`
          )
          assert.notInclude(ran.stdout + ran.stderr, "secret-password")
        }
      }
    }).pipe(Effect.scoped))

  it.effect("refuses a secret named by a folder's variable as each system reads it, the browser's where none is read", () =>
    Effect.gen(function*() {
      // The rule, every variable against every system. "xrio": the system makes the home folder or a default folder
      // `xrio config show` shows of it, so a secret setting that names it is refused as a variable xrio reads.
      // "browser": the system reads no folder from it, and it is refused as a variable the browser is given, which
      // all of these are. Windows reads a variable's name in any case, so `LocalAppData` and `UserProfile` are its
      // own there, and elsewhere names of no folder's.
      const rule = [
        // variable, Linux, macOS, Windows
        ["HOME", "xrio", "xrio", "browser"],
        ["USERPROFILE", "browser", "browser", "xrio"],
        ["UserProfile", "browser", "browser", "xrio"],
        ["XRIO_CONFIG", "xrio", "xrio", "xrio"],
        ["XDG_DATA_HOME", "xrio", "browser", "browser"],
        ["XDG_CACHE_HOME", "xrio", "browser", "browser"],
        ["XDG_CONFIG_HOME", "xrio", "browser", "xrio"],
        ["LOCALAPPDATA", "browser", "browser", "xrio"],
        ["LocalAppData", "browser", "browser", "xrio"]
      ] as const
      // Each place's home is an empty folder the test makes, where the system running it takes that folder's path as
      // the place's system does, and otherwise a fixed path, which names no folder there: no config file of the
      // machine's is read, as when XDG_CONFIG_HOME is unset.
      const empty = yield* tempFolder
      const placeOn = (platform: NodeJS.Platform, workingDirectory: string, home: string) => ({
        workingDirectory,
        platform,
        home: isFullyQualifiedOn(platform, empty) ? empty : home
      })
      const places = [
        placeOn("linux", "/work", "/home/u"),
        placeOn("darwin", "/work", "/Users/u"),
        placeOn("win32", "C:\\work", "C:\\Users\\u")
      ]
      const why = {
        xrio: "a variable xrio reads for another setting or a default it shows",
        browser: "a variable the browser is given"
      }
      // The home folder is read by Node's `os.homedir` before `xrio` starts, which the place stands in for here, and
      // `XRIO_CONFIG` names a file: the others are read for a folder, which a value holding U+FFFD shows, since a
      // folder made of it is refused with the variable's name, on Windows in the case the system's own variable has.
      const folders = new Set(["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "LOCALAPPDATA", "LocalAppData"])
      // None of these is passed on from the machine running the test, whatever the case of its name there, so that
      // the variable a row sets is the only one of them a Windows place can read.
      const folderNames = new Set([...folders].map((name) => name.toUpperCase()))
      const noFolders = Object.fromEntries(
        [
          ...Object.keys(process.env).filter((name) => folderNames.has(name.toUpperCase())),
          ...folderNames,
          "XRIO_CONFIG",
          "XRIO_STATE_DIRECTORY",
          "XRIO_BROWSER_DIRECTORY",
          "XRIO_LOCATION_DATABASE"
        ].map((name) => [name, undefined])
      )
      const proxy = "http://user-session-abc:secret-password@127.0.0.1:8000"
      for (const [variable, ...bySystem] of rule) {
        const named = yield* configFile(`proxy: \${${variable}}\n`)
        for (const [index, place] of places.entries()) {
          const reads = bySystem[index]!
          const on = `${variable} on ${place.platform}`
          // Named from its own folder, a path every system reads alike: Windows would refuse this system's absolute
          // path as one from the current drive's root.
          const refused = yield* xrio(["config", "show", "--config", "xrio.yaml"], {
            env: { ...noFolders, [variable]: proxy },
            place: { ...place, workingDirectory: dirname(named) }
          })
          assert.strictEqual(refused.code, usageError, on)
          assert.include(refused.stderr, `proxy in ${printableLine(named)} names ${variable}, ${why[reads]}`, on)
          assert.notInclude(refused.stdout + refused.stderr, "secret-password", on)
          if (folders.has(variable)) {
            const root = place.platform === "win32" ? "C:\\" : "/"
            const unreadable = yield* xrio(["config", "show"], {
              env: { ...noFolders, [variable]: `${root}a${replacementCharacter}b` },
              place
            })
            assert.strictEqual(
              unreadable.stderr.toUpperCase().includes(`${variable.toUpperCase()} HOLDS U+FFFD`),
              reads === "xrio",
              on
            )
          }
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a proxy the file holds itself, or a variable it names that is unset, without showing either", () =>
    Effect.gen(function*() {
      const written = yield* configFile("proxy: http://user-session-abc:secret-password@127.0.0.1:8000\n")
      // Refused even where XRIO_PROXY wins over it: the file holds no secret.
      for (const env of [{}, { XRIO_PROXY: "http://user-session-abc:other@127.0.0.1:8000" }]) {
        for (const args of [["fetch", "https://example.com/", ...noBrowser], ["config", "show"]]) {
          const literal = yield* xrio([...args, "--config", written], { env })
          assert.strictEqual(literal.code, usageError)
          assert.include(
            literal.stderr,
            `proxy in ${
              printableLine(written)
            } must name the environment variable that holds the proxy, as \${MY_PROXY}`
          )
          assert.notInclude(literal.stdout + literal.stderr, "secret-password")
        }
      }
      const unset = yield* configFile("proxy: ${TEST_UNSET_PROXY}\n")
      for (const env of [{ TEST_UNSET_PROXY: undefined }, { TEST_UNSET_PROXY: "" }]) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--config", unset, ...noBrowser], { env })
        assert.strictEqual(ran.code, usageError)
        assert.include(ran.stderr, `proxy in ${printableLine(unset)} names TEST_UNSET_PROXY, which is unset or empty`)
      }
    }).pipe(Effect.scoped))

  it.effect("writes the JSON Schema of xrio.yaml that the repository publishes", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["config", "schema"])
      assert.strictEqual(ran.code, 0)
      const published = yield* (yield* FileSystem.FileSystem).readFileString(
        fileURLToPath(new URL("../generated/xrio.schema.json", import.meta.url))
      )
      assert.strictEqual(ran.stdout, published)
    }).pipe(Effect.provide(NodeServices.layer)))
})

/**
 * The keys a person presses at a wizard's prompt that shows `shown`, who
 * sets `--echo-endpoint` alone, to `endpoint`, typed at its prompt, and
 * gives a flag that takes several values none; none for any other prompt,
 * such as the question whether to run the command, where they quit.
 */
const answers = (shown: string, endpoint: string): ReadonlyArray<Terminal.UserInput> | undefined => {
  const asked = shown.includes("(--echo-endpoint)")
  if (shown.includes("Set ")) return [asked ? pressed("y", "y") : pressed("n", "n")]
  if (asked) return typed(endpoint)
  // How many values a flag that takes several is given: its default, none.
  if (shown.includes(" count ")) return [pressed("enter")]
  return undefined
}

/** A terminal that answers each of the wizard's prompts as it is first drawn, as {@link answers} says. */
const answering = (endpoint: string) => scriptedTerminal((shown) => answers(shown, endpoint))

describe("xrio fetch's messages of what it was given", () => {
  const named = "https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
  const secrets = ["PASSWORDSECRET2207", "QUERYSECRET4821", "reader"]

  it.effect("refuses a flag's value without a URL's query or user info, though the command line's own message quotes it", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--wait-ms", named])
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "Invalid value for flag --wait-ms")
      assert.include(ran.stderr, "https://shop.example/p")
      for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret)
    }))

  it.effect("refuses a value with a tab after its scheme without its secrets, which Effect's parser quotes raw", () =>
    Effect.gen(function*() {
      // A `$&`, which a replacement string would read as the text it replaces.
      const raw = "https:\t//reader:PASSWORDSECRET2207@shop.example/p$&?token=QUERYSECRET4821"
      const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--wait-ms", raw])
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "Invalid value for flag --wait-ms")
      for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret)
      // The same value given to a short flag after `=`, which Effect's parser reads as the flag's value.
      const short = yield* xrio(["fetch", "https://example.com/", ...noBrowser, `-f=${raw}`])
      assert.strictEqual(short.code, usageError)
      assert.include(short.stderr, "Invalid value for flag --format")
      for (const secret of secrets) assert.notInclude(short.stdout + short.stderr, secret)
      // A slash too many, which a URL parser reads past to the user info; a raw space in the password, which
      // only the parser reads past; and two URLs, which the parser reads as one, the second's colon as a port's.
      for (
        const value of [
          "https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
          "https://reader:PASSWORDSECRET2207 x@shop.example/p?token=QUERYSECRET4821",
          "https://first.example,https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
        ]
      ) {
        const refused = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--wait-ms", value])
        assert.include(refused.stderr, "Invalid value for flag --wait-ms", value)
        for (const secret of secrets) assert.notInclude(refused.stdout + refused.stderr, secret, value)
      }
      // A control character before it, which the parser escapes as it writes the value, and a line break in its
      // query: the value is cut before the parser writes it.
      const escaped =
        "\u001bhttps:\t//reader:PASSWORDSECRET2207@shop.example/p?token=\nQUERYSECRET4821#FRAGMENTSECRET6630"
      const formatted = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--wait-ms", escaped])
      assert.strictEqual(formatted.code, usageError)
      assert.include(formatted.stderr, "Invalid value for flag --wait-ms")
      for (const secret of [...secrets, "FRAGMENTSECRET6630"]) {
        assert.notInclude(formatted.stdout + formatted.stderr, secret)
      }
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "names a config file that is not there without a URL's secrets it holds in a raw form, as JSON too",
    () =>
      Effect.gen(function*() {
        for (
          const [path, json] of [
            ["/nonexistent/https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821", false],
            ["/nonexistent/https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821", true],
            // A tab before the scheme's colon, which a URL parser drops too, and a slash too many, which it reads past.
            ["/nonexistent/https\t://reader@shop.example/p?token=QUERYSECRET4821#FRAGMENTSECRET6630", true],
            ["/nonexistent/https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821", false],
            ["/nonexistent/https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821", true],
            // A user name that is a scheme's name, which a URL parser takes there.
            ["/nonexistent/https://ftp:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821", true],
            // A URL after another's host and a space, which the scan of the first's authority must not swallow.
            [
              "/nonexistent/https://outer.example https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
              true
            ]
          ] as const
        ) {
          const ran = yield* xrio([
            "fetch",
            "https://example.com/",
            ...noBrowser,
            "--config",
            path,
            ...(json ? ["--json"] : [])
          ])
          assert.include(ran.stdout + ran.stderr, "No config file at /nonexistent/https", path)
          for (const secret of [...secrets, "FRAGMENTSECRET6630", "SECRET2207", "ftp:"]) {
            assert.notInclude(ran.stdout + ran.stderr, secret, path)
          }
        }
      })
  )

  it.effect("refuses an argument it does not expect, a subcommand it does not know and a flag it does not know without their secrets", () =>
    Effect.gen(function*() {
      // A tab after the scheme, and for the two Effect writes with its control characters escaped, one before
      // the scheme, so that neither the argument as given nor the step's reading of what is written finds the
      // user info: each is cut before Effect writes it.
      const raw = "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      for (
        const args of [["config", "schema", raw], [`\u001b${raw}`], ["fetch", "https://example.com/", `--\u001b${raw}`]]
      ) {
        const ran = yield* xrio(args)
        assert.strictEqual(ran.code, usageError, args.join(" "))
        for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret, args.join(" "))
      }
    }))

  it.effect("refuses a URL in another URL's path, in a raw form, without its user info, where Effect and xrio serve quote it", () =>
    Effect.gen(function*() {
      const value = "https://archive.example/web/https:\t//reader:PASSWORDSECRET2207@shop.example/p"
      const runs = [
        yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--wait-ms", value]),
        yield* xrio(["config", "schema", value]),
        yield* xrio(["serve"], { env: { XRIO_HOST: value } })
      ]
      for (const ran of runs) {
        assert.isNotEmpty(ran.stderr)
        for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret)
      }
    }))

  it.effect("shows a URL setting it reads without the URL's query or fragment", () =>
    Effect.gen(function*() {
      // The echo endpoint refuses a user name and a password, so those never reach the table.
      const ran = yield* xrio(["config", "show"], {
        env: { XRIO_ECHO_ENDPOINT: "https://echo.example/ip?token=QUERYSECRET4821#FRAGMENTSECRET6630" }
      })
      assert.include(shownRow(ran.stdout, "echoEndpoint").value, "https://echo.example/ip")
      for (const secret of ["QUERYSECRET4821", "FRAGMENTSECRET6630"]) assert.notInclude(ran.stdout + ran.stderr, secret)
      // A value the echo endpoint takes, which a URL parser reads as one URL with a second inside its path, its
      // colon read as an empty port's: the second's user info is not written either.
      const two = yield* xrio([
        "config",
        "show",
        "--echo-endpoint",
        "https://first.example,https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      ])
      assert.strictEqual(two.code, 0)
      assert.include(shownRow(two.stdout, "echoEndpoint").value, "https://first.example")
      for (const secret of secrets) assert.notInclude(two.stdout + two.stderr, secret)
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "shows a path setting, and the config file's path, without the secrets of a URL inside them",
    () =>
      Effect.gen(function*() {
        const shownPath = yield* xrio(["config", "show", "--location-database", `/nonexistent/${named}`])
        assert.include(shownPath.stdout, "/nonexistent/https://shop.example/p")
        // A config file at a path that holds such a URL, which must exist for `config show` to name it.
        const directory = yield* Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const folder = `${yield* tempFolder}/${named}`
          yield* fileSystem.makeDirectory(folder, { recursive: true })
          yield* fileSystem.writeFileString(`${folder}/xrio.yaml`, "")
          return folder
        }).pipe(Effect.provide(NodeServices.layer))
        const shownFile = yield* xrio(["config", "show", "--config", `${directory}/xrio.yaml`])
        assert.include(shownFile.stdout, "Config file: ")
        assert.include(shownFile.stdout, "https://shop.example/p")
        for (const ran of [shownPath, shownFile]) {
          for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret)
        }
      }).pipe(Effect.scoped)
  )

  it.effect("refuses a value meant to be a URL that does not parse as one without quoting any of it", () =>
    Effect.gen(function*() {
      // A page's URL, the collector's and the proxy's, each in a spelling no URL parser reads as one URL: the
      // refusal names where the value came from, and none of the value.
      const raw = "GIVENTEXT9174 https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      const runs = [
        yield* xrio(["fetch", raw, ...noBrowser]),
        yield* xrio(["fetch", raw, ...noBrowser, "--json"]),
        yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--otlp-endpoint", raw]),
        yield* xrio(["fetch", "https://example.com/", ...noBrowser], { env: { XRIO_PROXY: raw } })
      ]
      for (const ran of runs) {
        assert.isNotEmpty(ran.stdout + ran.stderr)
        for (const part of [...secrets, "GIVENTEXT9174", "shop.example"]) {
          assert.notInclude(ran.stdout + ran.stderr, part)
        }
      }
    }))

  it.effect("refuses a host from the environment, in a raw form, without its user info or query", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["serve"], {
        env: { XRIO_HOST: "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821" }
      })
      assert.include(ran.stderr, "--host https://shop.example/p")
      for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret)
    }))

  it.effect("refuses a host from the environment, in a raw form, without its user info or query, with a server's key", () =>
    Effect.gen(function*() {
      const serverKey = Redacted.value(makeEngineKey())
      const ran = yield* xrio(["serve"], {
        env: {
          XRIO_HOST: "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
          XRIO_API_KEY: serverKey
        }
      })
      assert.include(ran.stderr, "--host https://shop.example/p")
      assert.include(ran.stderr, "is not an IP address: the Engine listens on an IP address of this machine's")
      for (const secret of [...secrets, serverKey]) assert.notInclude(ran.stdout + ran.stderr, secret)
    }))

  it.effect("refuses a host with a line break before its query without the query or the fragment", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["serve", "--host", "https://shop.example/p\n?token=QUERYSECRET4821#FRAGMENTSECRET6630"])
      assert.include(ran.stderr, "--host https://shop.example/p")
      for (const secret of ["QUERYSECRET4821", "FRAGMENTSECRET6630"]) assert.notInclude(ran.stdout + ran.stderr, secret)
    }))

  it.effect("refuses a shell for completions without a URL's secrets, though it asks for output", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["fetch", `--completions=${named}`])
      assert.isNotEmpty(ran.stderr + ran.stdout)
      for (const secret of secrets) assert.notInclude(ran.stdout + ran.stderr, secret)
    }))

  it.effect("writes the wizard's command blocks without a URL typed at its prompts' secrets, with --completions given too", () =>
    Effect.gen(function*() {
      // Typed at the prompt, so not on the command line: only the cleaning of standard error reaches it.
      const atPrompt = "https://reader:PASSWORDSECRET2207@echo.example/ip?token=QUERYSECRET4821#FRAGMENTSECRET6630"
      // `--no-wizard` starts the wizard too, and a `--help` after `--` is an operand, not a flag.
      for (
        const args of [
          ["config", "show", "--wizard", "--completions=bash"],
          ["config", "show", "--wizard"],
          ["config", "show", "--no-wizard", "--completions=bash"],
          ["config", "show", "--wizard", "--", "--help"]
        ]
      ) {
        const ran = yield* xrio(args, { terminal: yield* answering(atPrompt) })
        assert.include(ran.stderr, "Command ready", args.join(" "))
        assert.include(ran.stderr, "https://echo.example/ip", args.join(" "))
        assert.strictEqual(ran.stdout, "", args.join(" "))
        for (const secret of [...secrets, "FRAGMENTSECRET6630"]) {
          assert.notInclude(ran.stdout + ran.stderr, secret, args.join(" "))
        }
      }
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "cuts a URL's query where an argument is only the start of that URL in a message",
    () =>
      Effect.gen(function*() {
        // `--wait-for-text` gives the start of the config file's URL, up to its `?`: cut where it stands whole, its
        // cut there would take away the `?`, and the query after it with it from the step.
        // The query may go on with any character a URL parser writes as it is, a `,`, a `/` or a `!` among them.
        for (const after of ["", ",", "/", "!"]) {
          const env = { XRIO_CONFIG: `/nonexistent/https://example.test/p?${after}token=QUERYSECRET4821/xrio.yaml` }
          for (const output of [[], ["--json"]]) {
            const ran = yield* xrio(
              ["fetch", "https://example.com/", ...noBrowser, "--wait-for-text", "https://example.test/p?", ...output],
              { env }
            )
            const where = `${JSON.stringify(after)} ${output.join(" ")}`
            assert.notStrictEqual(ran.code, 0, where)
            assert.include(ran.stdout + ran.stderr, "https://example.test/p", where)
            assert.notInclude(ran.stdout + ran.stderr, "QUERYSECRET4821", where)
          }
        }
      })
  )

  it.effect.runIf(readsLinuxPlaces)(
    "keeps the rest of a line where an argument's cut keeps the `#` it holds",
    () =>
      Effect.gen(function*() {
        // The `#` is the folder's, before the URL, and the cut keeps it: the rest of the line is not the URL's query.
        const ran = yield* xrio([
          "fetch",
          "https://example.com/",
          ...noBrowser,
          "--config",
          "/nonexistent/C#/https://reader:PASSWORDSECRET2207@shop.example/xrio.yaml"
        ])
        assert.notStrictEqual(ran.code, 0)
        assert.include(ran.stderr, ", which --config names")
        for (const secret of ["reader", "PASSWORDSECRET2207"]) assert.notInclude(ran.stdout + ran.stderr, secret)
      })
  )

  it.effect("refuses a value given to a negated flag without a URL's secrets, though Effect's hint quotes it", () =>
    Effect.gen(function*() {
      // A control character first, which Effect escapes as it writes its hint, and a tab after the scheme and a
      // line break in the query, which hide the URL from the step: only a cut before Effect writes it finds it.
      const value =
        "\u001bhttps:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERY\nSECRET4821#FRAGMENTSECRET6630"
      const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, `--no-json=${value}`])
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "no-json")
      for (const secret of [...secrets, "SECRET4821", "FRAGMENTSECRET6630"]) {
        assert.notInclude(ran.stdout + ran.stderr, secret)
      }
    }))

  it.effect("draws the wizard's prompts only where standard output is a terminal", () =>
    Effect.gen(function*() {
      // Drawn on standard output, a prompt would write what is typed to a file or a pipe it is sent to, a partly
      // typed URL among it, before its secrets can be read as such.
      for (const stdoutIsTerminal of [true, false]) {
        const drawn: Array<string> = []
        const terminal = Terminal.make({
          ...quietTerminal,
          display: (text) => Effect.sync(() => void drawn.push(text))
        })
        yield* xrio(["config", "show", "--wizard"], { terminal, stdoutIsTerminal })
        if (stdoutIsTerminal) assert.isNotEmpty(drawn)
        else assert.isEmpty(drawn)
      }
    }))

  it("draws no prompt of the wizard's on a standard output that is a pipe, as `xrio` runs", () => {
    // `xrio` itself, as a person runs it, its standard output a pipe and its standard input empty: the wizard's
    // first prompt draws its first frame before it reads a key, so a prompt drawn on standard output is there.
    const ran = spawnSync(process.execPath, [
      fileURLToPath(new URL("../src/main.ts", import.meta.url)),
      "config",
      "show",
      "--wizard"
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
      // With Node's compile cache off, which `xrio` would otherwise write in the developer's own folder for caches.
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("XRIO_"))),
        NODE_DISABLE_COMPILE_CACHE: "1"
      }
    })
    assert.include(ran.stderr, "Command wizard")
    assert.strictEqual(ran.stdout, "")
  }, 60_000)

  it.effect("cuts the command line's arguments where the wizard echoes them quoted for a shell, before its first prompt", () =>
    Effect.gen(function*() {
      // The wizard writes the command line as it stands, each argument quoted as its `formatShellArg` quotes it,
      // whole, with `'"'"'` for an apostrophe, so that an argument with one is not in it as given; once with a tab
      // after the scheme, which hides the user info from the step, and a line break in the query. A terminal no
      // one types at stops it at its first prompt. With `--wizard` given, `--completions` writes no script.
      const values = [
        "--completions=https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERY'SECRET4821#FRAGMENTSECRET6630",
        "--completions=https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERY'\nSECRET4821#FRAGMENTSECRET6630"
      ]
      for (const value of values) {
        const ran = yield* xrio(["fetch", "--wizard", value], { terminal: quietTerminal })
        assert.strictEqual(ran.stdout, "", JSON.stringify(value))
        assert.include(ran.stderr, "'--completions=https://shop.example/p", JSON.stringify(value))
        for (const secret of [...secrets, "FRAGMENTSECRET6630", "SECRET4821"]) {
          assert.notInclude(ran.stderr, secret, JSON.stringify(value))
        }
      }
    }))

  it.effect("cuts an argument the wizard splits from a cluster of short flags and quotes for a shell", () =>
    Effect.gen(function*() {
      // `-xf=…` is shown as `-x` and `'-f=…'`, which the argument as given does not match; the value inside the
      // quotes, each `'` written `'"'"'`, does. A tab after the scheme hides the user info from the step, so only
      // the arguments' cut finds it.
      const value = "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERY'SECRET4821#FRAGMENTSECRET6630"
      const ran = yield* xrio([`-xf=${value}`, "fetch", "--wizard", "--completions=bash"], { terminal: quietTerminal })
      assert.strictEqual(ran.stdout, "")
      assert.include(ran.stderr, "'-f=https://shop.example/p")
      for (const secret of [...secrets, "FRAGMENTSECRET6630", "SECRET4821"]) assert.notInclude(ran.stderr, secret)
    }))

  it.effect("writes help to standard output for a short cluster that holds `-h` and for `--no-help`", () =>
    Effect.gen(function*() {
      // Effect shows help for any form of its flag, whatever its value.
      for (const args of [["fetch", "-vh"], ["fetch", "--no-help"]]) {
        const ran = yield* xrio(args)
        assert.include(ran.stdout, "USAGE", args.join(" "))
        assert.notInclude(ran.stderr, "USAGE", args.join(" "))
      }
    }))

  it.effect("writes a completion script whole, though an operand matches part of it that a URL's cut would change", () =>
    Effect.gen(function*() {
      const plain = yield* xrio(["--completions=bash"])
      // Lines of the script itself, each cut at its `#`, which then reads as text a URL's cut would change; the
      // script must hold them, or the case tests nothing.
      const operand = plain.stdout.split("\n").slice(18, 26).map((line) => line.replace(/#.*/u, "#")).join("\n")
      assert.include(plain.stdout, operand)
      assert.notStrictEqual(valueCut(operand), operand)
      const given = yield* xrio(["--completions=bash", "--", operand])
      assert.strictEqual(given.stdout, plain.stdout)
    }))

  it.effect("writes a completion script to standard output with a `--wizard` after `--`, an operand", () =>
    Effect.gen(function*() {
      const ran = yield* xrio(["--completions=bash", "--", "--wizard"])
      assert.include(ran.stdout, "complete ")
      assert.notInclude(ran.stderr, "complete ")
    }))

  it.effect.runIf(readsLinuxPlaces)(
    "says how to get a location database, and its path whole, when its path holds a `#`",
    () =>
      Effect.gen(function*() {
        const ran = yield* xrio([
          "fetch",
          "https://example.com/",
          ...noBrowser,
          "--location-database",
          "/nonexistent/C#/db.mmdb"
        ])
        assert.include(
          ran.stderr,
          `xrio: ${locationDatabaseAdvice} Its path is /nonexistent/C#/db.mmdb, where the system`
        )
      })
  )

  it.effect.runIf(readsLinuxPlaces)(
    "says how to get a location database when its path holds a `#` after a colon, which cuts the rest",
    () =>
      Effect.gen(function*() {
        for (const path of ["/nonexistent/Geo:2026#1/city.mmdb", "C:\\maps#1\\city.mmdb"]) {
          const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--location-database", path])
          assert.include(ran.stderr, `xrio: ${locationDatabaseAdvice} Its path is `, path)
        }
      })
  )

  it.effect.runIf(readsLinuxPlaces)(
    "says how to get a location database when its default path, cut so, cannot be read whole",
    () =>
      Effect.gen(function*() {
        // On Linux, whatever system runs the test, since only there the default path is under XDG_CACHE_HOME.
        const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
          env: { XRIO_LOCATION_DATABASE: undefined, XDG_CACHE_HOME: "/nonexistent/Geo:2026#1" },
          place: { workingDirectory: "/work/here", platform: "linux", home: "/home/someone" }
        })
        // The path is cut before the database's own folder and name, and the advice still needs neither.
        assert.include(ran.stderr, `xrio: ${locationDatabaseAdvice} Its path is /nonexistent/Geo:2026 [cut`)
      })
  )

  it.effect("says in --location-database's help what an installed xrio's user can give it", () =>
    Effect.gen(function*() {
      const help = yield* xrio(["fetch", "--help"])
      assert.include(
        help.stdout,
        "--location-database string             The location database, a MaxMind DB file with city records: by "
          + "default the one xrio browser install fetches, which this release was tested with, or the one xrio "
          + "browser update or autoUpdate fetches for a newer build it installs, at xrio/dbip-city-lite.mmdb"
      )
      assert.include(help.stdout, "on Windows; or any other of your own, under its own terms; a relative path")
    }))

  it.effect("takes a MaxMind DB file with city records other than DB-IP's as its location database", () =>
    Effect.gen(function*() {
      // As MaxMind's GeoLite2 City writes it: its own type, and a record with a timezone and a radius.
      const locationDatabase = yield* temporaryFile(maxMindDb([["203.0.113.0/24", {
        city: { geoname_id: 2643743, names: { en: "London" } },
        country: { iso_code: "GB", names: { en: "United Kingdom" } },
        location: { accuracy_radius: 20, latitude: 51.5072, longitude: -0.1276, time_zone: "Europe/London" }
      }]], { databaseType: "GeoLite2-City" }))
      const ran = yield* xrio([
        "fetch",
        "https://example.com/",
        "--in-process",
        ...noBrowser,
        "--location-database",
        locationDatabase
      ])
      // The Engine opens the database before it starts the browser, which then stops it.
      assert.notInclude(ran.stderr, "location database")
      assert.include(ran.stderr, missingBrowser)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.runIf(readsLinuxPlaces)(
    "writes a setting's path without a URL's query or user info, on standard error and as JSON",
    () =>
      Effect.gen(function*() {
        const path = `/nonexistent/${named}`
        const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--location-database", path])
        assert.include(ran.stderr, "Its path is /nonexistent/https://shop.example/p")
        const json = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--location-database", path, "--json"])
        // Each string is cleaned in the JSON, which stays whole.
        const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorBody))(json.stdout.trim())
        assert.include(body.error.message, "Its path is /nonexistent/https://shop.example/p")
        for (const secret of secrets) assert.notInclude(ran.stderr + json.stdout + json.stderr, secret)
      })
  )

  it.effect("sends a failed fetch's span without the text of what it was given", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      const ran = yield* xrio([
        "fetch",
        "https://example.com/",
        ...noBrowser,
        "--otlp-endpoint",
        collector.endpoint,
        "--action",
        `{bad ${named}`
      ])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      // The fetch's span reached the collector, and the refusal, cut, went to standard error.
      assert.include(exportedAt(collector.received, "/v1/traces"), "xrio.fetch")
      assert.include(ran.stderr, "--action {bad https://shop.example/p")
      // Nothing the collector receives holds the refused text at all, not even what both cuts would leave of it.
      for (const sent of collector.received) {
        for (const part of [...secrets, "{bad", "shop.example"]) assert.notInclude(JSON.stringify(sent), part)
      }
    }).pipe(Effect.scoped))

  it.effect("names an action it cannot read without a URL's query or user info", () =>
    Effect.gen(function*() {
      const ran = yield* xrio([
        "fetch",
        "https://example.com/",
        ...noBrowser,
        "--action",
        "{bad https://reader:PASSWORD7740@shop.example/p?token=QUERY8812"
      ])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, "--action {bad https://shop.example/p")
      assert.notInclude(ran.stderr, "QUERY8812")
      assert.notInclude(ran.stderr, "PASSWORD7740")
      // In a raw form a URL parser takes and never writes, with a tab after its colon.
      const raw = yield* xrio([
        "fetch",
        "https://example.com/",
        ...noBrowser,
        "--action",
        "{bad https:\t//reader:PASSWORD7740@shop.example/p?token=QUERY8812"
      ])
      assert.notInclude(raw.stderr, "QUERY8812")
      assert.notInclude(raw.stderr, "PASSWORD7740")
      // An action is no selector, so a relative URL's fragment goes from any `#`.
      const relative = yield* xrio([
        "fetch",
        "https://example.com/",
        ...noBrowser,
        "--action",
        "page.html#FRAGMENT5521"
      ])
      assert.include(relative.stderr, "--action page.html")
      assert.notInclude(relative.stderr, "FRAGMENT5521")
    }))

  it.effect("names an --allow entry it cannot read by its place, without any of its text", () =>
    Effect.gen(function*() {
      for (const entry of ["https://reader:PASSWORD7740@shop.example/p?token=QUERY8812", "page.html#FRAGMENT5521"]) {
        const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser, "--allow", entry])
        assert.strictEqual(ran.code, exitCodes.invalid_request)
        assert.include(ran.stderr, "--allow cannot be used: its entry 1 is not a host name")
        for (const secret of ["QUERY8812", "PASSWORD7740", "reader", "FRAGMENT5521"]) {
          assert.notInclude(ran.stderr, secret)
        }
      }
    }))
})

describe("xrio fetch's telemetry", () => {
  it.effect("sends its traces to the collector --otlp-endpoint or XRIO_OTLP_ENDPOINT names", () =>
    Effect.gen(function*() {
      const flagged = yield* makeCollector()
      yield* xrio(["fetch", "not-a-url", ...noBrowser, "--otlp-endpoint", flagged.endpoint])
      assert.include(exportedAt(flagged.received, "/v1/traces"), "xrio.fetch")
      const variable = yield* makeCollector()
      yield* xrio(["fetch", "not-a-url", ...noBrowser], { env: { XRIO_OTLP_ENDPOINT: variable.endpoint } })
      assert.include(exportedAt(variable.received, "/v1/traces"), "xrio.fetch")
    }).pipe(Effect.scoped))

  it.effect("sends nothing to a collector that only OpenTelemetry's own variables name", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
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

  it.effect("sends the headers XRIO_OTLP_HEADERS gives to a collector that refuses a request without them", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector({
        requires: { name: "authorization", value: "Bearer COLLECTORSECRET7319" }
      })
      const fetch = ["fetch", "not-a-url", ...noBrowser, "--otlp-endpoint", collector.endpoint]
      yield* xrio(fetch)
      assert.deepStrictEqual(collector.received, [])
      assert.isNotEmpty(collector.refused)
      const ran = yield* xrio(fetch, {
        env: { XRIO_OTLP_HEADERS: "Authorization=Bearer%20COLLECTORSECRET7319, X-Scope-OrgID = team-1" }
      })
      assert.include(exportedAt(collector.received, "/v1/traces"), "xrio.fetch")
      assert.notInclude(ran.stdout + ran.stderr, "COLLECTORSECRET7319")
    }).pipe(Effect.scoped))

  it.effect("takes the collector's headers from the environment only, never from the command line", () =>
    Effect.gen(function*() {
      const ran = yield* xrio([
        "fetch",
        "https://example.com/",
        ...noBrowser,
        "--otlp-headers",
        "Authorization=Bearer%20COLLECTORSECRET7319"
      ])
      assert.strictEqual(ran.code, usageError)
    }))

  it.effect("refuses headers it cannot read before starting, without showing them", () =>
    Effect.gen(function*() {
      const collector = yield* makeCollector()
      for (
        const [headers, reason] of [
          ["Authorization Bearer COLLECTORSECRET7319", "header 1 has no \"=\""],
          [
            "X-Team=1,Bad Name=COLLECTORSECRET7319",
            nameRefused(2)
          ],
          [
            "Authorization=COLLECTORSECRET7319,Upgrade=websocket",
            nameRefused(2)
          ],
          ["Authorization=COLLECTORSECRET7319%0A", "header 1's value has a character no header may hold"],
          ["Authorization=COLLECTORSECRET7319%ZZ", "header 1's value is not percent-encoded as it must be"]
        ] as const
      ) {
        const ran = yield* xrio(
          ["fetch", "https://example.com/", "--otlp-endpoint", collector.endpoint, ...noBrowser],
          {
            env: { XRIO_OTLP_HEADERS: headers }
          }
        )
        assert.strictEqual(ran.code, usageError, headers)
        assert.include(ran.stderr, `XRIO_OTLP_HEADERS cannot be used: ${reason}`)
        assert.notInclude(ran.stdout + ran.stderr, "COLLECTORSECRET7319")
      }
      assert.deepStrictEqual(collector.received, [])
      // Without a collector too, as every setting is checked, and by xrio config show.
      for (const args of [["fetch", "https://example.com/", ...noBrowser], ["config", "show"]]) {
        const unsent = yield* xrio(args, { env: { XRIO_OTLP_HEADERS: "COLLECTORSECRET7319" } })
        assert.strictEqual(unsent.code, usageError)
        assert.include(unsent.stderr, "XRIO_OTLP_HEADERS cannot be used: header 1 has no \"=\"")
        assert.notInclude(unsent.stdout + unsent.stderr, "COLLECTORSECRET7319")
      }
    }).pipe(Effect.scoped))

  it.effect("takes a number of Sites for the metrics from 0 to 10,000, and refuses any other", () =>
    Effect.gen(function*() {
      for (const sites of ["-1", "10001", "2.5"]) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--metric-sites", sites, ...noBrowser])
        assert.strictEqual(ran.code, usageError, sites)
      }
      const variable = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
        env: { XRIO_METRIC_SITES: "-1" }
      })
      assert.strictEqual(variable.code, usageError)
      // A number it takes lets the command go on to the request, which it refuses, since
      // `not-a-url` is not a URL; a usage error has the same exit code, so the message tells them apart.
      const refusedAsNoUrl = /^xrio: invalid_request: Expected an absolute URL/
      for (const sites of ["0", "10000"]) {
        const flagged = yield* xrio(["fetch", "not-a-url", "--metric-sites", sites, ...noBrowser])
        assert.match(flagged.stderr, refusedAsNoUrl, `--metric-sites ${sites}`)
        const fromVariable = yield* xrio(["fetch", "not-a-url", ...noBrowser], { env: { XRIO_METRIC_SITES: sites } })
        assert.match(fromVariable.stderr, refusedAsNoUrl, `XRIO_METRIC_SITES=${sites}`)
      }
    }))

  it.effect("refuses a collector that is not an http or https URL without credentials, a query or a fragment", () =>
    Effect.gen(function*() {
      for (
        const endpoint of [
          "grpc://127.0.0.1:4317",
          "http://user:secret@127.0.0.1:4318",
          "https://collector.example.test/otlp?tenant=blue",
          "https://collector.example.test/otlp#blue"
        ]
      ) {
        const ran = yield* xrio(["fetch", "https://example.com/", "--otlp-endpoint", endpoint, ...noBrowser])
        assert.strictEqual(ran.code, usageError, endpoint)
      }
      // From the variable too, and with a message that says why, before anything is fetched.
      for (
        const endpoint of [
          "https://collector.example.test/otlp?tenant=blue",
          "https://collector.example.test/otlp#blue"
        ]
      ) {
        const ran = yield* xrio(["fetch", "https://example.com/", ...noBrowser], {
          env: { XRIO_OTLP_ENDPOINT: endpoint }
        })
        assert.strictEqual(ran.code, usageError, endpoint)
        assert.include(ran.stderr, "Expected a URL without a query or fragment", endpoint)
      }
    }))
})

describe("exit codes", () => {
  it("tells every type of error apart, from success and from an Engine that cannot start", () => {
    const codes = Object.values(exitCodes)
    assert.strictEqual(
      new Set([...codes, engineUnavailable, engineRunning, engineNotRunning, 0]).size,
      codes.length + 4
    )
    assert.strictEqual(usageError, exitCodes.invalid_request)
  })

  it("keeps each code's number, which scripts test for, and gives 11 to no error type", () => {
    assert.deepStrictEqual(exitCodes, {
      internal: 1,
      invalid_request: 2,
      unauthorized: 4,
      forbidden_target: 5,
      not_found: 6,
      rate_limited: 7,
      blocked: 8,
      navigation_failed: 9,
      timeout: 10,
      action_failed: 12,
      engine_outdated: 15
    })
    // The codes of no error type: none takes 11 either.
    assert.deepStrictEqual(
      { usageError, engineUnavailable, notUpdated, engineRunning, engineNotRunning },
      { usageError: 2, engineUnavailable: 3, notUpdated: 1, engineRunning: 13, engineNotRunning: 14 }
    )
  })
})

describe("the wizard's flag", () => {
  it.effect("refuses a value given to --wizard, for every command, before the wizard replays it as an operand", () =>
    Effect.gen(function*() {
      // Nothing answers at the URL, so nothing is sent: a refusal with code 2 came first.
      const engine = { url: `http://127.0.0.1:${unusedPort}`, key: Redacted.value(makeEngineKey()) }
      for (
        const args of [
          // Effect takes a Boolean's word after the flag as its value, and the wizard replays it as a URL to fetch,
          // or as a word of a query.
          ["fetch", "--wizard", "true", "https://a.test/"],
          ["fetch", "https://a.test/", "--wizard", "no"],
          ["search", "--wizard", "yes", "rivers"],
          ["--wizard", "1", "search", "rivers"],
          // After `=`, Effect starts the wizard for a Boolean's word, `false` included, and refuses any other value
          // itself, quoting it: refused here first, with nothing quoted.
          ["fetch", "https://a.test/", "--wizard=false"],
          ["search", "rivers", "--wizard=QUERYSECRET5521"]
        ]
      ) {
        const ran = yield* xrio(args, { engine, terminal: quietTerminal })
        assert.strictEqual(ran.code, usageError, args.join(" "))
        assert.strictEqual(ran.stdout, "", args.join(" "))
        assert.include(ran.stderr, "--wizard takes no value", args.join(" "))
        assert.notInclude(ran.stderr, "Command wizard", args.join(" "))
        assert.notInclude(ran.stderr, "QUERYSECRET5521", args.join(" "))
      }
      // A word that is no Boolean's is the command's own, and the wizard starts; but for a command whose values are
      // withheld, whose wizard takes no other word than the command's name, which refuses it instead.
      const fetching = yield* xrio(["fetch", "--wizard", "https://a.test/"], { engine, terminal: quietTerminal })
      assert.include(fetching.stderr, "Command wizard")
      assert.notInclude(fetching.stderr, "--wizard takes no value")
      const searching = yield* xrio(["search", "--wizard", "rivers"], { engine, terminal: quietTerminal })
      assert.strictEqual(searching.code, usageError, searching.stderr)
      assert.include(searching.stderr, "takes no other word than the command's name")
      assert.notInclude(searching.stderr, "--wizard takes no value")
      // After `--`, which ends the flags, an argument is the command's own: `--wizard=x` a word of the query, the case
      // that holds the reading to the arguments before `--`; and a Boolean's word no value of a `--wizard` before it,
      // which starts the wizard.
      const operand = yield* xrio(["search", "--", "--wizard=x"], { engine, terminal: quietTerminal })
      assert.strictEqual(operand.code, engineUnavailable, operand.stderr)
      assert.notInclude(operand.stderr, "--wizard takes no value")
      const after = yield* xrio(["fetch", "--wizard", "--", "yes"], { engine, terminal: quietTerminal })
      assert.include(after.stderr, "Command wizard", after.stderr)
      assert.notInclude(after.stderr, "--wizard takes no value")
    }))

  it.effect("takes as --wizard's value, of fifteen words, those Effect's parser takes as a Boolean flag's", () =>
    Effect.gen(function*() {
      // Effect refuses a value given to `--no-wizard`, as an argument of its own only when it takes the word as a
      // Boolean's: so its refusal says which words it takes, should a later version take others.
      for (
        const word of ["true", "yes", "on", "1", "y", "false", "no", "off", "0", "n", "TRUE", "Yes", "t", "2", "maybe"]
      ) {
        const ran = yield* xrio(["--no-wizard", word, "config", "show"], { terminal: quietTerminal })
        assert.strictEqual(
          givesWizardValue(["--wizard", word]),
          ran.stderr.includes("Invalid value for flag --wizard"),
          `${word}: ${ran.stderr}`
        )
      }
    }))
})

describe("the subcommands xrio loads", () => {
  const every = subcommandsFor([])

  it("loads the command a command line names first alone, and every command for help, the version, the wizard or completions", () => {
    assert.deepStrictEqual(subcommandsFor(["search", "rivers"]), ["search"])
    assert.deepStrictEqual(subcommandsFor(["mcp"]), ["mcp"])
    assert.deepStrictEqual(subcommandsFor(["config", "show", "--", "--help"]), ["config"])
    assert.includeMembers([...every], ["fetch", "search", "serve", "mcp", "config", "skill"])
    for (
      const args of [
        [],
        ["--version"],
        ["search", "--help"],
        ["search", "-h"],
        ["search", "rivers", "-v"],
        ["map", "--wizard"],
        ["fetch", "--completions", "bash"],
        ["--log-level", "debug", "search", "rivers"],
        ["serch", "rivers"]
      ]
    ) {
      assert.deepStrictEqual(subcommandsFor(args), every, args.join(" "))
    }
  })

  it.effect("answers a command line that names its command first as it does with every command loaded", () =>
    Effect.gen(function*() {
      // Each refused before any Engine is reached, so that what the parser says of it is the whole answer.
      for (
        const args of [
          ["search"],
          ["search", "--limit", "many", "rivers"],
          ["search", "--backend", "altavista", "rivers"],
          ["search", "--limt", "2", "rivers"],
          ["fetch", "--screenshot-area", "everything", "https://example.com/"],
          ["fetch", "--formt", "markdown", "https://example.com/"],
          ["map", "https://example.com/", "https://example.org/"],
          ["crawl", "--include", "/a/**", "https://example.com/", "extra"],
          ["config", "shwo"],
          ["job", "reed"],
          ["status", "now"],
          ["browser", "instal"],
          ["skill", "--bogus"]
        ]
      ) {
        const loaded = yield* xrio(args)
        const all = yield* xrio(args, { allSubcommands: true })
        assert.deepStrictEqual(loaded, all, args.join(" "))
        assert.notStrictEqual(loaded.code, 0, args.join(" "))
      }
    }))
})
