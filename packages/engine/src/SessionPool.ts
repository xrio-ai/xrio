// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import { CountryCode, type PersonaOs } from "@xrio/contract"
import { Browser, BrowserContext, type CdpError, Page, Scopes } from "@xrio/driver"
import { Context, type Duration, Effect, Layer, Schema, type Scope } from "effect"
import { randomBytes } from "node:crypto"
import * as BrowserRun from "./BrowserRun.ts"
import * as ExitIp from "./ExitIp.ts"
import { type Location, LocationDatabase } from "./LocationDatabase.ts"
import { checkRoute, InvalidProxySource, Relay, type RelayUnavailable, type Route } from "./Relay.ts"
import type * as StorageState from "./StorageState.ts"

/**
 * A Proxy Source: one proxy, of any kind, whose user name
 * chooses a sticky session with `-session-` and, if the proxy can, the
 * country with `-country-` and a two-letter code. Each Session
 * gets the proxy with a `-session-` value of its own, and so an Exit IP of
 * its own, and the country it asks for; one that asks for none keeps the
 * proxy's own.
 */
export interface ProxySource {
  /** Such as `http://user-country-us-session-a1b2c3:password@proxy.example:8000`. */
  readonly url: string
}

/** How to build the Session Pool. */
export interface SessionPoolOptions {
  /**
   * The browser Sessions run in. Its WebRTC policy is Chrome's against
   * non-proxied UDP: every Session goes through the Relay, Direct ones
   * included, so WebRTC never goes around it.
   */
  readonly browser: Omit<Browser.LaunchOptions, "webRtcPolicy">
  /** Where Sessions leave from; Direct, from this machine's own address, without one. */
  readonly proxySource?: ProxySource
  /** The IP echo endpoint; the default one if not given. */
  readonly echoEndpoint?: string
}

/** Internal Linux configuration for a Session Pool whose Browser is durably owned. */
export const OwnedOptions = Schema.Struct({
  ...BrowserRun.Options.fields,
  browser: Schema.Struct({
    executablePath: BrowserRun.Options.fields.browser.fields.executablePath,
    headless: BrowserRun.Options.fields.browser.fields.headless,
    screen: BrowserRun.Options.fields.browser.fields.screen,
    environment: BrowserRun.Options.fields.browser.fields.environment
  }),
  proxySource: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
  echoEndpoint: Schema.optionalKey(Schema.String)
})

/** Complete configuration for one Fresh Session in its own owned Browser process. */
export const OwnedFreshOptions = Schema.Struct({
  ...OwnedOptions.fields,
  /** Requested Exit IP country, admitted before native Browser allocation. */
  country: Schema.optionalKey(CountryCode),
  /** Exit IP check wait, from 1 through 300,000 milliseconds; 20,000 if omitted. */
  checkMaxWaitMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 })))
})

/** Invalid owned Session Pool configuration was refused before Browser allocation. */
export class SessionPoolConfigurationError extends Schema.TaggedError<SessionPoolConfigurationError>()(
  "SessionPoolConfigurationError",
  { reason: Schema.String }
) {}

/** Owned Session Pool configuration, route or Browser lifetime failure. */
export type OwnedSessionPoolError =
  | SessionPoolConfigurationError
  | CountryUnavailable
  | InvalidProxySource
  | BrowserRun.BrowserRunError

/** What a Fresh Session must be. */
export interface FreshOptions {
  /** The country its Exit IP should be in. Its timezone follows the Exit IP. */
  readonly country?: CountryCode
  /** How long the check of its Exit IP may take; 20 seconds if not given. Past it, the Session goes on without one. */
  readonly checkMaxWait?: Duration.Input
}

/** A Session, ready for its pages. */
export interface Session {
  /** The Session's own name, which is also the `-session-` value in its proxy's user name. */
  readonly id: string
  /** The operating system its Persona presents: until Personas exist, the machine's own. */
  readonly os: PersonaOs
  /** Where the Session's pages live. A page opened here directly, rather than with `openPage`, keeps the browser's own timezone. */
  readonly browserContext: BrowserContext.BrowserContext
  /** The Exit IP, unless the check could not learn it. */
  readonly exitIp: ExitIp.ExitIp | undefined
  /** Where the Exit IP is, as far as the location database knows. */
  readonly location: Location
  /** The Exit IP's country: the location database's, or else the echo endpoint's. */
  readonly exitCountry: CountryCode | undefined
  /** The bytes sent and received through the Session's route so far, the check of its Exit IP included. */
  readonly transferred: Effect.Effect<number>
  /**
   * Opens a page in the Session, showing its scripts the Session's timezone.
   * Closing the scope closes the page. Pages that a site opens itself, such
   * as pop-ups, keep the browser's own timezone, until Xrio Browser sets it
   * for a whole BrowserContext.
   */
  readonly openPage: Effect.Effect<Page.Page, CdpError, Scope.Scope>
}

