// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release list: the public list of Xrio Browser builds, which the
 * Engine's daily release check reads, asked for over this machine's own
 * connection with nothing about its user in the request.
 */
import { type Duration, Effect, Schema, type Scope } from "effect"
import { type ClientRequest, type IncomingMessage, request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"

/**
 * Whether `hostname`, as the URL Standard writes a URL's host, is this
 * machine's loopback address: an IPv4 address in 127.0.0.0/8, or `[::1]`.
 * A name such as `localhost` is not, since a name can be made to resolve
 * elsewhere.
 */
const isLoopback = (hostname: string) => hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname)

const releaseListUrlFilter = Schema.makeFilter((value: string) => {
  if (value !== value.trim()) return "Expected a URL without surrounding whitespace"
  const url = URL.parse(value)
  if (url === null) return "Expected an absolute URL"
  if (url.username !== "" || url.password !== "") return "Expected a URL without a user name or password"
  // Plain http elsewhere would let whoever is on the way change the list.
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))) return undefined
  return "Expected an https URL, or an http one to this machine's loopback address"
})

/**
 * The address of a release list: an https URL, or an http one to this
 * machine's loopback address, as for a mirror on the same machine, without
 * a user name or password.
 */
export const ReleaseListUrl = Schema.String.check(releaseListUrlFilter).pipe(Schema.brand("ReleaseListUrl"))
export type ReleaseListUrl = typeof ReleaseListUrl.Type

/**
 * A build's version, as Chromium numbers its releases: four whole numbers,
 * major first, such as `156.0.8078.80`.
 */
export const BuildVersion = Schema.String.check(
  Schema.isPattern(/^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){3}$/u, {
    message: "Expected a version of four whole numbers, such as 156.0.8078.80"
  })
)

/** The four numbers of `version`, major first. */
const numbersOf = (version: string) => version.split(".").map(Number)

/** The major version of `version`, its first number. */
export const majorOf = (version: string): number => numbersOf(version)[0] ?? 0

/** Whether `version` is newer than `than`, comparing their numbers in order. */
export const isNewer = (version: string, than: string): boolean => {
  const [a, b] = [numbersOf(version), numbersOf(than)]
  for (let index = 0; index < a.length; index++) {
    const [x = 0, y = 0] = [a[index], b[index]]
    if (x !== y) return x > y
  }
  return false
}

/** One build of Xrio Browser. */
export const Build = Schema.Struct({
  version: BuildVersion,
  /** Whether the build fixes a security issue, as each weekly Chromium update does. */
  security: Schema.Boolean,
  /**
   * Its downloads, by platform as Node names it, the system and the
   * processor joined by a dash, such as `linux-x64` or `darwin-arm64`. What
   * each holds is read by what installs it, so that the check keeps working
   * whatever a download comes to hold.
   */
  downloads: Schema.Record(Schema.String, Schema.Unknown)
})
export type Build = typeof Build.Type

/**
 * The release list. Fields it gains later, such as a build's signature, are
 * read by the Engine that knows them and left alone by one that does not.
 */
export const ReleaseList = Schema.Struct({ builds: Schema.Array(Build) })
export type ReleaseList = typeof ReleaseList.Type

/** This machine's platform, as the list names a download's: such as `linux-x64`. */
export const thisPlatform = (): string => `${process.platform}-${process.arch}`

/** The versions of the security builds of `list` that have a download for `platform`. */
export const securityVersions = (list: ReleaseList, platform: string): ReadonlyArray<string> =>
  list.builds.flatMap((build) => build.security && Object.hasOwn(build.downloads, platform) ? [build.version] : [])

/** The newest of `versions` that `keep` keeps, if any. */
const newestOf = (versions: ReadonlyArray<string>, keep: (version: string) => boolean) =>
  versions.filter(keep).reduce<string | undefined>(
    (newest, version) => newest === undefined || isNewer(version, newest) ? version : newest,
    undefined
  )

/**
 * Which of `versions`, security builds, are newer than `current`: the newest
 * of its major version, which replaces it, and the newest of a later major
 * version, which needs the `xrio` release made for it, since its Persona
 * library and patches fit that browser.
 */
export const newerThan = (versions: ReadonlyArray<string>, current: string) => ({
  sameMajor: newestOf(versions, (version) => majorOf(version) === majorOf(current) && isNewer(version, current)),
  laterMajor: newestOf(versions, (version) => majorOf(version) > majorOf(current))
})

