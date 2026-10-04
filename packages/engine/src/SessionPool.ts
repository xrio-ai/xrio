// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio/content"
import type { CountryCode, PersonaOs } from "@xrio/contract"
import { Browser, BrowserContext, type CdpError, Page, Scopes } from "@xrio/driver"
import { Context, type Duration, Effect, Layer, Schema, type Scope } from "effect"
import { randomBytes } from "node:crypto"
import * as ExitIp from "./ExitIp.ts"
import { type Location, LocationDatabase } from "./LocationDatabase.ts"
import { checkRoute, InvalidProxySource, Relay, type RelayUnavailable, type Route } from "./Relay.ts"

/**
 * A Proxy Source that is a gateway (see GLOSSARY.md, "Proxy Source"): one
 * proxy address whose user name chooses the exit. In it, `{session}` becomes
 * a new value for each Session, which gives the Session an Exit IP of its
 * own, and `{country}` the Session's country, in upper case, such as `US`.
 */
export interface ProxySource {
  /** Such as `http://user-country-{country}-session-{session}:password@gateway.example:8000`. */
  readonly url: string
  /** The country of Sessions that ask for none. Needed when the address holds `{country}`. */
  readonly defaultCountry?: CountryCode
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

/** What a Fresh Session must be. */
export interface FreshOptions {
  /** The country its Exit IP should be in. Its timezone follows the Exit IP. */
  readonly country?: CountryCode
  /** How long the check of its Exit IP may take; 20 seconds if not given. Past it, the Session goes on without one. */
  readonly checkMaxWait?: Duration.Input
}

/** A Session, ready for its pages. */
export interface Session {
  /** The Session's own name, which is also the `{session}` of its Proxy Source address. */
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

/** The route cannot choose the country asked for: Sessions go Direct, or the Proxy Source's address has no `{country}`. */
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
 * The Route of a Session called `session`: Direct without a Proxy Source, or
 * the Proxy Source's address with `{session}` and `{country}` filled in.
 * Fails when `country` is asked for and the route cannot choose one.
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
  const chosen = source.url.includes("{country}") ? country ?? source.defaultCountry : undefined
  if (country !== undefined && chosen === undefined) {
    return yield* new CountryUnavailable({
      country,
      reason: "the Proxy Source's address has no {country} to choose one with"
    })
  }
  const url = source.url.replaceAll("{session}", session).replaceAll("{country}", chosen ?? "")
  return { _tag: "ProxySource", url } satisfies Route
})

// What a browser on this machine presents, before Personas.
const machineOs: PersonaOs = process.platform === "win32"
  ? "windows"
  : process.platform === "darwin"
  ? "macos"
  : "linux"

const nowhere: Location = { country: undefined, city: undefined, timezone: undefined }

/** Builds the Session Pool and starts its browser, which stops when the scope closes. */
export const make = Effect.fn("SessionPool.make")(function*(options: SessionPoolOptions) {
  const relay = yield* Relay
  const locations = yield* LocationDatabase
  const content = yield* Content.Content
  const { proxySource } = options

  if (proxySource !== undefined) {
    if (proxySource.url.includes("{country}") && proxySource.defaultCountry === undefined) {
      return yield* new InvalidProxySource({ reason: "the address holds {country}, so it needs a default country" })
    }
    // Now, so that a mistake shows before the browser starts, not with the first Session.
    yield* Effect.flatMap(routeFor(proxySource, "check", undefined), checkRoute)
    if (!proxySource.url.includes("{session}")) {
      yield* Effect.logWarning(
        "The Proxy Source's address has no {session}: Sessions may share an Exit IP, or see it change at a rotating gateway"
      )
    }
  }

  const { connection } = yield* Browser.launch({ ...options.browser, webRtcPolicy: "disable_non_proxied_udp" })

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
})

/** The Session Pool as a Layer, for the Engine to provide. */
export const layer = (options: SessionPoolOptions) => Layer.effect(SessionPool, make(options))
