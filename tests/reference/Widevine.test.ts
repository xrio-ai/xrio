// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page, Targets } from "@xrio-dev/driver"
import { Duration, Effect, FileSystem, Option } from "effect"
import { dirname, join } from "node:path"
import * as WidevineCopy from "../../apps/xrio/src/WidevineCopy.ts"
import { notSupplied } from "../../apps/xrio/src/WidevineFolder.ts"
import { windowsSession } from "../persona/Sessions.ts"
import { start } from "./Browsers.ts"
import { fieldTrialSwitches } from "./FieldTrials.ts"
import { type Answers, serve, widevine } from "./KeySystems.ts"
import { checkIsolated, executable, ReferenceSetupError } from "./Setup.ts"

/** The screen every browser has, as the Engine gives Xrio Browser's. */
const screen = { width: 1920, height: 1080 }

/** How the key systems page is loaded and its answers read. */
type AnswersOf = Effect.Success<ReturnType<typeof serve>>["answersOf"]

/** A Session presenting the machine, or one with a Windows Persona, for the running browser's version. */
const sessions = {
  machine: (): BrowserContext.MachineSessionSettings => ({}),
  windows: windowsSession
}

/**
 * What the key systems page was answered in a Session of Xrio Browser,
 * launched as the Engine launches it, given `widevineModule` where there is
 * one, in a Session `session` makes, whose targets the driver follows as the
 * Engine does.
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
  const version = browser.version.product.replace(/^[^/]*\//, "")
  const browserContext = yield* BrowserContext.make(browser.connection, { session: sessions[session](version) })
  yield* (yield* Targets.make(browser.connection)).follow(browserContext)
  const page = yield* Page.open(browserContext)
  return yield* answersOf(Page.navigate(page, url, { maxWait: Duration.seconds(30) }))
}, Effect.scoped)

/**
 * What the key systems page was answered in Chrome for Testing of the same
 * version, which carries Google's module beside it as Google Chrome installs
 * it: headful on an X server of its own, as a person runs Chrome, with
 * Chromium's feature defaults and the field-trial state the harness gives the
 * reference (`FieldTrials.ts`), its page opened by its address alone.
 */
const readReference = Effect.fn("Widevine.readReference")(function*(answersOf: AnswersOf, url: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-reference-widevine-" })
  const userDataDir = `${directory}/user-data`
  yield* fileSystem.makeDirectory(userDataDir)
  const inherited = Browser.environmentFrom(process.env)
  const display = yield* Browser.virtualDisplay(screen, directory, inherited)
  const { connection } = yield* start(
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
  return yield* answersOf(connection.send("Target.createTarget", { url, newWindow: true }))
}, Effect.scoped)

/**
 * Copies Google's module from beside Chrome for Testing into a new
 * Widevine folder, as `xrio browser widevine copy --from` copies one, runs
 * `use` with the folder of the copy, and removes both copies by the path of
 * the folder that holds them however `use` ends, so that the module never
 * stays on the machine past the test, and is never anywhere but on it.
 */
const withCopiedModule = <A, E, R>(use: (module: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const reference = yield* executable("XRIO_REFERENCE_PATH", "Chrome for Testing of the same version")
    const copies = yield* fileSystem.makeTempDirectory({ prefix: "xrio-reference-widevine-module-" })
    const removed = fileSystem.remove(copies, { recursive: true }).pipe(Effect.orDie)
    const result = yield* Effect.gen(function*() {
      // The copy takes only a folder of this user's or the system's, and in
      // `isolated.sh`'s user namespace the system's files are no one's: the
      // module is copied as it is, first, into a folder of the test's own.
      const source = `${copies}/chrome/WidevineCdm`
      yield* fileSystem.copy(join(dirname(reference), "WidevineCdm"), source)
      const copied = yield* WidevineCopy.copy(`${copies}/widevine`, Option.some(source), {
        installed: source,
        updated: Effect.fail(notSupplied("The harness copies from Chrome for Testing alone"))
      }).pipe(
        Effect.mapError((error) =>
          new ReferenceSetupError({
            message: `Chrome for Testing's Widevine module cannot be copied: ${error.message}`
          })
        )
      )
      return yield* use(copied.folder)
    }).pipe(Effect.ensuring(removed))
    assert.isFalse(yield* fileSystem.exists(copies), "the copies of the module are gone once the test ends")
    return result
  })

/** Each of a Session's answers without a module, as a browser with no Widevine gives them. */
const withoutWidevine = (answers: Answers): Answers => ({
  keySystems: Object.fromEntries(
    Object.entries(answers.keySystems).map(([query, answer]) => [
      query,
      query === "org.w3.clearkey" ? answer : "NotSupportedError"
    ])
  ),
  mediaKeys: { create: "NotSupportedError" },
  decodingInfo: Object.fromEntries(
    Object.keys(answers.decodingInfo).map((robustness) => [
      robustness,
      { supported: false, smooth: false, powerEfficient: false, keySystemAccess: false }
    ])
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("Widevine", (it) => {
  it.effect(
    "a Session given the module answers a page's Encrypted Media Extensions as Chrome for Testing does, whatever its Persona",
    () =>
      Effect.gen(function*() {
        yield* checkIsolated()
        const { answersOf, url } = yield* serve()
        const reference = yield* readReference(answersOf, url)
        // Chrome for Testing has the module, so the comparison compares Widevine, not two refusals.
        assert.strictEqual(reference.mediaKeys.create, "created", `Chrome for Testing has no ${widevine}`)
        const xrio = yield* withCopiedModule((module) =>
          Effect.all({
            machine: readXrio(answersOf, url, module, "machine"),
            windows: readXrio(answersOf, url, module, "windows")
          }, { concurrency: 1 })
        )
        assert.deepStrictEqual(xrio.machine, reference)
        assert.deepStrictEqual(xrio.windows, reference)
      })
  )

  it.effect("a Session with no module answers that Widevine is unavailable, and claims nothing of it", () =>
    Effect.gen(function*() {
      yield* checkIsolated()
      const { answersOf, url } = yield* serve()
      const answers = yield* readXrio(answersOf, url, undefined, "machine")
      assert.match(answers.keySystems["org.w3.clearkey"] ?? "", /^granted /, "the page's queries ran")
      assert.deepStrictEqual(answers, withoutWidevine(answers))
    }))
})