/**
 * A release list cannot be read: it cannot be reached, answered other than
 * 200, or sent something that is no release list. The reason never quotes
 * the URL's path or query; Node's own messages, which it passes on, can
 * name its host and port, as `connect ECONNREFUSED 127.0.0.1:8080` does.
 */
export class ReleaseUnavailable extends Schema.TaggedError<ReleaseUnavailable>()("ReleaseUnavailable", {
  reason: Schema.String
}) {}

const unavailable = (reason: string) => new ReleaseUnavailable({ reason })

/**
 * The headers every request sends, and no others: the host, which HTTP
 * needs, and that the connection closes after its one request. So the
 * request says nothing of the machine, the user or the Engine: no user
 * agent, version, cookie, language or identifier.
 */
export const sentHeaders = ["Host", "Connection"] as const

/**
 * One GET of `url`, its response once its headers have come, open until the
 * scope closes. Waiting for them can be interrupted, which destroys the
 * request, as at a timeout or as the Engine closes.
 */
const get = (url: URL): Effect.Effect<IncomingMessage, ReleaseUnavailable, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<{ readonly outbound: ClientRequest; readonly response: IncomingMessage }, ReleaseUnavailable>(
      (resume) => {
        const headers: Record<(typeof sentHeaders)[number], string> = { Host: url.host, Connection: "close" }
        // Without an agent, so that no connection is kept or shared, and
        // with no host of Node's own, so that it sends just these.
        const outbound = (url.protocol === "https:" ? httpsRequest : httpRequest)(
          url,
          { agent: false, headers, setHost: false },
          (response) => resume(Effect.succeed({ outbound, response }))
        )
        outbound.on("error", (error) => resume(Effect.fail(unavailable(error.message))))
        outbound.end()
        return Effect.sync(() => outbound.destroy())
      }
    ),
    ({ outbound }) => Effect.sync(() => outbound.destroy()),
    { interruptible: true }
  ).pipe(Effect.map(({ response }) => response))

// A list of every build for years, with its downloads, takes a few hundred
// kilobytes; a longer answer is not one.
const maxListBytes = 1024 * 1024

/** How long the list may take to answer by default, and again to send its answer. */
export const defaultMaxWait: Duration.Input = "30 seconds"

/** The whole body of `response`, failing past `maxBytes`. */
const bodyOf = (response: IncomingMessage, maxBytes: number) =>
  Effect.callback<Buffer, ReleaseUnavailable>((resume) => {
    const chunks: Array<Buffer> = []
    let length = 0
    response.on("data", (chunk: Buffer) => {
      length += chunk.length
      if (length > maxBytes) {
        response.destroy()
        resume(Effect.fail(unavailable(`its answer is longer than ${maxBytes} bytes`)))
        return
      }
      chunks.push(chunk)
    })
    response.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))))
    response.on("error", (error) => resume(Effect.fail(unavailable(error.message))))
    return Effect.sync(() => response.destroy())
  })

const decodeList = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseList))

/**
 * Reads the release list at `url`, within `maxWait`, the default if not
 * given, for its answer to begin and again for it to end. It is read where
 * it is named: a redirect is refused, so that the server cannot have the
 * request carry back anything of its own, such as an identifier in a path.
 */
export const read = Effect.fn("ReleaseList.read")(
  function*(url: ReleaseListUrl, maxWait: Duration.Input = defaultMaxWait) {
    const response = yield* get(new URL(url)).pipe(
      Effect.timeoutOrElse({ duration: maxWait, orElse: () => Effect.fail(unavailable("it did not answer in time")) })
    )
    const status = response.statusCode ?? 0
    if (status !== 200) {
      return yield* unavailable(
        status >= 300 && status < 400
          ? `it answered ${status}, a redirect, which a release list may not answer: name the URL it is at`
          : `it answered ${status}`
      )
    }
    const body = yield* bodyOf(response, maxListBytes).pipe(
      Effect.timeoutOrElse({
        duration: maxWait,
        orElse: () => Effect.fail(unavailable("its answer did not end in time"))
      })
    )
    // The schema's own message, which names the field and never the list's URL.
    return yield* decodeList(body.toString("utf8")).pipe(
      Effect.mapError((error) => unavailable(`its answer is no release list: ${error.message}`))
    )
  },
  Effect.scoped
)
