// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import {
  Browser,
  BrowserContext,
  BrowserMemory,
  CallerText,
  CdpConnectionClosed,
  type CdpError,
  type Connection,
  Humanize,
  Page,
  Scopes,
  Targets,
  Timezones
} from "@xrio-ai/driver"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Option,
  Schema,
  Scope,
  Semaphore
} from "effect"
import { randomBytes } from "node:crypto"
import { availableParallelism, totalmem } from "node:os"
import { type CountryCode, type PersonaId, type PersonaOs } from "xrio-contract"
import * as BrowserHealth from "./BrowserHealth.ts"
import { countryCodeOf } from "./Country.ts"
import { defaultDirectExitIpMaxAgeMs } from "./EngineSettings.ts"
import * as ExitIp from "./ExitIp.ts"
import { type Location, LocationDatabase } from "./LocationDatabase.ts"
import * as Monotonic from "./Monotonic.ts"
import {
  buildIdentifierOf,
  buildLibrary,
  buildLibraryFolder,
  type BuildReads,
  isXrioBrowser,
  knowsCommand,
  presentsPersonasOn
} from "./PersonaBuilds.ts"
import * as PersonaLibrary from "./PersonaLibrary.ts"
import {
  drawDevice,
  type DrawnDevice,
  type Host,
  machineWarning,
  memoryBucket,
  personaOf,
  PersonaUnavailable,
  sessionDevices
} from "./PersonaSelection.ts"
import * as ProcessMemory from "./ProcessMemory.ts"
import { checkRoute, InvalidProxySource, Relay, type RelayPort, type RelayUnavailable, type Route } from "./Relay.ts"
import { exitLanguages, windowsLocale } from "./SessionLanguages.ts"
import * as Stopwatch from "./Stopwatch.ts"
import * as Telemetry from "./Telemetry.ts"
import * as UrlNaming from "./UrlNaming.ts"

export {
  buildIdentifierOf,
  buildLibrary,
  buildLibraryFolder,
  type BuildReads,
  builtAs,
  carriesBuildFile,
  isXrioBrowser,
  libraryIn,
  libraryReasonForInstaller,
  OwnLibraryFolder,
  personaLibraryVersion,
  presentsPersonasOn,
  resolvedBySystem,
  runnableBuilds
} from "./PersonaBuilds.ts"

/**
 * A Proxy Source: one proxy, of any kind, whose user name
 * chooses a sticky session with `-session-` and, if the proxy can, the
 * country with `-country-` and a two-letter code. Each Session
 * gets the proxy with a `-session-` value of its own, and so an Exit IP of
 * its own, and the country it asks for; one that asks for none keeps the
 * proxy's own.
 */
export interface ProxySource {
  /**
   * Such as `http://user-country-us-session-a1b2c3:password@proxy.example:8000`,
   * or a `socks5:` URL of the same form.
   */
  readonly url: string
}

/** How to build the Session Pool. */
export interface SessionPoolOptions {
  /**
   * The browser Sessions run in, launched headless, and with windows for
   * headed Sessions (see `FreshOptions.headed`). Its WebRTC policy is
   * Chrome's against non-proxied UDP: every Session goes through the Relay,
   * Direct ones included, so WebRTC never goes around it.
   */
  readonly browser: Omit<Browser.LaunchOptions, "webRtcPolicy" | "headless">
  /** Where Sessions leave from; Direct, from this machine's own address, without one. */
  readonly proxySource?: ProxySource
  /** The IP echo endpoint; the default one if not given. */
  readonly echoEndpoint?: string
  /**
   * How long, in milliseconds, a Direct Session reuses the Exit IP the last
   * Direct check learned, instead of checking its own, as
   * `EngineSettings.DirectExitIpMaxAgeMs` says: an hour
   * (`defaultDirectExitIpMaxAgeMs`) if not given, and 0 for none. Sessions
   * through a Proxy Source each check their own exit whatever it is.
   */
  readonly directExitIpMaxAgeMs?: number
  /**
   * When a browser is replaced; each limit left out takes its default, as
   * `BrowserHealth.BrowserLimits` gives it.
   */
  readonly browserLimits?: BrowserHealth.BrowserLimitsSettings
  /**
   * How each browser starts: `Browser.launch` if not given. Another is for
   * tests that run the pool on a stand-in browser, whose answers they
   * control, as a real browser's cannot be.
   */
  readonly launch?: typeof Browser.launch
  /**
   * How the build's own files beside the browser are read as it starts, its
   * build's identifier (`buildIdentifierOf`) and its Persona library
   * (`buildLibrary`), each where not given. Another is for tests of a read
   * that never answers, as one of a share that stalls, which no file the
   * tests make can be.
   */
  readonly buildReads?: BuildReads
  /**
   * How the memory of a browser's processes is read for `maxMemoryMiB`: the
   * system's own way if not given (`ProcessMemory.reader`). Another is for
   * tests of a reader that cannot be made, which no system the tests run on
   * gives.
   */
  readonly memory?: Effect.Effect<BrowserMemory.Reader, ProcessMemory.MemoryUnreadable, FileSystem.FileSystem>
  /**
   * What the machine running the browser can back, which Personas are drawn
   * for: `Machine` if not given. Another is for tests that need a machine no
   * device fits, which the machine they run on is not.
   */
  readonly host?: Host
}

/** What a Fresh Session must be. */
export interface FreshOptions {
  /**
   * The country its Exit IP should be in: an exit found in another is
   * replaced while the check's time lasts (see `fresh`). With a Persona,
   * the checks present its languages; the Session's own timezone and
   * languages follow the Exit IP.
   */
  readonly country?: CountryCode
  /**
   * The operating system it presents. Without one, Windows where Sessions
   * present Personas, and otherwise the machine's own.
   */
  readonly os?: PersonaOs
  /**
   * How long checking its Exit IP may take, on all the exits it tries
   * together; 20 seconds if not given. Counted on the monotonic clock, so
   * that a step of the wall clock moves it neither way. Past it, the Session
   * goes on with the exit it keeps, and that exit's Exit IP if its check
   * learned one, without waiting for the browser to make or close what a
   * check given up on asked for (see `BrowserContext.make` and `Page.open`).
   */
  readonly checkMaxWait?: Duration.Input
  /**
   * Whether it runs in the headed browser, with windows, rather than the
   * headless one: for `headed` Mode. On Linux, that browser runs on an X
   * server of its own (`Browser.virtualDisplay`); elsewhere its windows open
   * on the user's screen.
   */
  readonly headed?: boolean
  /**
   * Given what the Session uses as soon as it begins preparing, before its
   * first route opens, so that the caller counts it even when preparing it
   * fails or is stopped, as after its route has carried the check of its
   * Exit IP.
   */
  readonly countUsage?: (usage: SessionUsage) => Effect.Effect<void>
  /**
   * Whether its pages' dialogs wait before their answers, as a person reads
   * one, the request's `humanize`: as `Humanize.dialogWaits` says, for the
   * Session's pages and pop-ups together, in the order the browser opened
   * them. Without it, each is answered at once.
   */
  readonly humanize?: boolean
  /**
   * Whether the dialogs of its pop-ups are left to another DevTools client to
   * answer, as the raw CDP endpoint's client answers them, rather than
   * answered as `humanize` says: a dialog answered first by the Session would
   * leave the client none to answer. A page `Session.openPage` opens still
   * answers its own.
   */
  readonly leavesDialogs?: boolean
}

/** What a Session has used so far, which a Fetch's cost counts. */
export interface SessionUsage {
  /**
   * The bytes sent and received through the Session's route so far, the check
   * of its Exit IP included, and through the routes it closed while it chose
   * its exit, as `RelayPort.transferred` counts them.
   */
  readonly transferred: Effect.Effect<number>
  /**
   * The Session's browser time: how long, in milliseconds, it has held a
   * place in the browser, from when it began preparing, the checks of its
   * exits included, until it closed, or until now while it is open. A wait
   * for the browser to start is not counted, since every Session the browser
   * runs shares its start. Measured on the monotonic clock, so that a change
   * to the system's clock leaves it as it was.
   */
  readonly browserMs: Effect.Effect<number>
}

/**
 * What a browser check found, as `lastBrowserCheck` gives it: `answered`
 * when the browser and its network service answered, and its memory, when
 * read, was within its limit; `grown` past that limit, so that the browser
 * takes no new Sessions; `unanswered` when the browser did not answer, and
 * `networkServiceUnanswered` when its network service did not, either way
 * replaced at once; and `disconnected` once its connection had closed.
 */
export type BrowserCheckResult = "answered" | "grown" | "unanswered" | "networkServiceUnanswered" | "disconnected"

/** The last check of a browser the pool started (`lastBrowserCheck`). */
export interface BrowserCheck {
  /** When it ended, in milliseconds since the epoch. */
  readonly at: number
  /** Whether it checked the headed browser, not the headless one. */
  readonly headed: boolean
  readonly result: BrowserCheckResult
}

/**
 * What a Session's browser answered when its network service was asked
 * again (`Session.checkNetworkService`): `Unanswered` with why, the
 * browser replaced, when it did not answer, or had been replaced for not
 * answering already.
 */
export type NetworkServiceCheck =
  | { readonly _tag: "Answered" }
  | { readonly _tag: "Unanswered"; readonly reason: string }

