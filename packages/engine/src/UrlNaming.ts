// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Effect, Fiber } from "effect"

/**
 * How a Fetch's texts name what it reaches: its error messages and its log
 * lines, and the Relay's lines about the connections of its Session, which the
 * Relay serves in the context of the Fetch that opened the Session. A Fetch
 * whose texts name nothing a site chose is not traced (`FetchOptions`).
 *
 * Two switches turn that tracing off, and they agree. The Fetcher's covers
 * everything such a Fetch runs and opens, its Session's port among them. The
 * Relay's covers a port opened under that naming by any caller, which reads
 * the naming as the Relay does, whoever set it: a caller that sets it
 * without the Fetcher's switch still has its connections untraced.
 */
export interface UrlNaming {
  /** A URL, as the texts name it. */
  readonly url: (url: string) => string
  /**
   * Whether the texts hold what the Engine's own code did not write, beyond
   * the URL the Fetch was asked for, whoever chose it: a site, as the host a
   * page sends it on to, the addresses a name resolves to and the reasons
   * that name them, a response's media type, and what a reader says of a
   * page it could not read; the browser, as what it says of a command it
   * refused or of a target it could not set up; or an endpoint the Engine
   * asks, as the address the IP echo endpoint gave. Which step failed, and
   * the Engine's own codes and counts, are the Engine's, and stay.
   */
  readonly namesSiteText: boolean
}

/**
 * A URL without its query, fragment and credentials, which texts must not
 * record: they can hold tokens. Its scheme is kept, whatever it is, so a
 * `blob:` URL stays one.
 */
const withoutQuery = (url: string) => {
  const parsed = new URL(url)
  parsed.username = ""
  parsed.password = ""
  parsed.search = ""
  parsed.hash = ""
  return parsed.href
}

/** The naming of a Fetch told nothing: each URL without its query, and what others wrote. */
export const byDefault: UrlNaming = { url: withoutQuery, namesSiteText: true }

/**
 * The naming of a Fetch whose URL is its caller's text beyond `origin`, as a
 * search engine's results page's URL holds the query: each URL as that
 * origin, the one it was asked for, and nothing the Engine's own code did
 * not write, since a site the Fetch reaches can write the text into anything
 * it sends, as into the host or the path of a page it redirects to, and what
 * it sends can reach what the browser or another endpoint says.
 */
export const callerText = (origin: string): UrlNaming => ({ url: () => origin, namesSiteText: false })

/** The naming of the Fetch running, {@link byDefault} for a Fetch told nothing, or outside one. */
export const Current = Context.Reference<UrlNaming>("xrio/engine/UrlNaming", { defaultValue: () => byDefault })

/**
 * The naming of the Fetch running, read from the fiber as a text is made, so
 * that every text of the Fetch names alike, wherever it is made, without each
 * of its steps being handed the naming; a fiber the Fetch forks keeps it.
 * Outside a fiber, as in a test that makes an error itself, it is
 * {@link byDefault}: every text a Fetch makes is made in one of its fibers.
 */
const current = () => Fiber.getCurrent()?.getRef(Current) ?? byDefault

/** `url` as the Fetch running names it ({@link Current}). */
export const named = (url: string) => current().url(url)

/**
 * `text`, which the Engine's own code did not write, as a media type, a
 * reader's account of a page or the browser's message is, when the Fetch
 * running names what others wrote ({@link Current}), or else `instead`,
 * nothing by default.
 */
export const siteText = (text: string, instead = "") => current().namesSiteText ? text : instead

/**
 * Annotates `line`, about a connection to `host`, which is a host or an
 * origin, or about a read from it, that failed for `reason`, with the host
 * under `key` and the reason under `reason`; when the Fetch running names
 * nothing sites chose, with neither, the line's message saying what failed:
 * the host can be one a page sent the Fetch to, and a reason can name it or
 * the addresses it resolves to.
 */
export const annotateConnection =
  (key: string, host: string, reason: string) => <A, E, R>(line: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function*() {
      const naming = yield* Current
      return naming.namesSiteText ? yield* Effect.annotateLogs(line, { [key]: host, reason }) : yield* line
    })