/** The route cannot choose the country asked for: Sessions go Direct, or the proxy's user name has no `-country-`. */
export class CountryUnavailable extends Schema.TaggedError<CountryUnavailable>()("CountryUnavailable", {
  country: Schema.String,
  reason: Schema.String
}) {}

/** Hands out Sessions. */
export class SessionPool extends Context.Service<SessionPool, {
  /**
   * A Fresh Session: its own BrowserContext, behind its own port
   * on the Relay, with its Exit IP checked and its timezone taken
   * from where the Exit IP is. Closing the scope discards it.
   *
   * A Session whose Exit IP or timezone cannot be learned is still handed
   * out, with a warning, since its pages may well load: then its pages keep
   * the browser's own timezone.
   */
  readonly fresh: (
    options?: FreshOptions
  ) => Effect.Effect<Session, CountryUnavailable | InvalidProxySource | RelayUnavailable | CdpError, Scope.Scope>
}>()("xrio/engine/SessionPool") {}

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

// What a browser on this machine presents, before Personas.
const machineOs: PersonaOs = process.platform === "win32"
  ? "windows"
  : process.platform === "darwin"
  ? "macos"
  : "linux"

const nowhere: Location = { country: undefined, city: undefined, timezone: undefined }

type SourceOptions = Pick<SessionPoolOptions, "proxySource" | "echoEndpoint">
interface Resources {
  readonly relay: Relay["Service"]
  readonly locations: LocationDatabase["Service"]
  readonly content: Content.Content["Service"]
}

const prepare = Effect.fn("SessionPool.prepare")(function*(options: SourceOptions) {
  const relay = yield* Relay
  const locations = yield* LocationDatabase
  const content = yield* Content.Content
  if (options.proxySource !== undefined) {
    // Invalid routes must fail before either Browser lifetime can allocate.
    yield* routeFor(options.proxySource, "check", undefined)
  }
  return { relay, locations, content } satisfies Resources
})

const forBrowser = (options: SourceOptions, browser: Browser.Browser, resources: Resources) => {
  const { relay, locations, content } = resources
  const { proxySource } = options
  const { connection } = browser
  const fresh = Effect.fn("SessionPool.fresh")(
    function*(freshOptions: FreshOptions = {}) {
      // Random, so that each Session leaves from an exit of its own.
      const id = randomBytes(8).toString("hex")
      const warn = (message: string, reason: string) =>
        Effect.logWarning(message).pipe(Effect.annotateLogs({ session: id, reason }))
      const relayPort = yield* Effect.flatMap(routeFor(proxySource, id, freshOptions.country), relay.open)
      const { proxyServer } = relayPort

      // In a BrowserContext of its own on the Session's port: the same route
      // and sticky session, while the Session starts without the endpoint's
      // cache, cookies or connections.
      const unknownExitIp = (reason: string) =>
        Effect.as(
          warn("The Session's Exit IP could not be learned, so it keeps the browser's own timezone", reason),
          undefined
        )
      const exitIp = yield* Effect.scoped(
        Effect.flatMap(BrowserContext.make(connection, { proxyServer }), (context) =>
          ExitIp.check(context, {
            ...(options.echoEndpoint === undefined ? {} : { endpoint: options.echoEndpoint }),
            ...(freshOptions.checkMaxWait === undefined ? {} : { maxWait: freshOptions.checkMaxWait })
          }))
      ).pipe(
        Effect.provideService(Content.Content, content),
        Effect.catchTags({
          ExitIpUnknown: (error) => unknownExitIp(error.reason),
          NavigationError: (error) => unknownExitIp(error.reason),
          PageCrashed: () => unknownExitIp("the check's page crashed")
        })
      )
      const location = exitIp === undefined ? nowhere : yield* locations.lookup(exitIp.address).pipe(
        Effect.tap((found) =>
          found.timezone === undefined
            ? warn("The Session keeps the browser's own timezone", "the location database has none for its Exit IP")
            : Effect.void
        ),
        Effect.catchTag(
          "LocationUnknown",
          (error) =>
            Effect.as(
              warn("The Session's Exit IP could not be placed, so it keeps the browser's own timezone", error.reason),
              nowhere
            )
        )
      )
      const browserContext = yield* BrowserContext.make(connection, { proxyServer })

      const requested = freshOptions.country
      const exitCountry = location.country ?? exitIp?.country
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

      const { timezone } = location
      const openPage = Scopes.releaseOnFailure(Effect.gen(function*() {
        const page = yield* Page.open(browserContext)
        if (timezone !== undefined) {
          // A name this machine's ICU knows that the browser's older one may not.
          yield* Page.setTimezone(page, timezone).pipe(
            Effect.catchTag(
              "CdpProtocolError",
              (error) => warn("The page keeps the browser's own timezone", error.message)
            )
          )
        }
        return page
      })).pipe(Effect.withSpan("Session.openPage", { attributes: { "session.id": id } }))

      const session: Session = {
        id,
        os: machineOs,
        browserContext,
        exitIp,
        location,
        exitCountry,
        transferred: relayPort.transferred,
        openPage
      }
      return session
    },
    // What a Session acquired is released at once if preparing it fails, not with the caller's scope.
    (effect) => Scopes.releaseOnFailure(effect)
  )

  return SessionPool.of({ fresh })
}