/** A Session, ready for its pages, with what it has used. */
export interface Session extends SessionUsage {
  /** The Session's own name, which is also the `-session-` value in its proxy's user name. */
  readonly id: string
  /** The operating system it presents: its Persona's, or the machine's own when it presents the machine. */
  readonly os: PersonaOs
  /** The library ID of the device its Persona was drawn from; undefined when it presents the machine. */
  readonly personaId: PersonaId | undefined
  /** Where the Session's pages live. */
  readonly browserContext: BrowserContext.BrowserContext
  /**
   * Whether its browser is Xrio Browser, asked of each browser the pool
   * starts: only Xrio Browser's Sessions arrive from a referrer as a link on
   * the referring page does.
   */
  readonly xrioBrowser: boolean
  /**
   * Whether its browser is an Xrio Browser that knows `Xrio.navigateThrough`,
   * which an earlier build does not (`knowsNavigateThrough`), asked of each
   * browser the pool starts, so that the Engine arrives through a page the
   * browser answers itself only in a Session whose own browser can.
   */
  readonly navigatesThrough: boolean
  /** The Exit IP, unless the check could not learn it. */
  readonly exitIp: ExitIp.ExitIp | undefined
  /** Where the Exit IP is, as far as the location database knows. */
  readonly location: Location
  /** The Exit IP's country: the location database's, or else the echo endpoint's. */
  readonly exitCountry: CountryCode | undefined
  /**
   * The Session's targets now: its pages, pop-ups included, their frames in
   * processes apart from their parents', as frames from other sites are,
   * and the dedicated workers any of them starts, a worker's own included,
   * each set up before it ran and attached until it goes, in the order they
   * were attached, so that the Engine can read and act in them (see
   * `Targets`).
   */
  readonly targets: Effect.Effect<ReadonlyArray<Targets.Target>>
  /**
   * Fails once one of the Session's targets was not set up, its set-up having
   * failed, and its page is closed rather than run without its set-up (see
   * `Targets`); it never succeeds. A set-up that is slow, however slow, is
   * waited for, the target held meanwhile.
   */
  readonly failed: Effect.Effect<never, Targets.TargetNotSetUp>
  /**
   * Follows the Session's targets with `follower` too, until the scope
   * closes, as the Session's own following does (`Targets.follow`): for a
   * module outside the pool that sets each target up before it runs, as the
   * raw CDP endpoint's confinement of its client does. Its targets are set up
   * by `follower` from then on, so follow before the Session's first page
   * opens. Fails as `Targets.follow` does.
   */
  readonly follow: (follower: Targets.Follower) => Effect.Effect<Targets.Followed, CdpError, Scope.Scope>
  /**
   * Opens a page in the Session. Closing the scope closes the page, first
   * freezing it in a Session given its timezone through DevTools, which the
   * page sees (see `Timezones.Given`).
   */
  readonly openPage: Effect.Effect<Page.Page, CdpError, Scope.Scope>
  /**
   * Asks the network service of the Session's browser whether it serves,
   * within `BrowserHealth.networkServiceRecheck`, for a page of the Session
   * that got no answer at all: a network service that stopped serving gives
   * every Session's page that silence, which only its own answer tells from
   * the site's. One that does not answer has its browser replaced at once,
   * as the periodic check does (`BrowserHealth.check`), its open Sessions
   * failing. Requests that ask while an ask of the same browser is under
   * way wait for that one, which runs in a fiber of the pool's, so that a
   * caller that stops waiting, as a Search whose time runs out, stops
   * neither the ask nor the replacement. It can be asked after the Session
   * has closed, while its browser runs; a browser closed for another reason,
   * as its connection ending, gives `Answered`, since its pages failed by
   * themselves.
   */
  readonly checkNetworkService: Effect.Effect<NetworkServiceCheck>
  /**
   * Waits until the Session's browser takes no new Sessions: retired, as past
   * its memory limit or its number of Sessions, or closing. A retired browser
   * closes once its open Sessions end, so a Session kept open for later work
   * is closed then, rather than keep that browser running.
   */
  readonly browserRetired: Effect.Effect<void>
  /** Whether the Session's browser takes no new Sessions now, as `browserRetired` waits for. */
  readonly browserIsRetired: Effect.Effect<boolean>
}

/** What a Session showed of its exit (`SessionPool.lastExit`): its country, by which Route, and when it was made. */
export interface SeenExit {
  readonly country: CountryCode | undefined
  /**
   * The Session's Route: Direct, or the Proxy Source with the Session's own
   * `-session-`, so that a client that leaves by it leaves from the same
   * Exit IP while the proxy keeps that sticky session. It holds the Proxy
   * Source's credentials, so nothing logs it.
   */
  readonly route: Route
  /** When the Session was made, on the monotonic clock. */
  readonly at: Monotonic.Moment
  /**
   * When the Session was made, on the wall clock, in milliseconds since the
   * epoch: unlike `at`, it counts the time the machine slept since, after
   * which a laptop may wake on another network.
   */
  readonly wallAt: number
  /**
   * When the Exit IP the Session took from an earlier Direct check stops
   * being reused (`directExitIpMaxAgeMs`), on both clocks, so that what it
   * presents is not taken as the exit's own once either has passed it; none
   * for a Session that checked its own.
   */
  readonly until?: Monotonic.Readings
}

/** The route cannot choose the country asked for: Sessions go Direct, or the proxy's user name has no `-country-`. */
export class CountryUnavailable extends Schema.TaggedError<CountryUnavailable>()("CountryUnavailable", {
  country: Schema.String,
  reason: Schema.String
}) {}

/** No Session here can present the operating system asked for. */
export class OsUnavailable extends Schema.TaggedError<OsUnavailable>()("OsUnavailable", {
  os: Schema.String,
  reason: Schema.String
}) {}

/**
 * No browser could be started for a Session: its launch failed, or its build
 * could not be used, as when its Persona library does not fit it, so that
 * another launch would most likely fail the same way. `reason` says why, as
 * "Could not start a browser for the Session: ...". A browser that answered
 * its launch and then closed its connection, as one that exits soon after
 * its start does, started: it fails the Session with `CdpConnectionClosed`.
 */
export class BrowserNotStarted extends Schema.TaggedError<BrowserNotStarted>()("BrowserNotStarted", {
  reason: Schema.String
}) {}

/**
 * No headed Session can start here: on Linux, a headed browser runs on an X
 * server of its own, Xvfb, and the browser's `PATH` holds none this
 * process's user may run.
 */
export class HeadedUnavailable extends Schema.TaggedError<HeadedUnavailable>()("HeadedUnavailable", {
  reason: Schema.String
}) {}

// Why no headed Session can start on Linux without Xvfb.
const noXvfb = new HeadedUnavailable({
  reason:
    "a headed browser on Linux runs on an X server of its own, Xvfb, and the browser's PATH holds none this user may run"
})

/** Hands out Sessions. */
export class SessionPool extends Context.Service<SessionPool, {
  /** Whether the browser is Xrio Browser. */
  readonly xrioBrowser: boolean
  /** The version of the browser the pool started first, its headless one, such as `156.0.8078.80`. */
  readonly browserVersion: string
  /** That browser's product, as it reports it, such as `HeadlessChrome/156.0.8078.80`. */
  readonly browserProduct: string
  /**
   * The identifier of that browser's build, where it is Xrio Browser and its
   * archive's file says one (`buildIdentifierOf`), read the same before its
   * launch and once it answers: none for Chrome, a build run from its output
   * directory, a file that cannot be read, or a link to the build changed
   * while it started. A link changed to another build and back while it
   * started is not seen: both reads give the build the link names, which the
   * release check then compares, though the other one runs. No install does
   * that, since it changes a link once; binding the identifier to the file
   * launched would need the launch to resolve the link itself, or a read of
   * the process's own file, which names the shell for a script and is
   * Linux's alone.
   */
  readonly browserBuild: string | undefined
  /** Whether Sessions present Personas: on Linux in Xrio Browser. Elsewhere they present the machine. */
  readonly presentsPersonas: boolean
  /**
   * Whether Sessions go Direct, from this machine's own address, so that
   * every Session leaves from the same exit; otherwise each leaves through
   * the Proxy Source from an exit of its own.
   */
  readonly direct: boolean
  /**
   * What the last Session asked for no country learned of its exit, when its
   * check learned its Exit IP: that country, and its Route. None before such
   * a Session. For a client of the
   * Engine's own that asks as a Session on the same exit would, so that it
   * learns the exit from the Sessions that serve pages, with none of its own,
   * and leaves where a request that names no country would.
   */
  readonly lastExit: Effect.Effect<SeenExit | undefined>
  /**
   * Whether a headed Session's windows stay out of sight: on Linux, where
   * its browser runs on an X server of its own, with Xvfb installed
   * (`Browser.virtualDisplayAvailable`). Elsewhere they open on the user's
   * screen, and on Linux without Xvfb a headed Session cannot start: see
   * `fresh`.
   */
  readonly headedOutOfSight: boolean
  /**
   * Refuses, when `headed`, a headed Session that cannot start here, as
   * `fresh` would, so that a caller can refuse it before anything else, such
   * as reading the cache. It reads what the pool found as it started; the
   * module's `checkHeaded` reads a browser's environment, for a caller with
   * no pool yet.
   */
  readonly refuseHeaded: (headed: boolean) => Effect.Effect<void, HeadedUnavailable>
  /**
   * Refuses `country`, when one is asked for, where no Session could leave
   * from it, as `fresh` would: with no Proxy Source, or through one whose
   * user name cannot choose one. So a caller can refuse once, before any
   * page starts, a request whose pages all ask for it. The Proxy Source itself
   * was checked as the pool started.
   */
  readonly refuseCountry: (country: CountryCode | undefined) => Effect.Effect<void, CountryUnavailable>
  /**
   * Refuses `os`, when one is asked for, where no Session could present it,
   * as `fresh` would: by the machine alone, macOS on Linux whatever the
   * browser or its library, and any other system on macOS and Windows; and
   * otherwise by what the pool found as its browser started, whether it is
   * Xrio Browser and which operating systems its Persona library's devices
   * have. So a caller can refuse once, before any page starts, a request
   * whose pages all ask for it. The module's `checkOs` refuses what a caller
   * with no pool yet can know.
   */
  readonly refuseOs: (os: PersonaOs | undefined) => Effect.Effect<void, OsUnavailable>
  /**
   * The last check of any browser the pool started, the periodic one's
   * (`BrowserHealth.check`) or one a request asked for
   * (`Session.checkNetworkService`), as `xrio status` says it; none before
   * the first. It is as old as the check: a browser that stops answering
   * after it is found by the next check, or by a request that gets no
   * answer.
   */
  readonly lastBrowserCheck: Effect.Effect<BrowserCheck | undefined>
  /**
   * Asks the network service of each running browser of one kind, headed
   * or headless, as `Session.checkNetworkService` asks a Session's: joining
   * an ask of a browser already under way, or starting one in a fiber of the
   * pool's, which the caller only waits for. Gives why, when one of them did
   * not answer, or a browser of that kind was replaced for its network
   * service at `since` or later, on the monotonic clock; undefined when
   * neither. For a caller whose own time ran out before its page's Fetch
   * could ask, as a Search's at its deadline, so that it can tell the stall
   * of the browser its pages run in from the site's silence, and never
   * blames that on another kind's browser.
   */
  readonly checkNetworkServiceOf: (
    options: { readonly headed: boolean; readonly since: Monotonic.Moment }
  ) => Effect.Effect<string | undefined>
  /**
   * A Fresh Session: its own BrowserContext, behind its own port
   * on the Relay, with its Exit IP checked and its timezone taken
   * from where the Exit IP is. In Xrio Browser, which sets it itself, a
   * Session shows it in every page, frame and worker; in any other browser,
   * in every page and frame, and in the workers that run in their processes
   * (see `Timezones`). Closing the scope discards it.
   *
   * A Session with a Persona draws its device before its first check, and
   * each check of its Exit IP presents that device, with no timezone and the
   * languages of the country asked for, else of the Proxy Source's own
   * `-country-` as the proxy is asked for it (`routeCountry`), else US
   * English; its own BrowserContext then completes the same device for its
   * Exit IP's place. A Session that presents the machine checks with the
   * browser's own identity, which its pages show too. A Session no device
   * fits fails with `PersonaUnavailable` before it opens an exit.
   *
   * A Direct Session made within `directExitIpMaxAgeMs` of a Direct check
   * that learned its Exit IP takes that Exit IP, and makes no check of its
   * own: no BrowserContext for it, and no request to the IP echo endpoint.
   * A check that learned none is never reused. The Exit IP's age is read on
   * the monotonic clock and on the wall clock, which goes on while the
   * machine sleeps, and counts from when the check learned it.
   *
   * Through a Proxy Source, a Session whose check cannot reach the IP echo
   * endpoint at all takes another exit, with a warning, since its pages
   * would leave through the same broken exit; and so does one whose Exit IP
   * is in another country than asked for, since its pages would come from
   * there. Either closes the exit before any page of the Session can use
   * it, up to {@link exitsPerSession} exits in all while the check's time
   * lasts; an exit whose check learns no Exit IP replaces only one whose
   * check learned none either. A Session still in another country on the
   * exit it keeps is handed out, with a warning and its Exit IP's timezone,
   * when the location database has one. So is one whose Exit IP or
   * timezone cannot be learned, since its pages may well load: its pages
   * then keep the browser's own timezone.
   *
   * Headless Sessions and headed ones run in two browsers, the headless one
   * started with the pool and the headed one with the first headed Session,
   * so that a pool that never runs one pays nothing for it. Each is looked
   * after alone: if its connection ends, or it does not answer a check
   * within its time, its Sessions fail and its resources are released. A
   * browser that has started its number of Sessions, or grown past its
   * memory limit, takes no new Sessions, and is released once its open ones
   * end (`BrowserHealth.BrowserLimits`). Either way, the next Fresh Session
   * of its kind starts a replacement browser, and concurrent requests wait
   * for that launch. The launch belongs to the first of them: should that
   * Session give up, as when its Fetch runs out of time, the launch is
   * stopped, and the next request waiting starts another. A replacement
   * that cannot be started fails with `BrowserNotStarted`, and one that
   * closes its connection once it has answered its launch, with
   * `CdpConnectionClosed`; either way the next request may try again.
   * Releasing a browser removes its user data
   * directory, with whatever its Sessions left there. A headed Session on
   * Linux without Xvfb fails with `HeadedUnavailable` before any browser
   * starts for it, and then one asking for macOS on Linux with
   * `OsUnavailable` (`refuseMacosOnLinux`).
   */
  readonly fresh: (
    options?: FreshOptions
  ) => Effect.Effect<
    Session,
    | CountryUnavailable
    | OsUnavailable
    | HeadedUnavailable
    | InvalidProxySource
    | RelayUnavailable
    | PersonaUnavailable
    | BrowserNotStarted
    | CdpError,
    Scope.Scope
  >
}>()("xrio/engine/SessionPool") {}

