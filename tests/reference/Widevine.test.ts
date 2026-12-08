// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page, Targets } from "@xrio-dev/driver"
import { Duration, Effect, FileSystem } from "effect"
import { dirname, join } from "node:path"
import { windowsSession } from "../persona/Sessions.ts"
import { screen, start } from "./Browsers.ts"
import { fieldTrialSwitches } from "./FieldTrials.ts"
import { type Answers, queryNames, serve, widevine } from "./KeySystems.ts"
import { checkIsolated, executable, ReferenceSetupError } from "./Setup.ts"

/** How the key systems page is loaded and its answers read. */
type AnswersOf = Effect.Success<ReturnType<typeof serve>>["answersOf"]

/** A Session presenting the machine, or one with a Windows Persona, for the running browser's version. */
const sessions = {
  machine: (): BrowserContext.MachineSessionSettings => ({}),
  windows: windowsSession
}

/** A browser's version, as `Browser.getVersion` names its product, without the name. */
const versionOf = (product: string) => product.replace(/^[^/]*\//, "")

/**
 * What the key systems page was answered in a Session of Xrio Browser,
 * launched as the Engine launches it, given `widevineModule` where there is
 * one, in a Session `session` makes, whose targets the driver follows as the
 * Engine does; with the browser's version.
 */
const readXrio = Effect.fn("Widevine.readXrio")(function*(
  answersOf: AnswersOf,
  url: string,
  widevineModule: string | undefined,
  session: keyof typeof sessions
) {
  const browser = yield* Browser.launch({
    executablePath: yield* executable("XRIO_BROWSER_PATH", "a build of Xrio Browser"),
    headless: true,
    screen,
    webRtcPolicy: "disable_non_proxied_udp",
    environment: Browser.environmentFrom(process.env),
    ...(widevineModule === undefined ? {} : { widevineModule })
  })
  const version = versionOf(browser.version.product)
  const browserContext = yield* BrowserContext.make(browser.connection, { session: sessions[session](version) })
  yield* (yield* Targets.make(browser.connection)).follow(browserContext)
  const page = yield* Page.open(browserContext)
  return { version, answers: yield* answersOf(Page.navigate(page, url, { maxWait: Duration.seconds(30) })) }
}, Effect.scoped)

/**
 * What the key systems page was answered in Chrome for Testing of the same
 * version, which carries Google's module beside it as Google Chrome installs
 * it: headful on an X server of its own, as a person runs Chrome, with
 * Chromium's feature defaults and the field-trial state the harness gives the
 * reference (`FieldTrials.ts`), its page opened by its address alone; with
 * its version.
 */
const readReference = Effect.fn("Widevine.readReference")(function*(answersOf: AnswersOf, url: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-widevine-" })
  const userDataDir = `${directory}/user-data`
  yield* fileSystem.makeDirectory(userDataDir)
  const inherited = Browser.environmentFrom(process.env)
  const display = yield* Browser.virtualDisplay(screen, directory, inherited)
  const { connection, version } = yield* start(
    yield* executable("XRIO_REFERENCE_PATH", "Chrome for Testing of the same version"),
    [
      ...display.switches,
      "--remote-debugging-pipe",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-field-trial-config",
      ...fieldTrialSwitches,
      `--window-size=${screen.width},${screen.height}`,
      "about:blank"
    ],
    { ...inherited, ...display.environment }
  )
  return { version, answers: yield* answersOf(connection.send("Target.createTarget", { url, newWindow: true })) }
}, Effect.scoped)

/**
 * Copies Google's module from beside Chrome for Testing, as it is, into a
 * folder of the test's own, runs `use` with the folder of the copy, and
 * removes the copy by its path however `use` ends, then fails unless it is
 * gone, so that the module never stays on the machine past the test, and is
 * never anywhere but on it. A run killed before its cleanup leaves the copy
 * in `/tmp`, under a prefix of its own, until the next CI job's
 * `cleanup-tmp.sh` removes it. `xrio browser widevine copy` cannot make it
 * here: it takes a module only where every folder above it is this user's
 * or the system's, and in `isolated.sh`'s user namespace the system's
 * folders are no one's.
 */
const withCopiedModule = Effect.fn("Widevine.withCopiedModule")(function*<A, E, R>(
  use: (module: string) => Effect.Effect<A, E, R>
) {
  const fileSystem = yield* FileSystem.FileSystem
  const reference = yield* executable("XRIO_REFERENCE_PATH", "Chrome for Testing of the same version")
  const copies = yield* fileSystem.makeTempDirectory({ prefix: "xrio-widevine-reference-" })
  const removed = fileSystem.remove(copies, { recursive: true }).pipe(
    Effect.andThen(fileSystem.exists(copies)),
    Effect.flatMap((left) =>
      left ? Effect.die("the copy of the module is still there once the test ends") : Effect.void
    ),
    Effect.orDie
  )
  return yield* Effect.gen(function*() {
    const module = `${copies}/WidevineCdm`
    yield* fileSystem.copy(join(dirname(reference), "WidevineCdm"), module).pipe(
      Effect.mapError((error) =>
        new ReferenceSetupError({ message: `Chrome for Testing's Widevine module cannot be copied: ${error.message}` })
      )
    )
    return yield* use(module)
  }).pipe(Effect.ensuring(removed))
})

/**
 * Fails unless each of Xrio Browser's launches is the reference's version:
 * answers of two versions compare nothing.
 */
const sameVersion = (xrio: ReadonlyArray<string>, reference: string) => {
  const other = xrio.find((version) => version !== reference)
  return other === undefined ? Effect.void : Effect.fail(
    new ReferenceSetupError({
      message:
        `Xrio Browser is version ${other} and Chrome for Testing ${reference}: the case compares only browsers ` +
        "of the same version"
    })
  )
}

/** Each of the page's answers in a browser with no Widevine, Clear Key's as `clearKey` gives it. */
const withoutWidevine = (clearKey: string): Answers => ({
  keySystems: Object.fromEntries(
    queryNames.keySystems.map((query) => [query, query === "org.w3.clearkey" ? clearKey : "NotSupportedError"])
  ),
  mediaKeys: { create: "NotSupportedError", "persistent-license session": "NotSupportedError" },
  decodingInfo: Object.fromEntries(
    queryNames.decodingInfo.map((robustness) => [
      robustness,
      { supported: false, smooth: false, powerEfficient: false, keySystemAccess: null }
    ])
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Widevine", (it) => {
  it.effect(
    "a Session presenting the machine and one with a Windows Persona, given the module, answer a page's Encrypted " +
      "Media Extensions as Chrome for Testing does",
    () =>
      Effect.gen(function*() {
        yield* checkIsolated()
        const { answersOf, url } = yield* serve()
        const reference = yield* readReference(answersOf, url)
        // Chrome for Testing has the module, and its module makes a license
        // request, so the comparison compares Widevine at work, not refusals.
        assert.strictEqual(reference.answers.mediaKeys["create"], "created", `Chrome for Testing has no ${widevine}`)
        assert.strictEqual(reference.answers.mediaKeys["temporary session"], "license-request with bytes")
        const xrio = yield* withCopiedModule((module) =>
          Effect.all({
            machine: readXrio(answersOf, url, module, "machine"),
            windows: readXrio(answersOf, url, module, "windows")
          }, { concurrency: 1 })
        )
        yield* sameVersion([xrio.machine.version, xrio.windows.version], reference.version)
        assert.deepStrictEqual(xrio.machine.answers, reference.answers)
        assert.deepStrictEqual(xrio.windows.answers, reference.answers)
      })
  )

  it.effect("a Session with no module answers that Widevine is unavailable, and claims nothing of it", () =>
    Effect.gen(function*() {
      yield* checkIsolated()
      const { answersOf, url } = yield* serve()
      const { answers } = yield* readXrio(answersOf, url, undefined, "machine")
      const clearKey = answers.keySystems["org.w3.clearkey"] ?? ""
      assert.match(clearKey, /^granted /, "the page's queries ran")
      assert.deepStrictEqual(answers, withoutWidevine(clearKey))
    }))
})