/** Builds the Session Pool and starts its browser, which stops when the scope closes. */
export const make = Effect.fn("SessionPool.make")(function*(options: SessionPoolOptions) {
  const resources = yield* prepare(options)
  const browser = yield* Browser.launch({ ...options.browser, webRtcPolicy: "disable_non_proxied_udp" })
  return forBrowser(options, browser, resources)
})

/**
 * Use a real Session Pool under durable Browser ownership. The operation's Session
 * scopes close before native writer retirement and checked profile removal. The
 * WebRTC policy that protects Relay routing is mandatory; callers cannot relax it.
 * Session BrowserContexts retain the current storage behavior; individual scoped disposal
 * does not establish disk cleanup. The Session Pool and its Sessions are valid
 * only within this callback and must not escape its scope. A value returns only
 * after joined Browser cleanup; failures and interruption retain the BrowserRun
 * contract's observable causes.
 */
export const use: <A, E, R>(
  input: typeof OwnedOptions.Type,
  operation: (pool: SessionPool["Service"]) => Effect.Effect<A, E, R>
) => Effect.Effect<
  BrowserRun.Result<A>,
  OwnedSessionPoolError | E,
  Relay | LocationDatabase | Content.Content | StorageState.StorageState | Exclude<R, Scope.Scope>
> = Effect.fn("SessionPool.use")(function*<A, E, R>(
  input: typeof OwnedOptions.Type,
  operation: (pool: SessionPool["Service"]) => Effect.Effect<A, E, R>
) {
  const options = yield* Schema.decodeUnknownEffect(OwnedOptions, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new SessionPoolConfigurationError({ reason: "Invalid owned Session Pool configuration" }))
  )
  const resources = yield* prepare(options)
  const { proxySource, echoEndpoint, ...lifetime } = options
  return yield* BrowserRun.use({
    ...lifetime,
    browser: { ...lifetime.browser, webRtcPolicy: "disable_non_proxied_udp" }
  }, (browser) =>
    operation(forBrowser(
      {
        ...(proxySource === undefined ? {} : { proxySource }),
        ...(echoEndpoint === undefined ? {} : { echoEndpoint })
      },
      browser,
      resources
    )))
})

/**
 * Use one Fresh Session in its own durably owned Browser process. The callback
 * receives no shared Session Pool. Its scope and the whole Browser's native
 * retirement/removal finish before a value returns; failures and interruption
 * retain the BrowserRun contract. The Session must remain inside the callback.
 * This retains current off-the-record preparation, not the disk-storage candidate.
 * Complete configuration and country routing are admitted before allocation.
 * Optional Browser work budgeting includes preparation and the caller's work.
 */
export const useFresh: <A, E, R>(
  input: typeof OwnedFreshOptions.Type,
  operation: (session: Session) => Effect.Effect<A, E, R>
) => Effect.Effect<
  BrowserRun.Result<A>,
  OwnedSessionPoolError | RelayUnavailable | CdpError | E,
  Relay | LocationDatabase | Content.Content | StorageState.StorageState | Exclude<R, Scope.Scope>
> = Effect.fn("SessionPool.useFresh")(function*<A, E, R>(
  input: typeof OwnedFreshOptions.Type,
  operation: (session: Session) => Effect.Effect<A, E, R>
) {
  const options = yield* Schema.decodeUnknownEffect(OwnedFreshOptions, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new SessionPoolConfigurationError({ reason: "Invalid owned Fresh Session configuration" }))
  )
  const { country, checkMaxWaitMillis, ...poolOptions } = options
  if (country !== undefined) yield* routeFor(options.proxySource, "check", country)
  return yield* use(
    poolOptions,
    (pool) =>
      Effect.flatMap(
        pool.fresh({
          ...(country === undefined ? {} : { country }),
          ...(checkMaxWaitMillis === undefined ? {} : { checkMaxWait: checkMaxWaitMillis })
        }),
        operation
      )
  )
})

/** The Session Pool as a Layer, for the Engine to provide. */
export const layer = (options: SessionPoolOptions) => Layer.effect(SessionPool, make(options))