/** A browser check's `Health` as `lastBrowserCheck` gives it. */
const checkResultOf = (health: BrowserHealth.Health): BrowserCheckResult => {
  switch (health._tag) {
    case "Healthy":
      return "answered"
    case "Grown":
      return "grown"
    case "Unanswered":
      return "unanswered"
    case "NetworkServiceUnanswered":
      return "networkServiceUnanswered"
    case "Disconnected":
      return "disconnected"
    default:
      return health satisfies never
  }
}

/**
 * How many exits a Session through a Proxy Source tries, one after another,
 * while the check of its Exit IP cannot reach the IP echo endpoint through
 * them, or finds the Exit IP in another country than the Session asked for.
 * Some exits of a residential pool fail every TLS handshake through them,
 * the site's server unable to read it as TLS: the Session's check fails, and
 * so does every page it loads through the exit, while another exit of the
 * same pool almost always works. Of 478 exits of a pool measured, 16 did so,
 * each again when tried again, and 18 more opened no tunnel, most of them
 * again when tried again. A pool asked for a country may still give an exit
 * that the location database, or else the echo endpoint, places in another,
 * and another exit can be in the country asked for.
 */
export const exitsPerSession = 3

/**
 * Where the value of the flag `-name-` in a proxy's user name starts and
 * ends: it runs to the next `-`. The last flag of that name counts, since an
 * account name before the flags may hold the same word, even right before it
 * (`acme-session-session-abc`).
 */
const flagValue = (username: string, name: string) => {
  const flag = username.lastIndexOf(`-${name}-`)
  if (flag === -1) return undefined
  const start = flag + name.length + 2
  const next = username.indexOf("-", start)
  return { start, end: next === -1 ? username.length : next }
}

/** The user name with `value` as the value of its flag found at `at`. */
const withValue = (username: string, at: { readonly start: number; readonly end: number }, value: string) =>
  `${username.slice(0, at.start)}${value}${username.slice(at.end)}`

// A user name's percent-encoding decoded, as the Relay decodes it for the proxy.
const decodePercent = Option.liftThrowable(decodeURIComponent)

/**
 * The country `route`'s `-country-` names, read in its user name as the
 * proxy receives it, its percent-encoding decoded as the Relay decodes it,
 * when its value, in either case, is a country code as a request's `country`
 * takes one, a code ISO 3166 leaves for private use included, as it is for a
 * request; undefined otherwise, as for a Direct route or one with no such
 * flag. Read from the route `routeFor` gives, not the Proxy Source as
 * written, so that it is the country the proxy is asked for.
 */
export const routeCountry = (route: Route): CountryCode | undefined => {
  const written = route._tag === "Direct" ? undefined : URL.parse(route.url)?.username
  // One that is not percent-encoding the Relay could decode names no country.
  const username = written === undefined ? undefined : Option.getOrUndefined(decodePercent(written))
  const at = username === undefined ? undefined : flagValue(username, "country")
  return username === undefined || at === undefined ? undefined : countryCodeOf(username.slice(at.start, at.end))
}

/**
 * The Route of a Session called `session`: Direct without a Proxy
 * Source, or the proxy with `session` as the value of `-session-` in its user
 * name and, when `country` is asked for, that as the value of `-country-`, in
 * the case the proxy writes it. The rest of the user name is kept as written.
 * Fails for a proxy the Relay cannot use or without `-session-`, and when
 * `country` is asked for and the route cannot choose one.
 */
export const routeFor = Effect.fn("SessionPool.routeFor")(function*(
  source: ProxySource | undefined,
  session: string,
  country: CountryCode | undefined
) {
  if (source === undefined) {
    if (country === undefined) return { _tag: "Direct" } satisfies Route
    return yield* new CountryUnavailable({
      country,
      reason: "without a Proxy Source, Sessions leave from this machine"
    })
  }
  // The Relay's own reading first, so that a mistake there gets its own reason.
  yield* checkRoute({ _tag: "ProxySource", url: source.url })
  const url = URL.parse(source.url)
  if (url === null) return yield* new InvalidProxySource({ reason: "not a URL" })
  const sessionAt = flagValue(url.username, "session")
  if (sessionAt === undefined) {
    return yield* new InvalidProxySource({
      reason: "its user name has no -session-, with which each Session gets an Exit IP of its own"
    })
  }
  url.username = withValue(url.username, sessionAt, session)
  if (country !== undefined) {
    const countryAt = flagValue(url.username, "country")
    if (countryAt === undefined) {
      return yield* new CountryUnavailable({
        country,
        reason: "the proxy's user name has no -country- to choose one with"
      })
    }
    const written = url.username.slice(countryAt.start, countryAt.end)
    url.username = withValue(
      url.username,
      countryAt,
      written === written.toLowerCase() ? country.toLowerCase() : country
    )
  }
  return { _tag: "ProxySource", url: url.href } satisfies Route
})

/** The operating system of this machine, which a Session without a Persona presents. */
export const machineOs: PersonaOs = process.platform === "win32"
  ? "windows"
  : process.platform === "darwin"
  ? "macos"
  : "linux"

const osNames: Record<PersonaOs, string> = { windows: "Windows", macos: "macOS", linux: "Linux" }

/** How a Session presents an operating system: with a Persona from the library, or as the machine itself. */
export interface Presentation {
  readonly os: PersonaOs
  readonly persona: boolean
}

/**
 * Why no browser on `machine` can present `os`, whatever Persona library it
 * has: on macOS and Windows, any but the machine's own; on Linux, macOS,
 * since a device's processor architecture must be the machine's
 * (`PersonaSelection.eligible`), a Mac's is an Apple silicon Mac's, and
 * Xrio Browser is built for no Linux machine of that architecture. None for
 * an operating system some browser there may present.
 */
const refusalOn = (machine: PersonaOs, os: PersonaOs): string | undefined =>
  os === machine
    ? undefined
    : machine !== "linux"
    ? `Sessions present other operating systems only on Linux for now, so here they present this ${
      osNames[machine]
    } machine`
    : os === "macos"
    ? "a macOS Persona would be an Apple silicon Mac's, whose processor is arm64, and a Session presents only " +
      "devices of its machine's processor architecture, which its pages can tell; Xrio Browser for Linux is built " +
      "for x64 alone, so Sessions on Linux present no macOS"
    : undefined

/**
 * How a Session presents `asked`, on a `machine` whose browser presents
 * Personas of `personas` (none when it applies no Persona): with a Persona of
 * it, or else as the machine when it is the machine's own. Without `asked`,
 * a Windows Persona where there are some, and otherwise the machine.
 * Fails for an operating system it can present neither way, rather than
 * presenting another, and for one no browser on the machine may present
 * (`refusalOn`) whatever `personas` holds.
 */
export const presentation = (
  asked: PersonaOs | undefined,
  machine: PersonaOs,
  personas: ReadonlyArray<PersonaOs>
): Effect.Effect<Presentation, OsUnavailable> => {
  const os = asked ?? (personas.includes("windows") ? "windows" : machine)
  const refused = refusalOn(machine, os)
  if (refused !== undefined) return Effect.fail(new OsUnavailable({ os, reason: refused }))
  if (personas.includes(os)) return Effect.succeed({ os, persona: true })
  if (os === machine) return Effect.succeed({ os, persona: false })
  return Effect.fail(
    new OsUnavailable({
      os,
      reason: personas.length > 0
        ? `the Persona library has no ${osNames[os]} devices yet`
        : `the browser is not Xrio Browser, so Sessions present this ${osNames[machine]} machine`
    })
  )
}

/**
 * Warns that pages get no WebGL or WebGPU when the browser presents no
 * Persona on Linux, where that means it is not Xrio Browser. In the driver's
 * launches there, only Xrio Browser's GPU sandbox starts, and the driver's
 * switches make the browser stop a GPU process whose sandbox cannot start and
 * run it without GL.
 */
export const warnOfGpuSandbox = (machine: PersonaOs, presentsPersonas: boolean): Effect.Effect<void> =>
  machine === "linux" && !presentsPersonas
    ? Effect.logWarning("WebGL and WebGPU are off: use Xrio Browser for them").pipe(
      Effect.annotateLogs({
        reason:
          "the browser is not Xrio Browser, so its GPU sandbox cannot start on Linux, and the browser runs no GL without it"
      })
    )
    : Effect.void

/**
 * Refuses, before any browser starts, a headed Session that cannot start
 * here: on Linux, where a headed browser runs on an X server of its own,
 * without an Xvfb this process's user may run on the `PATH` of
 * `environment`, the browser's (`Browser.virtualDisplayAvailable`).
 */
export const checkHeaded = Effect.fn("SessionPool.checkHeaded")(function*(
  headed: boolean,
  environment: Browser.LaunchOptions["environment"],
  platform: NodeJS.Platform = process.platform
) {
  const unavailable = headed && platform === "linux" && !(yield* Browser.virtualDisplayAvailable(environment, platform))
  return yield* unavailable ? Effect.fail(noXvfb) : Effect.void
})

/** The operating systems the devices of `library` have, once each: none for no library. */
const osesOf = (
  library: ReadonlyArray<{ readonly device: { readonly operatingSystem: { readonly name: PersonaOs } } }> | undefined
) => [
  ...new Set(library?.map((entry) => entry.device.operatingSystem.name))
]

/**
 * Refuses, before the browser starts, an operating system that no browser on
 * this machine can present: on macOS and Windows, any but the machine's own;
 * on Linux, macOS. Whether Linux presents Windows depends on the browser.
 */
export const checkOs = Effect.fn("SessionPool.checkOs")(function*(
  asked: PersonaOs | undefined,
  machine: PersonaOs = machineOs
) {
  const refused = asked === undefined ? undefined : refusalOn(machine, asked)
  return yield* asked === undefined || refused === undefined
    ? Effect.void
    : Effect.fail(new OsUnavailable({ os: asked, reason: refused }))
})

/**
 * Refuses macOS on Linux, which no Session there presents, whatever browser,
 * Persona library or settings run it (`refusalOn`), so that a request for it
 * is refused before anything starts for it: an Engine, a browser, or a wait
 * for its Site's turn. On a `machine` of another system, this one's by
 * default, it refuses nothing: its other refusals stay where they were
 * (`checkOs`, `presentation`), so that a request for another system there
 * still gets the error of a browser that cannot start.
 */
export const refuseMacosOnLinux = Effect.fn("SessionPool.refuseMacosOnLinux")(function*(
  asked: PersonaOs | undefined,
  machine: PersonaOs = machineOs
) {
  if (machine === "linux") yield* checkOs(asked, machine)
})

const nowhere: Location = { country: undefined, city: undefined, timezone: undefined }

/**
 * Why a build's Persona library was refused, as a clause: the entry refused
 * and why, which the library's error gives in place of a message. The entry
 * can be the library's folder, beside the browser's path, and the reason can
 * repeat it, so both are cut as a launch's message cuts that path. What the
 * decoder said of the file's content, which can quote its keys and values,
 * is left out, since a Session's refusal reaches a client of the Engine. A
 * Session's refusal and `xrio`'s line for an Engine that could not start
 * both say it so.
 */
export const libraryRefusal = (error: PersonaLibrary.PersonaLibraryError): string =>
  `the Persona library's ${CallerText.withoutPlainTextSecrets(error.entry)} does not fit this browser: ${
    CallerText.withoutPlainTextSecrets(error.reason)
  }`

/**
 * Why a browser the pool launched for a Session could not start, in its
 * error's own words. An error a launch gains fails to compile here until it
 * has its words.
 */
/**
 * A probe's failure once the browser has answered its launch: the browser's
 * own closed connection, as `knowsCommand` carries it, when it is that, since
 * the browser had started, as one that exits soon after its start has; any
 * other failure as it is.
 */
const startedThenClosed = <E>(error: E): E | CdpConnectionClosed =>
  error instanceof Browser.BrowserLaunchError && error.cause instanceof CdpConnectionClosed &&
    error.cause.defect !== true
    ? error.cause
    : error

/**
 * The pool's first browser's start, which fails the pool as a launch does,
 * a closed connection after it answered its launch included.
 */
const asLaunch = <E>(error: E | CdpConnectionClosed): E | Browser.BrowserLaunchError =>
  error instanceof CdpConnectionClosed
    ? new Browser.BrowserLaunchError({ message: error.reason, stderr: "", cause: error })
    : error

const launchProblem = (error: Browser.BrowserLaunchError | PersonaLibrary.PersonaLibraryError): string =>
  Match.valueTags(error, { BrowserLaunchError: (launch) => launch.message, PersonaLibraryError: libraryRefusal })

/**
 * The machine the browser runs on, which a Session's device never outclasses,
 * as the browser admits it: Node's processor count applies the CPU affinity
 * mask the browser's does, and a container's CPU limit besides, which the
 * browser's does not, so a device claims no more threads than either; and
 * Node's total memory is the physical memory the browser buckets, which a
 * container's memory limit does not lower.
 */
export const host: Host = {
  threads: availableParallelism(),
  architecture: process.arch === "arm64" ? "arm" : "x86",
  memory: memoryBucket(totalmem())
}

/**
 * The machine Personas are drawn for, `host` unless a test gives another, as
 * one too small for every Windows device, which the machine it runs on is
 * not: the pool's where its options name none, and `machineWarningFor`'s.
 */
export const Machine = Context.Reference<Host>("xrio/engine/SessionPool/Machine", { defaultValue: () => host })

/**
 * What Sessions present with the build of Xrio Browser at `executablePath`
 * on this machine (`Machine`), where its Persona library's default does not
 * fit it (`PersonaSelection.machineWarning`): so that a command
 * can say, before the first Session, that they present Linux rather than
 * Windows, or that none can start, and why. None where the default fits, on
 * a `platform` whose browser presents no Persona (`presentsPersonasOn`), and
 * for a browser with no library that can be read, as Chrome, whose Sessions
 * present the machine, or a build the Engine refuses as it starts. The
 * library is read as files alone, so that a browser of any version is told.
 */
export const machineWarningFor = Effect.fn("SessionPool.machineWarningFor")(function*(
  executablePath: string,
  platform: NodeJS.Platform = process.platform
) {
  if (!presentsPersonasOn(platform)) return undefined
  const machine = yield* Machine
  const library = yield* buildLibraryFolder(executablePath).pipe(Effect.flatMap(PersonaLibrary.read), Effect.option)
  return Option.isNone(library) || library.value.length === 0
    ? undefined
    : machineWarning(library.value.map(([, entry]) => entry), machine)
})

/**
 * Whether Xrio Browser knows `Xrio.navigateThrough`, with which the Engine's
 * arrival from Google's results is sent through Google's redirecting page,
 * the browser answering that page's request itself. Asked of a target id
 * that names no page, which a build that knows the command refuses before
 * anything starts, and a build before it as a command it lacks, which then
 * arrives from Google's results directly.
 */
export const knowsNavigateThrough = Effect.fn("SessionPool.knowsNavigateThrough")(
  function*(connection: Connection.Connection) {
    return yield* connection.send("Xrio.navigateThrough", {
      targetId: "",
      url: "https://example.com/",
      through: "https://example.com/through",
      referrer: "https://example.com/"
    }).pipe(Effect.as(true), knowsCommand)
  }
)

/**
 * The host and port a Route is asked to carry UDP to: the IP echo endpoint's
 * host, which the Session's check reaches anyway, on port 443, where it may
 * serve HTTP/3.
 */
const probeOf = (endpoint: string) => {
  const hostname = URL.parse(endpoint)?.hostname ?? ""
  return { host: hostname.startsWith("[") ? hostname.slice(1, -1) : hostname, port: 443 }
}

/**
 * What a check of a route's Exit IP learned, or why it learned none, and
 * whether that is because the route could not reach the endpoint at all.
 */
type Checked =
  | { readonly exitIp: ExitIp.ExitIp; readonly failure: undefined }
  | { readonly exitIp: undefined; readonly failure: { readonly reason: string; readonly unreachable: boolean } }

/** A check that learned no Exit IP, for `reason`. */
const failed = (reason: string, unreachable: boolean): Checked => ({
  exitIp: undefined,
  failure: { reason, unreachable }
})

/** A warning about the Session called `session`, with its reason. */
const warnOf = (session: string) => (message: string, reason: string) =>
  Effect.logWarning(message).pipe(Effect.annotateLogs({ session, reason }))

/**
 * The Session's BrowserContext, with its settings. The browser refuses a
 * timezone its ICU does not know, which this machine's may know: the Session
 * then keeps the browser's own timezone, with its other settings, and a
 * warning.
 */
export const makeSessionContext = Effect.fn("SessionPool.makeSessionContext")(function*(
  connection: Connection.Connection,
  proxyServer: string | undefined,
  settings: BrowserContext.SessionSettings | BrowserContext.MachineSessionSettings,
  warn: (message: string, reason: string) => Effect.Effect<void>
) {
  const proxy = proxyServer === undefined ? {} : { proxyServer }
  return yield* BrowserContext.make(connection, { ...proxy, session: settings }).pipe(
    Effect.catchTag("CdpProtocolError", (error) => {
      if (settings.timezone === undefined || !error.message.includes("timezone")) return Effect.fail(error)
      const { timezone: _refused, ...withoutTimezone } = settings
      return Effect.andThen(
        warn("The Session keeps the browser's own timezone", error.message),
        BrowserContext.make(connection, { ...proxy, session: withoutTimezone })
      )
    })
  )
})

/**
 * What a Session presents in a place: its drawn device, a Windows device's
 * Windows that of `country`, and that country's languages, with `timezone`
 * if given. Without a country, US English.
 */
const settingsIn = Effect.fn("SessionPool.settingsIn")(
  function*(drawn: DrawnDevice, country: CountryCode | undefined, timezone?: string) {
    const settings: BrowserContext.SessionSettings = {
      persona: yield* personaOf(drawn, country === undefined ? "en-US" : windowsLocale(country)),
      languages: exitLanguages(country),
      ...(timezone === undefined ? {} : { timezone })
    }
    return settings
  }
)

/**
 * What a Session's BrowserContext is made with in a place, by its device if
 * it drew one (`settingsIn`); in a browser other than Xrio Browser, nothing,
 * so that it is the one any Chrome makes. In Xrio Browser, a Session that
 * presents the machine is still made as a Session, so that every patch that
 * acts on a Session's settings acts on it: with `timezone` alone, its
 * languages left as the browser's, since such a Session keeps the browser's
 * own identity.
 */
const sessionSettings = Effect.fn("SessionPool.sessionSettings")(function*(
  xrioBrowser: boolean,
  drawn: DrawnDevice | undefined,
  country: CountryCode | undefined,
  timezone?: string
) {
  if (!xrioBrowser) return undefined
  if (drawn !== undefined) return yield* settingsIn(drawn, country, timezone)
  const settings: BrowserContext.MachineSessionSettings = timezone === undefined ? {} : { timezone }
  return settings
})

/**
 * Builds the Session Pool, which replaces a browser that disconnects or stops
 * answering at once, and one past its other limits once its open Sessions
 * end, launching the replacement with the next Session. The Engine's metrics
 * count its browsers and its open Sessions (`Telemetry`).
 */
export const make = Effect.fn("SessionPool.make")(function*(options: SessionPoolOptions) {
  const relay = yield* Relay
  const locations = yield* LocationDatabase
  const content = yield* Content.Content
  const { proxySource } = options
  const direct = proxySource === undefined
  const limits = yield* BrowserHealth.decodeLimits(options.browserLimits)
  // How its browsers' memory is read for `maxMemoryMiB`. Where it cannot be,
  // which no system the Engine runs on gives once the Relay has started, the
  // pool does not start, rather than run with a limit that does nothing.
  const memory = yield* options.memory ?? ProcessMemory.reader()
  const browserHost = options.host ?? (yield* Machine)
  // The route now, so that a mistake shows before the browser starts, not
  // with the first Session. The country its user name asks the proxy for,
  // which a Session's own name, in hexadecimal, never changes, is where a
  // Session's exit is most likely to be when the request asks for none: read
  // for the checks' languages alone, as no exit is judged by it.
  const proxyCountry = routeCountry(yield* routeFor(proxySource, "check", undefined))

  const reads = options.buildReads ?? { identifierOf: buildIdentifierOf, library: buildLibrary }
  const { executablePath } = options.browser
  const startTimeout = options.browser.startTimeout ?? Browser.defaultStartTimeout
  // Each read of the build's own files one a path at a time, and none while others are left behind
  // (`Scopes.oneAtATime`), so that starts of a browser on a share that stalls hold few of Node's threads for files.
  const identifierReads = Scopes.oneAtATime<string | undefined, never>()
  type LibraryRead = ReturnType<BuildReads["library"]>
  const libraryReads = Scopes.oneAtATime<Effect.Success<LibraryRead>, Effect.Error<LibraryRead>>()
  /** The name of a read of the build's files beside the browser, `what` it reads, in a refusal (`Scopes.oneAtATime`). */
  const readName = (what: string) => `${what} beside ${CallerText.withoutPlainTextSecrets(executablePath)}`
  /**
   * `read`, of the build's own files beside the browser, run apart from the
   * start (`identifierReads`, `libraryReads`), within the launch's own limit,
   * or a launch error: such a read waits on the file system, as the launch's
   * own read of the browser's file does, and a share that stalls would
   * otherwise hold the browser's start past any limit. One refused while
   * other reads are left behind is a launch error too.
   */
  const withinStart = Effect.fn("SessionPool.withinStart")(function*<A, E, R>(
    read: Effect.Effect<A, E | Scopes.StepsLeftBehind, R>
  ) {
    return yield* read.pipe(
      Effect.catchIf(
        (error): error is Scopes.StepsLeftBehind => error instanceof Scopes.StepsLeftBehind,
        (refusal) => Effect.fail(Browser.refusedForReadsLeftBehind(executablePath, refusal))
      ),
      Effect.timeoutOrElse({
        duration: startTimeout,
        orElse: () =>
          Effect.fail(
            new Browser.BrowserLaunchError({
              message: `Could not start the browser at ${
                CallerText.withoutPlainTextSecrets(executablePath)
              }: its build's files could not be read within ${Duration.format(Duration.fromInputUnsafe(startTimeout))}`,
              stderr: "",
              cause: undefined
            })
          )
      })
    )
  })

  const startBrowser = Effect.fn("SessionPool.startBrowser")(function*(headed: boolean) {
    // Read before the launch and again once the browser answers (`browserBuild` below).
    const buildBefore = yield* withinStart(
      identifierReads(executablePath, readName("the build's identifier"), reads.identifierOf(executablePath))
    )
    // Set after the caller's options, which a value of a wider type than this
    // one's can carry, so that every launch of the Engine's has this WebRTC
    // policy and the display of its kind.
    const { connection, version } = yield* (options.launch ?? Browser.launch)({
      ...options.browser,
      headless: !headed,
      webRtcPolicy: "disable_non_proxied_udp"
    })
    const xrioBrowser = yield* isXrioBrowser(connection).pipe(Effect.mapError(startedThenClosed))
    const navigatesThrough = xrioBrowser &&
      (yield* knowsNavigateThrough(connection).pipe(Effect.mapError(startedThenClosed)))
    // Its product, such as `HeadlessChrome/156.0.8078.80`, without the name before the slash.
    const browserVersion = Browser.versionOfProduct(version.product)
    // Xrio Browser applies Personas on Linux, from the library its build
    // carries, each of which must then pass this release's checks for the
    // version it runs.
    const library = xrioBrowser && presentsPersonasOn(process.platform)
      ? yield* withinStart(
        libraryReads(
          `${executablePath}\0${browserVersion}`,
          readName(`the Persona library for ${browserVersion}`),
          reads.library(executablePath, browserVersion)
        )
      )
      : undefined
    // With each browser, whose build's library may differ from the last one's: that Sessions present Linux on a
    // machine too small for every Windows device, or that none can start.
    const warning = library === undefined ? undefined : machineWarning(library, browserHost)
    if (warning !== undefined) yield* Effect.logWarning(warning)
    // The two reads agree unless a link to the build was changed while it started, as to another build: which of
    // the two runs cannot then be told, and none is given, so that the browser is compared by its version alone.
    const browserBuild = xrioBrowser && buildBefore !== undefined
        && (yield* withinStart(
            identifierReads(executablePath, readName("the build's identifier"), reads.identifierOf(executablePath))
          )) === buildBefore
      ? buildBefore
      : undefined
    // One per connection, since it owns the browser's auto-attach there.
    // Not traced, nor is its event fiber, which sets up and supervises the
    // targets of every Session on the browser: its spans would be no Fetch's,
    // and one that fails holds what the browser said of a Session's page or
    // worker, though that Session may be a Fetch's whose texts hold none but
    // the Engine's own. The commands a Fetch sends from its own fiber keep
    // its tracing.
    const targets = yield* Targets.make(connection).pipe(Effect.withTracerEnabled(false))
    return {
      connection,
      xrioBrowser,
      navigatesThrough,
      browserVersion,
      browserProduct: version.product,
      browserBuild,
      library,
      targets
    }
  })
  /** What a browser's launch needs but its scope, which each launch is given. */
  type PoolServices = Exclude<Effect.Services<ReturnType<typeof startBrowser>>, Scope.Scope>
  const poolContext: Context.Context<PoolServices> = (yield* Effect.context<
    Effect.Services<ReturnType<typeof startBrowser>>
  >()).pipe(Context.omit(Scope.Scope))
  /**
   * `effect` in the pool's own context, as every fiber of a browser's runs:
   * its launch, its event fiber, its checks and its close outlive the Session
   * that started them and serve the Sessions after it, so none keeps that
   * Session's Fetch's context, its tracing, its log annotations or how its
   * texts name what it reaches (`UrlNaming`), which a forked fiber would.
   */
  const inPool = <A, E>(effect: Effect.Effect<A, E, PoolServices>) =>
    Effect.updateContext<A, E, PoolServices, never>(effect, () => poolContext)
  const owner = yield* Scope.Scope

  /** A browser the pool started, until its scope closes. */
  type Running = Effect.Success<ReturnType<typeof startBrowser>> & {
    /** The slot of its kind, headless or headed, whose browser it is or was. */
    readonly slot: BrowserSlot
    readonly scope: Scope.Closeable
    /** Its Sessions not yet discarded. */
    open: number
    /** How many Sessions it has started. */
    served: number
    /** Whether it takes no new Sessions, and closes once its open ones end. */
    retired: boolean
    /** Done once it is retired or closing (`Session.browserRetired`, `Session.browserIsRetired`). */
    readonly retiredSignal: Deferred.Deferred<void>
    closing: boolean
    /** Why it was replaced, when it, or its network service, did not answer a check. */
    stoppedAnswering: string | undefined
    /** The ask of its network service a request started (`checkNetworkService`), while it is under way. */
    recheck: Deferred.Deferred<NetworkServiceCheck> | undefined
  }

  /**
   * Where new Sessions of one kind, headless or headed, go: the browser of
   * that kind that takes them, until it is retired or closed, when the next
   * such Session launches another, and the lock under which concurrent
   * Sessions wait for that launch. With every browser of that kind not yet
   * closing, retired ones too, whose open Sessions still load pages, and the
   * last of them replaced for its network service, when and why, as
   * `checkNetworkServiceOf` reads them.
   */
  interface BrowserSlot {
    readonly headed: boolean
    current: Running | undefined
    readonly launching: Semaphore.Semaphore
    readonly running: Set<Running>
    lastNetworkServiceStall: { readonly at: Monotonic.Moment; readonly reason: string } | undefined
  }
  const slots: { readonly headless: BrowserSlot; readonly headed: BrowserSlot } = {
    headless: {
      headed: false,
      current: undefined,
      launching: yield* Semaphore.make(1),
      running: new Set(),
      lastNetworkServiceStall: undefined
    },
    headed: {
      headed: true,
      current: undefined,
      launching: yield* Semaphore.make(1),
      running: new Set(),
      lastNetworkServiceStall: undefined
    }
  }

  /**
   * Closes `browser`, its open Sessions failing, in a fiber of the pool's:
   * closing its scope interrupts its own fibers, such as its checks', and a
   * browser that hangs takes seconds to stop, which no Session waits for.
   * Whether this call closed it: false for one closing already, which its
   * first close marked in the same step as it checked.
   */
  const close = Effect.fn("SessionPool.close")(function*(browser: Running) {
    if (browser.closing) return false
    browser.closing = true
    yield* Deferred.succeed(browser.retiredSignal, undefined)
    if (browser.slot.current === browser) browser.slot.current = undefined
    browser.slot.running.delete(browser)
    yield* Scope.close(browser.scope, Exit.void).pipe(inPool, Effect.forkIn(owner))
    return true
  })

  /**
   * Closes `browser`, whose connection has ended, with a warning, unless it
   * is closing already, as when it was closed for another reason first or
   * the other of the two that discard it has: so it is closed, and the
   * warning logged, once.
   */
  const discardClosed = Effect.fn("SessionPool.discardClosed")(function*(browser: Running) {
    if (yield* close(browser)) yield* Effect.logWarning("The browser connection closed; discarding its Sessions")
  })

  /** Gives `browser` no new Sessions, and closes it once its open ones have ended. */
  const retire = Effect.fn("SessionPool.retire")(function*(browser: Running, reason: string) {
    if (browser.retired) return
    browser.retired = true
    yield* Deferred.succeed(browser.retiredSignal, undefined)
    if (browser.slot.current === browser) browser.slot.current = undefined
    yield* Effect.logInfo("Replacing the browser for new Sessions; it closes once its open ones end").pipe(
      Effect.annotateLogs({ reason, openSessions: browser.open })
    )
    if (browser.open === 0) yield* close(browser)
  })

  // The last check of any browser, as `lastBrowserCheck` gives it.
  let lastCheck: BrowserCheck | undefined
  let lastExit: SeenExit | undefined
  // The Exit IP the last Direct check learned, and when it learned it, which
  // Direct Sessions reuse while it is younger than `directExitIpMaxAgeMs`
  // (`fresh`). Kept by this pool alone, so that no other Engine reads it.
  let directExit: { readonly exitIp: ExitIp.ExitIp; readonly at: Monotonic.Readings } | undefined
  const directExitIpMaxAgeMs = options.directExitIpMaxAgeMs ?? defaultDirectExitIpMaxAgeMs
  // Both clocks, read in one step.
  const readings = Clock.clockWith((clock) => Effect.sync(() => Monotonic.bothOf(clock)))
  /**
   * The Exit IP a Direct Session may reuse now, and the moment its reuse
   * ends, on both clocks. Its age is read on both clocks, and it is
   * reused only while younger on each: the monotonic clock stops while the
   * machine sleeps, after which a laptop may wake on another network, and
   * the wall clock may be stepped back, as by a time sync.
   */
  const reusableDirectExit = Clock.clockWith((clock) =>
    Effect.sync(() => {
      if (directExit === undefined) return undefined
      const { now, wallNow } = Monotonic.bothOf(clock)
      const { at } = directExit
      return now - at.now < directExitIpMaxAgeMs && wallNow - at.wallNow < directExitIpMaxAgeMs
        ? {
          exitIp: directExit.exitIp,
          until: { now: Monotonic.after(at.now, directExitIpMaxAgeMs), wallNow: at.wallNow + directExitIpMaxAgeMs }
        }
        : undefined
    })
  )
  const recordCheck = (browser: Running, result: BrowserCheckResult) =>
    Effect.map(Clock.currentTimeMillis, (at) => {
      lastCheck = { at, headed: browser.slot.headed, result }
    })

  /**
   * Replaces `browser`, which did not answer a check that waited `waitedMs`,
   * or whose network service did not: its connection abandoned, so that
   * closing it waits for no answer, its Sessions' included, and then closed,
   * its open Sessions failing with why.
   */
  const replaceUnanswered = Effect.fn("SessionPool.replaceUnanswered")(function*(
    browser: Running,
    unanswered: "browser" | "networkService",
    waitedMs: number
  ) {
    if (browser.closing) return
    const reason = `${unanswered === "browser" ? "The browser" : "The browser's network service"} ${
      BrowserHealth.unansweredReason(waitedMs)
    }`
    browser.stoppedAnswering = reason
    if (unanswered === "networkService") browser.slot.lastNetworkServiceStall = { at: yield* Monotonic.now, reason }
    yield* Effect.logWarning(
      unanswered === "browser"
        ? "The browser stopped answering; replacing it and discarding its Sessions"
        : "The browser's network service stopped answering; replacing the browser and discarding its Sessions"
    ).pipe(Effect.annotateLogs({ reason: `it ${BrowserHealth.unansweredReason(waitedMs)}` }))
    yield* browser.connection.abandon(reason)
    yield* close(browser)
  })

  /** Checks `browser` every `checkIntervalMs`, until it closes or it, or its network service, stops answering. */
  const watch = (browser: Running) =>
    Effect.sleep(Duration.millis(limits.checkIntervalMs)).pipe(
      // Its memory only while it takes new Sessions: a retired browser only waits for its open ones.
      // Timed, as the check may ask again past long messages: what it reports is the whole of its wait.
      Effect.andThen(
        Effect.suspend(() => BrowserHealth.checkTimed(browser.connection, limits, browser.retired ? undefined : memory))
      ),
      Effect.tap(({ health }) => recordCheck(browser, checkResultOf(health))),
      Effect.tap(({ health, waitedMs }) =>
        health._tag === "Unanswered"
          ? replaceUnanswered(browser, "browser", waitedMs)
          : health._tag === "NetworkServiceUnanswered"
          ? replaceUnanswered(browser, "networkService", waitedMs)
          : health._tag === "Grown"
          ? retire(
            browser,
            `its processes except its renderers take ${
              Math.round(health.bytes / 1024 / 1024)
            } MiB, past the limit of ${limits.maxMemoryMiB} MiB`
          )
          : Effect.void
      ),
      Effect.repeat({
        while: ({ health }) =>
          health._tag !== "Unanswered" && health._tag !== "NetworkServiceUnanswered" && health._tag !== "Disconnected"
      })
    )

  /** What `browser` was replaced for, as `NetworkServiceCheck` gives it, or else that it answered. */
  const checkedBefore = (browser: Running): NetworkServiceCheck =>
    browser.stoppedAnswering === undefined
      ? { _tag: "Answered" }
      : { _tag: "Unanswered", reason: browser.stoppedAnswering }

  /**
   * One ask of `browser`'s network service, within
   * `BrowserHealth.networkServiceRecheck`, the browser replaced when it does
   * not answer. A connection that closes meanwhile gives what the browser
   * was replaced for, as when another check found its network service
   * stuck first and abandoned it, or else `Answered`.
   */
  const recheck = Effect.fn("SessionPool.recheck")(function*(browser: Running) {
    const { answer, waitedMs } = yield* BrowserHealth.recheckNetworkService(browser.connection)
    if (answer === "disconnected") return checkedBefore(browser)
    if (answer === "answered") {
      yield* recordCheck(browser, "answered")
      return { _tag: "Answered" } satisfies NetworkServiceCheck
    }
    yield* recordCheck(browser, "networkServiceUnanswered")
    yield* replaceUnanswered(browser, "networkService", waitedMs)
    return checkedBefore(browser)
  })

  /**
   * `Session.checkNetworkService` for a Session of `browser`: the ask under
   * way, if one is, or a new one in a fiber of the pool's, which the
   * Session's caller only waits for.
   */
  const checkNetworkService = Effect.fn("SessionPool.checkNetworkService")(function*(browser: Running) {
    if (browser.stoppedAnswering !== undefined || browser.closing) return checkedBefore(browser)
    const underWay = browser.recheck
    if (underWay !== undefined) return yield* Deferred.await(underWay)
    // Made and set in one step, so that a request asking meanwhile joins it.
    const asked = Deferred.makeUnsafe<NetworkServiceCheck>()
    browser.recheck = asked
    yield* recheck(browser).pipe(
      Effect.onExit((exit) =>
        Effect.andThen(
          Effect.sync(() => {
            if (browser.recheck === asked) browser.recheck = undefined
          }),
          Deferred.done(asked, exit)
        )
      ),
      inPool,
      Effect.forkIn(owner)
    )
    return yield* Deferred.await(asked)
  })

  const checkNetworkServiceOf = Effect.fn("SessionPool.checkNetworkServiceOf")(
    function*({ headed, since }: { readonly headed: boolean; readonly since: Monotonic.Moment }) {
      const slot = headed ? slots.headed : slots.headless
      const checked = yield* Effect.forEach([...slot.running], checkNetworkService, { concurrency: "unbounded" })
      const found = checked.find((check) => check._tag === "Unanswered")
      if (found?._tag === "Unanswered") return found.reason
      const last = slot.lastNetworkServiceStall
      return last !== undefined && last.at >= since ? last.reason : undefined
    }
  )

  /**
   * The browser of `slot` that takes new Sessions, launched if there is
   * none, with a Session counted on it if `opensSession`: in the same step
   * that finds it, so that no check can retire and close it, with no Session
   * counted, in between. Run under the slot's `launching`, so that
   * concurrent Sessions wait for the launch of the first of them, rather
   * than each launching a browser. The launch is that Session's: should it
   * give up, the launch is stopped, and the next starts another.
   */
  const running = (
    slot: BrowserSlot,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    opensSession: boolean
  ) => {
    const counted = (browser: Running) => {
      if (opensSession) {
        browser.open += 1
        browser.served += 1
      }
      return browser
    }
    return Effect.gen(function*() {
      if (owner.state._tag === "Closed") return yield* Effect.interrupt
      const current = slot.current
      if (current !== undefined) {
        if (!current.connection.hasEnded()) return counted(current)
        // Its connection has ended, but the fiber that follows it has not
        // run yet: a Session that failed on that connection can ask again
        // before then. It is discarded here, as that fiber would discard it,
        // and a new browser launched in its place. Whichever of the two
        // comes first closes it, and the other finds it closing.
        yield* inPool(discardClosed(current))
      }
      const scope = yield* Scope.fork(owner)
      // In a fiber of the pool's, so that a Session that gives up waiting, as
      // when its Fetch runs out of time, does not also wait for the launch to
      // stop, which can take seconds. A browser that had answered is first
      // asked to close, for up to five seconds, and with a stderr file up to
      // thirty more for its last lines. Then its process group is sent the
      // signal to stop, and every member must go: one that outlives that
      // signal holds the stop five seconds before it is killed, and up to one
      // more after. A browser slow to shut down does, and so does a process
      // left a zombie under a PID 1 that reaps no orphans, such as Node in a
      // container.
      const launch = yield* startBrowser(slot.headed).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void),
        inPool,
        Effect.forkIn(owner)
      )
      const started = yield* restore(Fiber.join(launch)).pipe(
        // The scope too, for a launch that ended with a browser as the Session gave up.
        Effect.onInterrupt(() =>
          Effect.forkIn(inPool(Effect.andThen(Fiber.interrupt(launch), Scope.close(scope, Exit.void))), owner)
        )
      )
      if (scope.state._tag === "Closed") return yield* Effect.interrupt
      yield* Telemetry.countBrowsers(1)
      yield* Scope.addFinalizer(scope, Telemetry.countBrowsers(-1))
      const browser = counted({
        ...started,
        slot,
        scope,
        open: 0,
        served: 0,
        retired: false,
        retiredSignal: Deferred.makeUnsafe<void>(),
        closing: false,
        stoppedAnswering: undefined,
        recheck: undefined
      })
      slot.current = browser
      slot.running.add(browser)
      // Owned by the pool, so that closing the browser's scope never
      // interrupts the fiber doing its cleanup.
      yield* browser.connection.closed.pipe(
        Effect.andThen(discardClosed(browser)),
        inPool,
        Effect.forkIn(owner)
      )
      yield* watch(browser).pipe(inPool, Effect.forkIn(scope))
      return browser
    })
  }

  /**
   * A Session's place on the browser of `slot` that takes new Sessions,
   * which keeps it open until the scope closes. The browser is retired once
   * it has started `sessionsPerBrowser`. Waiting for a launch, and the
   * launch, can be interrupted, as when a Fetch runs out of time, without
   * waiting for the launch to stop; the place, once taken, is released with
   * the scope.
   */
  const enter = (slot: BrowserSlot) =>
    slot.launching.withPermits(1)(Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const browser = yield* running(slot, restore, true)
        yield* Telemetry.countSessions(1)
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            browser.open -= 1
            return browser.retired && browser.open === 0 ? close(browser) : Effect.void
          }).pipe(Effect.andThen(Telemetry.countSessions(-1)))
        )
        if (browser.served >= limits.sessionsPerBrowser) {
          yield* retire(browser, `it has started ${browser.served} Sessions, its limit`)
        }
        return browser
      })
    )).pipe(Effect.withSpan("SessionPool.enter", { attributes: { "session.headed": slot.headed } }))

  // The headless browser now, so that a browser that cannot start stops the
  // pool, and so that what it is tells what every Session presents.
  const { xrioBrowser, browserVersion, browserProduct, browserBuild, library: initialLibrary } = yield* slots.headless
    .launching
    .withPermits(1)(
      Effect.uninterruptibleMask((restore) => running(slots.headless, restore, false))
    )
    .pipe(Effect.mapError(asLaunch))
  yield* initialLibrary === undefined
    ? Effect.logInfo("Sessions present this machine: the browser applies no Persona")
    : Effect.logInfo(`Sessions present Personas from a library of ${initialLibrary.length} devices`)
  const presentsPersonas = initialLibrary !== undefined
  yield* warnOfGpuSandbox(machineOs, presentsPersonas)

  const headedOutOfSight = yield* Browser.virtualDisplayAvailable(options.browser.environment)

  // As `checkHeaded` finds, from what the pool found as it started.
  const refuseHeaded = (headed: boolean): Effect.Effect<void, HeadedUnavailable> =>
    headed && machineOs === "linux" && !headedOutOfSight ? Effect.fail(noXvfb) : Effect.void

  // As `fresh` would find it. A route's one other failure is the Proxy Source's own, which `make` checked as it started.
  const refuseCountry = Effect.fn("SessionPool.refuseCountry")(function*(country: CountryCode | undefined) {
    yield* routeFor(proxySource, "check", country).pipe(Effect.catchTag("InvalidProxySource", () => Effect.void))
  })

  /**
   * The devices a Session of `os` draws among from `library` on this machine
   * (`sessionDevices`), with the system it then presents: an operating system
   * asked for (`asked`) that no device of fits, though another system's does,
   * is refused as one the Session cannot present, and a machine no device fits
   * fails the Session.
   */
  const devicesFor = (
    library: ReadonlyArray<PersonaLibrary.Entry>,
    os: PersonaOs,
    asked: boolean
  ): Effect.Effect<
    { readonly os: PersonaOs; readonly entries: ReadonlyArray<PersonaLibrary.Entry> },
    OsUnavailable | PersonaUnavailable
  > => {
    const devices = sessionDevices(library, os, asked, browserHost)
    return devices._tag === "Fits"
      ? Effect.succeed(devices)
      : devices._tag === "OsTooLarge"
      ? Effect.fail(new OsUnavailable({ os, reason: devices.reason }))
      : Effect.fail(new PersonaUnavailable({ reason: devices.reason }))
  }

  // As `fresh` would find it, from the library the pool found as its browser started.
  const initialOses = osesOf(initialLibrary)
  const refuseOs = Effect.fn("SessionPool.refuseOs")(function*(os: PersonaOs | undefined) {
    if (os === undefined) return
    const presented = yield* presentation(os, machineOs, initialOses)
    // An operating system no device of which this machine can back, where another's it can (`sessionDevices`).
    if (initialLibrary !== undefined && presented.persona) {
      yield* devicesFor(initialLibrary, os, true).pipe(Effect.catchTag("PersonaUnavailable", () => Effect.void))
    }
  })

  // Where an Exit IP is, as far as the location database knows, with why
  // the database could not place it, if it could not.
  const placed = Effect.fn("SessionPool.placed")(function*(exitIp: ExitIp.ExitIp | undefined) {
    if (exitIp === undefined) return { location: nowhere, unplaced: undefined }
    return yield* locations.lookup(exitIp.address).pipe(
      Effect.map((location) => ({ location, unplaced: undefined })),
      Effect.catchTag("LocationUnknown", (error) => Effect.succeed({ location: nowhere, unplaced: error.reason }))
    )
  })

  const fresh = Effect.fn("SessionPool.fresh")(
    function*(freshOptions: FreshOptions = {}) {
      yield* refuseHeaded(freshOptions.headed === true)
      // Before a browser is launched for it.
      yield* refuseMacosOnLinux(freshOptions.os)
      // The browser that hosts the Session, asked at its own launch whether it is Xrio Browser, since a launch
      // may start another browser than the pool's first.
      const entered = yield* enter(freshOptions.headed ? slots.headed : slots.headless).pipe(
        Effect.mapError((error) =>
          error._tag === "CdpConnectionClosed"
            ? error
            : new BrowserNotStarted({ reason: `Could not start a browser for the Session: ${launchProblem(error)}` })
        )
      )
      const { connection, library, targets } = entered
      const personaOses = osesOf(library)
      // First, so that a refusal costs no Exit IP.
      const presented = yield* presentation(freshOptions.os, machineOs, personaOses)
      // The devices it draws among, which on a machine too small for every
      // Windows device can be Linux's where no system was asked for
      // (`sessionDevices`), and so the system it presents.
      const devices = library === undefined || !presented.persona
        ? undefined
        : yield* devicesFor(library, presented.os, freshOptions.os !== undefined)
      const os = devices?.os ?? presented.os
      // Its device too, which no place weighs: drawn once, so that each of
      // its checks presents it, and its pages after them.
      const drawn = devices === undefined ? undefined : yield* drawDevice(devices.entries, browserHost)
      const requested = freshOptions.country
      // What every check of the Session presents: its device, in the country
      // asked for, or else the Proxy Source's own, which its exit is most
      // likely in. It has no timezone, since the timezone follows the Exit
      // IP's place, which the check is there to learn: a page the endpoint
      // answers with keeps the browser's own. A Session that presents the
      // machine has the browser's own identity in its checks as in its pages.
      const checkSettings = yield* sessionSettings(entered.xrioBrowser, drawn, requested ?? proxyCountry)
      const opened = yield* Stopwatch.start
      // What is left of the time its checks share, read on the stopwatch of
      // its browser time, which starts with it: a step of the wall clock, as
      // from a time sync, neither cuts a check short nor lengthens it.
      const checkMaxWaitMs = Duration.toMillis(freshOptions.checkMaxWait ?? ExitIp.defaultMaxWait)
      const timeLeftForChecks = Effect.map(opened, (elapsed) => checkMaxWaitMs - elapsed)
      const sessionScope = yield* Scope.Scope
      // Added before anything of the Session's, so that it runs after all of
      // them have closed, and the browser time covers their closing.
      let closedAfterMs: number | undefined
      yield* Scope.addFinalizer(
        sessionScope,
        Effect.map(opened, (elapsed) => {
          closedAfterMs = elapsed
        })
      )
      // Every route the Session opens, those it closes while it chooses its exit included.
      const routes: Array<RelayPort> = []
      const usage: SessionUsage = {
        // Summed as it is read: `Effect.reduce` takes its elements when it is made, before any route has opened.
        transferred: Effect.suspend(() =>
          Effect.reduce(routes, () => 0, (bytes, route) => Effect.map(route.transferred, (more) => bytes + more))
        ),
        browserMs: Effect.suspend(() => closedAfterMs === undefined ? opened : Effect.succeed(closedAfterMs))
      }
      if (freshOptions.countUsage !== undefined) yield* freshOptions.countUsage(usage)

      // A route on a new exit, in a scope of its own so that it can be closed
      // for the next, and the check of its Exit IP in a BrowserContext of its
      // own on the route's port, which presents the Session's device: the
      // same sticky session, while the Session starts without the endpoint's
      // cache, cookies or connections.
      const checkedRoute = Effect.fn("SessionPool.checkedRoute")(function*() {
        // Random, so that each Session leaves from an exit of its own.
        const id = randomBytes(8).toString("hex")
        const scope = yield* Scope.fork(sessionScope)
        const sessionRoute = yield* routeFor(proxySource, id, freshOptions.country)
        const relayPort = yield* relay.open(sessionRoute).pipe(Scope.provide(scope))
        routes.push(relayPort)
        const left = yield* timeLeftForChecks
        const maxWait = Duration.millis(Math.max(0, left))
        const endpoint = options.echoEndpoint ?? ExitIp.defaultEndpoint
        // No check is made that opening its route left no time for: its
        // BrowserContext could not be made and closed in no time.
        const timely = left > 0
        // A Direct Session leaves from the machine's one exit, which an
        // earlier Direct check may have learned recently enough to reuse.
        const reused = direct ? yield* reusableDirectExit : undefined
        const check = reused !== undefined
          ? Effect.succeed<Checked>({ exitIp: reused.exitIp, failure: undefined })
          : timely
          ? Effect.scoped(Effect.gen(function*() {
            const context = yield* BrowserContext.make(connection, {
              proxyServer: relayPort.proxyServer,
              ...(checkSettings === undefined ? {} : { session: checkSettings })
            })
            const exitIp = yield* ExitIp.check(context, { endpoint, maxWait })
            // Kept for reuse as soon as it is learned, never a failure, and
            // aged from now on both clocks.
            if (direct) directExit = { exitIp, at: yield* readings }
            return exitIp
          })).pipe(
            Effect.provideService(Content.Content, content),
            // The check's time covers the whole check, its BrowserContext and
            // page opened and its answer read, not the navigation alone.
            Effect.timeoutOption(maxWait),
            Effect.map((answer): Checked =>
              Option.isSome(answer)
                ? { exitIp: answer.value, failure: undefined }
                : failed("the check took longer than its time", false)
            ),
            Effect.catchTags({
              ExitIpUnknown: (error) => Effect.succeed(failed(error.reason, false)),
              // The browser could not load the endpoint at all: the route failed, not the endpoint.
              NavigationError: (error) => Effect.succeed(failed(error.reason, true)),
              // The browser's failure, not the route's: the Session goes on
              // without an Exit IP, as without any check that learned none.
              PageCrashed: () => Effect.succeed(failed("the check's page crashed", false)),
              CdpTargetGone: () => Effect.succeed(failed("the check's page went away", false))
            })
          )
          : Effect.succeed(failed("no time was left for the check", false))
        // Whether the route carries UDP, asked of its source beside the
        // check, about the check's own host, which the Session reaches
        // anyway, and within the check's time: a source that has not
        // answered by then is taken to carry none.
        const [checked, carriesUdp] = yield* Effect.all(
          [
            check,
            // Asked even with no time left: a Direct route answers without
            // waiting, before a timeout of no time can end the question,
            // and its Session's WebRTC needs that answer.
            relayPort.carriesUdp(probeOf(endpoint)).pipe(
              Effect.timeoutOrElse({ duration: maxWait, orElse: () => Effect.succeed(false) })
            )
          ],
          { concurrency: 2 }
        )
        const { location, unplaced } = yield* placed(checked.exitIp)
        // The location database's country, or else the echo endpoint's.
        const exitCountry = location.country ?? checked.exitIp?.country
        const reusedUntil = reused?.until
        return {
          id,
          scope,
          sessionRoute,
          relayPort,
          carriesUdp,
          ...checked,
          location,
          unplaced,
          exitCountry,
          reusedUntil
        }
      })

      // Why the Session's pages should not leave from `route`'s exit, if they
      // should not: the check could not reach the echo endpoint through it at
      // all, so that its pages would fail as the check did; or its Exit IP is
      // in another country than asked for, which its pages would come from.
      // A Session whose check learned no Exit IP for another reason, or whose
      // country neither the location database nor the echo endpoint gives,
      // keeps its exit, since its pages may well load from the country asked
      // for.
      const otherExitFor = (route: Effect.Success<ReturnType<typeof checkedRoute>>) =>
        route.failure?.unreachable === true
          ? {
            message: "The Session's exit could not reach the IP echo endpoint, so it takes another",
            reason: route.failure.reason
          }
          : requested !== undefined && route.exitCountry !== undefined && route.exitCountry !== requested
          ? {
            message: "The Session's Exit IP is in another country than asked for, so it takes another exit",
            reason: `asked for ${requested}, it is in ${route.exitCountry}`
          }
          : undefined

      // Another exit only through a Proxy Source: a Direct Session has the
      // machine's alone, and can ask for no country. An exit the Session does
      // not keep is closed before its pages can use it, and what it carried
      // still counts, in `usage`.
      const exitsToTry = direct ? 1 : exitsPerSession
      let route = yield* checkedRoute()
      const discard = Effect.fn("SessionPool.discard")(function*(unused: typeof route) {
        yield* Scope.close(unused.scope, Exit.void)
      })
      for (let tried = 1; tried < exitsToTry; tried += 1) {
        const why = otherExitFor(route)
        if (why === undefined || (yield* timeLeftForChecks) <= 0) break
        // Checked before the exit it would replace is closed: one whose check
        // learned no Exit IP, as when it is broken or the check's time ran
        // out first, replaces only an exit whose check learned none either,
        // since an exit that works in another country serves pages better
        // than one not known to work at all. The search goes on from the
        // exit kept, while exits and time are left.
        const next = yield* checkedRoute()
        if (next.exitIp === undefined && route.exitIp !== undefined) {
          yield* warnOf(next.id)(
            "The Session's next exit learned no Exit IP, so it closes that one instead of the one in another country",
            next.failure.reason
          )
          yield* discard(next)
          continue
        }
        yield* warnOf(route.id)(why.message, why.reason)
        yield* discard(route)
        route = next
      }
      const {
        id,
        sessionRoute,
        relayPort,
        exitIp,
        failure,
        carriesUdp,
        location,
        unplaced,
        exitCountry,
        reusedUntil
      } = route
      const { proxyServer } = relayPort
      const warn = warnOf(id)
      if (failure !== undefined) {
        yield* warn(
          "The Session's Exit IP could not be learned, so it keeps the browser's own timezone",
          failure.reason
        )
      } else if (unplaced !== undefined) {
        yield* warn("The Session's Exit IP could not be placed, so it keeps the browser's own timezone", unplaced)
      } else if (location.timezone === undefined) {
        yield* warn("The Session keeps the browser's own timezone", "the location database has none for its Exit IP")
      }
      const settings = yield* sessionSettings(entered.xrioBrowser, drawn, exitCountry, location.timezone)
      const browserContext = settings === undefined
        ? yield* BrowserContext.make(connection, { proxyServer })
        : yield* makeSessionContext(
          connection,
          proxyServer,
          carriesUdp ? { ...settings, proxyCarriesUdp: true } : settings,
          warn
        )
      // What the Session shows of its exit, kept for a client that asks as
      // it would (`lastExit`). Only of a Session asked for no country, whose
      // exit is where such a client's request, which names none, would leave
      // from in a Session of its own.
      if (exitIp !== undefined && requested === undefined) {
        const { now, wallNow } = yield* readings
        lastExit = {
          country: exitCountry,
          route: sessionRoute,
          at: now,
          wallAt: wallNow,
          ...(reusedUntil === undefined ? {} : { until: reusedUntil })
        }
      }
      // All before its first page, so that every target of the Session is
      // followed. The timezone first, so that its follow ends last: while it
      // closes the Session's pages, it still hears its pages and frames go,
      // and gives the timezone again to a process whose holder has gone.
      //
      // Xrio Browser sets a Session's timezone itself, with a Persona or
      // without. The browser may not know a name that this machine's newer
      // ICU does.
      const timezoneGiven = settings === undefined && location.timezone !== undefined
        ? yield* Timezones.give(
          targets,
          browserContext,
          location.timezone,
          (reason) => warn("The Session keeps the browser's own timezone", reason)
        )
        : undefined
      const dialogWait = freshOptions.humanize === true ? yield* Humanize.dialogWaits() : undefined
      // A pop-up a click opens may share its opener's process, which its dialog would hold. Its pages' dialogs
      // are answered by the same answerer, so that they and the pop-ups' take the Session's waits in the order
      // the browser opened them.
      const dialogs = freshOptions.leavesDialogs === true
        ? undefined
        : yield* Page.answerPopUpDialogs(targets, browserContext, dialogWait)
      // The line logged for a target not set up holds what the browser said,
      // unless the Fetch's texts name nothing its own code did not write.
      const followed = yield* targets.follow(browserContext, {
        withoutBrowserText: !(yield* UrlNaming.Current).namesSiteText
      })
      if (requested !== undefined && exitCountry !== requested) {
        yield* exitCountry === undefined
          ? warn("The Session's country could not be confirmed", `asked for ${requested}`)
          : warn(
            "The Session's Exit IP is in another country than asked for",
            `asked for ${requested}, it is in ${exitCountry}`
          )
      }
      yield* Effect.annotateCurrentSpan({
        "session.id": id,
        "session.exitCountry": exitCountry ?? "unknown",
        "session.timezone": location.timezone ?? "unknown"
      })
      // So that a log can compare Sessions by where they leave from and the device they present. Without its
      // name, which is the proxy session in its user name, and without its Exit IP: an address in a log would
      // follow the log wherever it is sent. Only a record: a logger that fails leaves the Session as it was.
      yield* Effect.logInfo("A Session started").pipe(
        Effect.annotateLogs({
          exitCountry: exitCountry ?? "unknown",
          os,
          device: settings?.persona?.id ?? "the machine"
        }),
        Effect.catchCause(() => Effect.void)
      )

      // A page given its timezone through DevTools is frozen before it closes,
      // so that none of its timers runs once its attachments have ended.
      const openPage = Page.open(browserContext, {
        ...(timezoneGiven === undefined ? {} : { beforeClose: timezoneGiven.beforeClose }),
        // Its own dialogs answered after the same wait when the pop-ups' are left to a client.
        ...(dialogs !== undefined ? { dialogs } : dialogWait === undefined ? {} : { dialogWait })
      }).pipe(
        Effect.withSpan("Session.openPage", { attributes: { "session.id": id } })
      )

      const session: Session = {
        id,
        os,
        personaId: settings?.persona?.id,
        browserContext,
        xrioBrowser: entered.xrioBrowser,
        navigatesThrough: entered.navigatesThrough,
        exitIp,
        location,
        exitCountry,
        ...usage,
        targets: followed.targets,
        failed: followed.failed,
        follow: (follower) => targets.follow(browserContext, follower),
        openPage,
        checkNetworkService: Effect.suspend(() => checkNetworkService(entered)),
        browserRetired: Deferred.await(entered.retiredSignal),
        browserIsRetired: Deferred.isDone(entered.retiredSignal)
      }
      return session
    },
    // What a Session acquired is released at once if preparing it fails, not with the caller's scope.
    (effect) => Scopes.releaseOnFailure(effect)
  )

  return SessionPool.of({
    lastBrowserCheck: Effect.sync(() => lastCheck),
    lastExit: Effect.sync(() => lastExit),
    checkNetworkServiceOf,
    xrioBrowser,
    browserVersion,
    browserProduct,
    browserBuild,
    presentsPersonas,
    direct,
    headedOutOfSight,
    refuseHeaded,
    refuseCountry,
    refuseOs,
    fresh
  })
})

/** The Session Pool as a Layer, for the Engine to provide. */
export const layer = (options: SessionPoolOptions) => Layer.effect(SessionPool, make(options))
