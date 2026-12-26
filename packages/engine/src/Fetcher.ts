// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import {
  BrowserContext,
  CallerText,
  CdpConnectionClosed,
  type CdpError,
  CdpTargetGone,
  Connection,
  Page,
  type Protocol,
  Targets
} from "@xrio-ai/driver"
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  References,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
  Struct
} from "effect"
import { constants } from "node:buffer"
import { randomUUID } from "node:crypto"
import {
  ActionFailed,
  Blocked,
  BlockVerdict,
  type Cost as FetchCost,
  cutScriptError,
  drawnCaptchaWaitMsByDefault,
  type EndedPage,
  FailureMeta,
  failureMetaOf,
  type FetchData,
  FetchRequest,
  type FetchResponse,
  type FetchUrlsRequest,
  type FetchUrlsResponse,
  ForbiddenTarget,
  type Format,
  HttpUrl,
  Internal,
  InvalidRequest,
  maxFormatsLength,
  maxScreenshotLength,
  maxScreenshotsLength,
  type Meta,
  NavigationFailed,
  type RequestMeta,
  type ResolvedMode,
  type RetryAction,
  type Screenshot as ScreenshotData,
  type ScreenshotArea,
  type ScriptResult,
  Timeout,
  toErrorBody,
  type Verdict as VerdictName,
  Verdict as Verdicts,
  type Warning
} from "xrio-contract"
import * as Action from "./Action.ts"
import { Cache } from "./Cache.ts"
import * as CompleteReadInputs from "./CompleteReadInputs.ts"
import * as CompleteReadSchedule from "./CompleteReadSchedule.ts"
import {
  BodyEndLevel,
  bodyEndScoreOf,
  type CheckedScore,
  type CompleteReadScore,
  memoryInputsOf,
  memoryScoreOf,
  returnsAt,
  returnsAtSecondLookAt,
  returnsWithMemoryAt
} from "./CompleteReadScore.ts"
import * as CompleteReadSecondLook from "./CompleteReadSecondLook.ts"
import * as Cost from "./Cost.ts"
import type { DiagnosticOptions, DiagnosticResult } from "./Diagnostic.ts"
import * as DrawnPage from "./DrawnPage.ts"
import { defaultMaxBodyMiB } from "./EngineSettings.ts"
import { checkTarget, Guard } from "./Guard.ts"
import * as HeldRead from "./HeldRead.ts"
import * as Monotonic from "./Monotonic.ts"
import * as NextAction from "./NextAction.ts"
import type { PersonaUnavailable } from "./PersonaSelection.ts"
import { autoModes, type EarlyReadMark, type PlaybookFailed, Playbooks } from "./Playbook.ts"
import {
  answeredOnce,
  type DocumentAnswers,
  documentAnswers,
  NoTurnInTime,
  type Place,
  Politeness,
  type Responded,
  type Turn,
  turnAfter
} from "./Politeness.ts"
import { recorded, together } from "./Recorded.ts"
import type { InvalidProxySource, RelayUnavailable } from "./Relay.ts"
import { remade } from "./Remade.ts"
import * as Screenshot from "./Screenshot.ts"
import type { PageLeftOpen } from "./SearchSessions.ts"
import {
  BrowserNotStarted,
  type CountryUnavailable,
  type HeadedUnavailable,
  type OsUnavailable,
  refuseMacosOnLinux,
  type Session,
  SessionPool,
  type SessionUsage
} from "./SessionPool.ts"
import * as Site from "./Site.ts"
import * as Stopwatch from "./Stopwatch.ts"
import { CurrentLockCutoff } from "./Storage.ts"
import * as Telemetry from "./Telemetry.ts"
import * as TimeLimit from "./TimeLimit.ts"
import * as UrlNaming from "./UrlNaming.ts"
import * as Verdict from "./Verdict.ts"
import * as WaitCondition from "./WaitCondition.ts"

/** Runs `effect` with the log annotations it would have, but for a request's id (`requestId`). */
const withoutRequestId = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function*() {
    const { requestId: _requestId, ...others } = yield* References.CurrentLogAnnotations
    return yield* effect.pipe(Effect.provideService(References.CurrentLogAnnotations, others))
  })

/** The errors a Fetch can end with after one of its attempts began, which then carry the `meta` of how it ran. */
const ErrorAfterAttempts = Schema.Union([InvalidRequest, Blocked, NavigationFailed, Timeout, ActionFailed, Internal])
type ErrorAfterAttempts = typeof ErrorAfterAttempts.Type

/**
 * The errors a Fetch can end with: `ForbiddenTarget` only before any attempt
 * began, and the others before or after one, with `meta` only after.
 */
export type FetchError = ErrorAfterAttempts | ForbiddenTarget

/** How to run a Fetch. */
export interface FetchOptions {
  /**
   * The request's id, a new one if not given. For a Fetch of one URL, in
   * `meta`, on every log line and span of the Fetch, so that an interface can
   * also report it with an error; for one of several, in the response's
   * `meta` alone, since each page has an id of its own.
   */
  readonly requestId?: string
  /**
   * The request's URL is its caller's text beyond its origin, as a search
   * engine's results page's URL holds the query, so the Fetch's error
   * messages and log lines, and the Relay's lines about its Session's
   * connections, name the origin it was asked for and nothing more of any
   * URL, a page it was redirected to included, and nothing else a site
   * chose, such as a host it sends the Fetch to, a media type or a reader's
   * account of a page, since a site can write that text into any of it. Such
   * a Fetch, and what it opens, is not traced: a span that fails holds its
   * error with every field, whatever its message says. One run under a
   * naming that already names nothing sites chose (`UrlNaming.Current`)
   * keeps it, and names that naming's origin in place of its own: so that a
   * caller whose Fetch's URL a site wrote the caller's text into, as into
   * its host by a redirect, names the origin the caller asked for. A Fetch
   * not told so names a URL without its query, fragment and credentials.
   */
  readonly urlHoldsCallerText?: boolean
  /**
   * When the Fetch's live load ends, on the monotonic clock, if that is
   * sooner than its `timeoutMs` allows: for a caller that gives the Fetch a
   * share of its own time, counted from before the Fetch began, which
   * `timeoutMs`, counted from the live load's start, after the Fetch's
   * checks, cannot hold it to. The load ends then as it does at the end of
   * its `timeoutMs`, with what it used in its error's `meta`. Its page is
   * held to that end too, less what `timeoutMs` keeps after the page
   * (`pageDeadlineBy`), and its turn among its Site's requests checked
   * against that moment, which its caller can work out beforehand.
   */
  readonly endsBy?: Monotonic.Moment
}

/** How a Fetch of one page shares its first attempt's Session with its caller. */
export interface LentSessionOptions {
  /**
   * What the Fetch's caller gives its first attempt, when that attempt is
   * in `http` Mode (`LentSession`): a Session the caller holds, in place of
   * the Fresh Session the attempt would prepare, or else a taker of the
   * Fresh Session the attempt prepares as without it. Every later attempt
   * prepares a Fresh Session as without it, and so does an escalation from
   * that attempt, which never keeps its Session.
   */
  readonly session?: LentSession
}

/**
 * A Fetch's first attempt's Session, shared with its caller, its lender
 * (`LentSessionOptions.session`), which closes it.
 */
export interface LentSession {
  /**
   * The Session the lender holds, which `ready` readies for the attempt, its
   * pages' state cleared, giving `countUsage` what it uses from then, as a
   * Fresh Session's preparation gives it. The attempt readies it where it
   * would prepare a Fresh Session, waits for it until its page's time ends,
   * and closes its page and nothing more of it. Its page's start, as a
   * Fresh Session's, waits for the interval since its Site's last start.
   * One whose readying fails, as
   * when its browser has gone or an earlier page of it is still open, leaves
   * the attempt to prepare a Fresh Session in the time left, which it hands
   * to `adopt`.
   */
  readonly held?: {
    readonly ready: (
      countUsage: (usage: SessionUsage) => Effect.Effect<void>
    ) => Effect.Effect<Session, CdpError | PageLeftOpen>
  }
  /**
   * Told what the attempt's Session uses, the held one readied or the Fresh
   * Session prepared, as the Fetch's own cost counts it: for a lender that
   * counts it when the Fetch ends before its attempt began, whose error then
   * carries no `meta` to count it in.
   */
  readonly countUsage?: (usage: SessionUsage) => Effect.Effect<void>
  /**
   * Given the Fresh Session the attempt prepared, once ready, as the
   * attempt's close closes its page and turn, with the scope that closes it,
   * which the Fetch then never closes: what the lender keeps or closes. A
   * Fetch stopped at its own time closes its attempt after it has answered,
   * so this can come after the Fetch's caller is done with it. Its route's
   * connections log without the Fetch's request id, since the Session
   * outlives it. A Session never ready is not given, and is disposed of as
   * without a lender.
   */
  readonly adopt: (made: { readonly session: Session; readonly scope: Scope.Closeable }) => Effect.Effect<void>
}

/**
 * What a redirect's judge fails with to refuse it in a Fetch of a page
 * (`PageRedirectOptions`): an error that can be made again with the `meta`
 * of how the Fetch ran until the refusal ended it, which the Fetch then ends
 * with, so that what its attempts used is counted, as it is for the Fetch's
 * other errors (`FailureMeta`).
 */
export interface RedirectRefusal<Self> {
  /** This refusal, carrying `meta`. */
  readonly withMeta: (meta: FailureMeta) => Self
}

/**
 * How a Fetch of one page follows its redirects, for a caller that loads
 * only the URLs its own rules allow, as a discovery does: `E` is the error
 * a refusal ends the Fetch with.
 */
export interface RedirectOptions<E> {
  /**
   * Judges each redirect of the page's document, by the URL it leads to,
   * before the browser follows it, in every Mode, the redirects of a
   * document a page in a browser Mode goes to by itself included: one it
   * fails is not followed, so that its target is never requested, and the
   * Fetch ends with its failure (in a Fetch of a page, that failure made
   * again with the Fetch's `meta` once one of its attempts began,
   * `PageRedirectOptions`), whatever the Retry Rules say, teaching the Site's
   * Playbook nothing, though the Fetch's time runs out before what the
   * refusal stopped has unwound. A redirect judged is told to its Site's
   * politeness limits as an unjudged one is, which is not at all, so that a
   * judge that lets every redirect through leaves the limits as without one,
   * the Site's errors in a row among them; a refused one still counts as
   * the Site having answered, not as no answer. The judging counts
   * in the page's time, but not in the wait for its first answer that the
   * Retry Rules may cut short, which it moves back by as long. It runs while
   * the page keeps its place among its Site's requests in flight, so a judge
   * must not wait for a place of the page's Site, which with one place in
   * flight would be the page's own: a read of a robots.txt through
   * `fetchFile` takes none (`Politeness.Place`). A redirect that
   * leads to no `HttpUrl` is not judged and not followed either, and the
   * Fetch fails with `NavigationFailed`, `ERR_INVALID_REDIRECT` for one that
   * leads to no URL, `ERR_UNSAFE_REDIRECT` for one to a URL of another scheme
   * or with a user name or password, as Chrome names its own refusals of such
   * redirects. Every redirect is followed as the browser follows it unless
   * given.
   *
   * A document the page goes to by itself, as by script or a meta refresh,
   * is not a redirect: its request goes out unjudged, and the caller judges
   * the URL the result gives. A result from the cache loads nothing, so
   * nothing of it is judged either.
   *
   * The judge is given the URL that redirects too, `from`, as the browser
   * asked for it, so that a caller can tell where a URL it takes was
   * redirected from, whatever the page went to by itself before.
   */
  readonly judgeRedirect?: (target: HttpUrl, from: string) => Effect.Effect<void, E>
}

/**
 * How a Fetch of a page follows its redirects (`RedirectOptions`): its
 * judge's failure, `E`, can be made again with the Fetch's `meta`
 * (`RedirectRefusal`), and the Fetch ends with it so made once one of its
 * attempts began.
 */
export interface PageRedirectOptions<E> extends RedirectOptions<E> {
  /** As `RedirectOptions.judgeRedirect`, its failure a `RedirectRefusal`, which the Fetch gives with its `meta`. */
  readonly judgeRedirect?: (target: HttpUrl, from: string) => Effect.Effect<void, E & RedirectRefusal<E>>
}

/**
 * How a Fetch of one page ends for a page it was served and refuses to read
 * (`PageRefusalCause`), for a caller to which such a page is no mistake of
 * its request, as a search engine's results page is none of a Search's
 * caller: `P` is the error it ends with then.
 */
export interface RefusedPageOptions<P> {
  /**
   * The error a Fetch ends with for such a page, in place of the
   * `InvalidRequest` it would end with otherwise, whatever the Retry Rules
   * say, as that error would.
   */
  readonly pageRefused?: (refusal: PageRefusal) => P
}

/**
 * How a Fetch of one page ends when its Site's limits give its first attempt
 * no turn before the time for its page runs out (`NoTurnInTime.bySiteLimits`),
 * as when a refusal's `Retry-After` holds the Site past it, for a caller that
 * tells that apart from the other ways a first attempt does not begin in its
 * time, as a Session not prepared in it, or a page whose opening took that
 * time: `H` is the error it ends with then.
 */
export interface HeldPageOptions<H> {
  /**
   * The error such a Fetch ends with, given the `Timeout`, with no `meta`,
   * that it ends with otherwise.
   */
  readonly pageHeld?: (timeout: Timeout) => H
}

/** A page a Fetch was served and refuses to read, as `RefusedPageOptions.pageRefused` is given it. */
export interface PageRefusal {
  /**
   * The `InvalidRequest` the Fetch ends with when its caller gives no error
   * of its own, `meta` included once an attempt began.
   */
  readonly error: InvalidRequest
  /**
   * What the page does, said of it as "it", naming no page and no Format:
   * "it sent a body larger than 10 MiB, the most the Engine reads of one
   * response".
   */
  readonly reason: string
}

/**
 * The page's Site is held, by its errors or its `Retry-After`, past the time
 * the page has, until `heldUntil`, in milliseconds since the epoch, so the
 * page was not loaded: the error of `Fetcher.fetchUnlessHeld`, whose caller
 * can ask for the page again then. `heldUntil` can be past the latest time a
 * `Date` holds, as `NoTurnInTime` says.
 */
export class SiteHeld extends Schema.TaggedError<SiteHeld>()("SiteHeld", {
  site: Schema.String,
  heldUntil: Schema.Number
}) {}

/** How to read a file (`Fetcher.fetchFile`). */
export interface FileOptions {
  /** The most bytes of its body to read, once the browser has undone its content encoding: the rest is never read. */
  readonly maxBytes: Page.BodyBytes
  /** The most redirects to follow: the one past them is the file's response, with its status and no body. */
  readonly maxRedirects: number
  /** How long the read may take, from the call: its Session's preparing and its turn among its Site's requests too. */
  readonly timeoutMs: number
  /**
   * Whether the read takes one of its Site's places in flight, as a page's
   * request does (`InFlight`), or none (`Beside`), the default, as a file
   * read to judge a URL must, since a page's redirect judge reads it while
   * the page holds its place (`Politeness.Place`). A file read for itself,
   * as a sitemap is, takes a place.
   */
  readonly place?: Place
  /**
   * Told what the read cost, as a Fetch's `meta.cost` counts it, once, as it
   * ends, whatever it ends with: a file, `FileNotRead`, a redirect its judge
   * refused, or the end of its time, which leaves its Session to close after
   * it, its use counted until then. Told nothing when it ends before its
   * Session begins preparing, as when the Guard refuses its host.
   */
  readonly countCost?: (cost: FetchCost) => void
}

/** A file's final response, as `Fetcher.fetchFile` read it. */
export interface FetchedFile {
  /** Its URL, after the redirects followed. */
  readonly url: string
  /** Its HTTP status: a redirect's for one past `FileOptions.maxRedirects`. */
  readonly status: number
  /**
   * Its body's first bytes, as many as `FileOptions.maxBytes` lets, without
   * its content encoding, for a 2xx; none for any other status.
   */
  readonly body: Uint8Array
  /**
   * Whether `body` is known to be a 2xx's whole body: when it is shorter than
   * `FileOptions.maxBytes`, as the read then met the body's end, or when a
   * `Content-Length` with no content encoding gives its length. A body that
   * fills `maxBytes` otherwise is not, since the browser tells of a body's
   * end only on a read after its last bytes, which a site that sends them
   * and holds its connection open never answers. False for any other status.
   */
  readonly whole: boolean
}

/**
 * A file was not read: the Guard refuses its host, its Session could not be
 * prepared, its Site gave it no turn, the network or the browser failed it,
 * or no response came in its time. `reason` says which.
 */
export class FileNotRead extends Schema.TaggedError<FileNotRead>()("FileNotRead", {
  url: Schema.String,
  reason: Schema.String
}) {}

/**
 * Carries out Fetches: one URL, or up to 10 side by side, in; each one's
 * content in the requested Formats, or its error, out.
 */
export class Fetcher extends Context.Service<Fetcher, {
  /**
   * Fetches `request.url` in a Fresh Session and returns its content with how
   * it was obtained, or, when the request allows a maximum age above 0, a
   * result cached within it (`Cache`). `timeoutMs` bounds the live load alone,
   * from its start: reading and writing the cache come on top. When it ends,
   * the Fetch answers at once, and what the load was doing finishes
   * stopping, its pages and Sessions closing, in the Fetcher's own scope,
   * which the Engine waits for as it stops (`withinTimeLimit`). A page that
   * holds the reads that judge it past a command's usual 30 seconds, as one
   * running a long task or navigating by itself does, is read once it
   * answers, the checks of the Retry Rules' `wait` included, and a page that
   * holds them past `timeoutMs` ends the Fetch with `Timeout`, as any page
   * that used up its time does. The reads a Screenshot makes of the page
   * while it is captured are not made again: one the browser holds past that
   * limit fails the Fetch with `Internal`. A page the site
   * refused is the error `Blocked`, never a result; the site's own error pages,
   * such as a 404 with content, are results with their status.
   *
   * When an attempt's Verdict is not `ok`, the request's Retry Rules say what
   * follows (see `RetryRules` in the contract), up to `maxAttempts` attempts,
   * all within `timeoutMs`. A site may refuse a page with one that runs a check
   * in the browser and, once the check passes, replaces itself with the page
   * asked for. So after a document the Verdict reads as a block, the rules'
   * `wait` waits for the page to navigate itself, and judges each document it
   * brings: for `waitMs` when an action of the rules after it can still run,
   * or `drawnCaptchaWaitMs` on a page that draws a CAPTCHA over itself, and
   * otherwise until the time the request gives the page runs out,
   * `timeoutMs` less a tenth kept for reading and rendering, and less the
   * time a Screenshot keeps for drawing it when the request asks for one.
   * Once a wait on a drawn CAPTCHA has expired in the Fetch, a page that
   * draws one is not waited on at all.
   * Chrome's own error page for a refusal without a body runs nothing of the
   * site's, and is not waited for. A page in a browser Mode the Verdict reads
   * as `empty` may not yet be filled by its scripts, so the rules' `wait`
   * after it reads the page again until it has words, for at most `waitMs`
   * (`waitForContent`), before a block's wait and again after one clears,
   * unless the request has actions or a wait condition, which then have the
   * page at once. Each wait is logged as it begins and
   * ends, with how it went (see `waitForCheck`), and so is each attempt,
   * with its Mode, Verdict and time. `new-session` and `new-exit` close the
   * attempt's Session and try again in a new one. `escalate` tries again in
   * the next Mode: from `http` to `headless` in the same Session, whose
   * cookies the page keeps, unless the page was a block, when a new Session
   * meets the site instead of the one it refused, or, in Xrio Browser, the
   * browser did not confirm in time that the Session acts on Early Hints
   * again, when the attempt takes a new Session; and from `headless` to
   * `headed` always in a new Session, of the headed browser. A Fetch whose
   * last attempt was a block fails with `Blocked`, which carries that
   * attempt's page when the request asks for it (`blockedPage`). An attempt
   * whose Session is not prepared, in the page's time or at all, as when its
   * browser fails to launch, does not begin, and the Fetch ends with the
   * attempt before it; or, when the site sent that one no response before
   * its time ran out, with the latest attempt the site answered, if that one
   * was a block, as `Blocked` says.
   *
   * An attempt the browser failed, its renderer crashed, its page went away
   * or the browser's connection closed, is tried again in a new Session whatever the rules
   * say, within `maxAttempts` and `timeoutMs`, and until the first action
   * that sends input has begun, as an action of the rules is; it teaches the
   * Site's Playbook nothing ({@link browserFailureOf}).
   *
   * A result's `meta.attempts` counts every attempt made but a last one that
   * did not begin for want of a Session, a turn or time, which leaves the
   * count of the attempt before: one the browser failed before its page was
   * asked for counts, though the Engine's log, whose records say whether a
   * page was asked for, records it as not begun. An error's gives the number
   * of its last attempt that began, every attempt before it counted, as
   * below. `meta.cost` counts the bytes and the
   * browser time of every Session the Fetch used, with their price under the
   * Engine's rates, if it has any (`Cost.Rates`). An attempt that
   * an action of the rules could follow after a `timeout` waits for its page's
   * first answer for at most half the page's time left, so that the rest is
   * left for that action.
   *
   * A request's wait condition (`waitFor`) is watched from before the page is
   * asked for, and waited for once the page's Verdict is no block, until the
   * time the request gives the page runs out; the page is then read and judged
   * again. One that does not hold by then fails the Fetch with `Timeout`, and
   * one the browser cannot read, a selector, with `InvalidRequest` before the
   * page is asked for; the Retry Rules act on neither, and the Site's Playbook
   * learns nothing from them. Only a browser Mode renders the page, so a
   * request in `auto` with a wait condition never starts in `http`: where
   * its Site's Playbook would start it there, it starts in `headless`.
   *
   * A request's actions (`actions`) are prepared on the page from before it
   * is asked for, so that a selector, or a script's code, the browser cannot
   * read fails with `InvalidRequest` before anything is sent, and run in
   * order once the page's Verdict is no block, before its wait condition; the
   * page is then read and judged again, the document the actions left with
   * its own status, and the result carries what their scripts returned
   * (`data.scripts`). An action whose element cannot be aimed at, or a script
   * that throws or whose value cannot be returned, fails the Fetch with
   * `ActionFailed`, and so does a request with actions whose page is a PDF,
   * before any runs; an action that does not end in the page's time fails it
   * with `Timeout`. A script counts as input, since it can send input of its
   * own. Once the first action that sends input has begun, the Retry
   * Rules take nothing more for the Fetch, whatever its attempt ends with:
   * another attempt would send that input again, which may change something
   * on the site twice. The Site's Playbook then learns how the page ended
   * before that input, as the rules act on it, since what it did after is the
   * caller's input's doing. Each action is bounded by the page's time alone,
   * past a command's usual 30 seconds. Only a browser Mode renders the page,
   * so a request in `auto` with actions, or with a wait condition, never
   * starts in `http`: where its Site's Playbook would start it there, it
   * starts in `headless`.
   *
   * A request that names its Mode runs every attempt in it, and is never
   * escalated. In `auto`, the first attempt runs in `headless`, or in the
   * Site's pinned Mode, unless the request lets `auto` read the page in
   * `http` (`httpInAuto`), since a page read in `http` can be judged `ok`
   * and still not be the page a browser shows. With it, the first attempt
   * runs in the Mode the Site's Playbook starts it in
   * (`Playbooks.startingMode`): `http` once enough of the Site's latest
   * attempts there succeeded, `headless` until then, a pinned Mode, and now
   * and then the Mode just cheaper, so that the Playbook keeps learning how
   * it does. Either way, `escalate` moves later attempts on
   * from there (see {@link autoModesFrom}), up to `headed` where a headed
   * Session's windows stay out of sight (`SessionPool.headedOutOfSight`),
   * and up to `headless` elsewhere: on macOS and Windows, where they would
   * open on the user's screen, which only a request that names `headed`, or
   * a pin to it, does; and on Linux without Xvfb, where a headed Session
   * cannot start. On Linux without Xvfb, a request in `headed`, and one in
   * `auto` for a Site pinned to `headed`, fail with `InvalidRequest`, naming
   * Xvfb, before the cache is read, as the command line refuses the first.
   * `meta.mode` is the Mode that read the page: the attempt's, or `http` for
   * a body a browser Mode read as `http` Mode reads one, as below, or for a
   * page's main document returned early as such a read
   * (`FetcherOptions.completeReadsInAuto`). `headed`
   * loads a page as `headless` does, in a browser with windows.
   *
   * In `http` Mode the Session's page navigates with its document held at
   * the response. In Xrio Browser, the Session sends the navigation's
   * requests, again from its first URL when a redirect asks for a critical
   * client hint, and nothing else, but for a missing intermediate
   * certificate, which the browser fetches from the URL the certificate
   * names when a server sends an incomplete chain. Any other Chrome also
   * sends what a 103 (Early Hints) names, outside DevTools, where the hold
   * cannot stop it. The Formats are made of what the server sent; see
   * `Page.navigateHeld` for how a redirect's requests differ. A refusal is
   * judged as sent, since nothing of it runs. A response that is neither
   * HTML, text nor a PDF, such as an image, is judged as a page that shows
   * nothing: a refusal is a block, and anything else is `empty` for the
   * Retry Rules, so that `auto` escalates it to `headless`, which shows
   * it as Chrome does; a request that names `http` fails with the error
   * `InvalidRequest`, which names it, as does a file to download in any
   * Mode.
   *
   * A PDF's text is read from its body, the response to the Session's own
   * navigation, in every Mode (see `Content.readPdf`), and its Formats are
   * made of the HTML that gives, all of it, as with `fullPage`. In `http`
   * Mode that is the body held; in the browser Modes, `headless` and
   * `headed`, the body of a document whose headers leave it to be a PDF is
   * read as it arrives, before the page gets it, and then handed to the page,
   * which loads it in Chrome's PDF viewer, as Chrome does
   * (`Page.readDocumentBodies`), but for a PDF Chrome would save as a file,
   * which is held as in `http` Mode, so that the Session saves nothing, and a
   * body longer than the browser can be handed (`Page.maxHandBackBytes`, 72
   * MiB), which may be held and read as `http` Mode reads a body, as a PDF or
   * a page: no script of it runs, its result's `meta.mode` is `http`, and it
   * has no Screenshot. The request's `actions` give when such a body ends
   * the attempt, and which action then fails. A PDF Chrome would save, met
   * after the first document within the bound, leaves the page where it
   * was, as in Chrome. A wait condition holds on a held PDF, as on a PDF
   * shown, and cannot be checked on a held page (`InvalidRequest`). A PDF
   * that needs a password to open, or that is too damaged or too large to
   * read, is the error `InvalidRequest`, which says which, whatever the Retry
   * Rules say: another Session would get the same file.
   * So is a page whose elements nest deeper than Xrio parses
   * (`maxPageDepth`), or that makes more elements than Xrio parses for its
   * length (`maxPageElements`), which names the bound: the parse its Verdict
   * is read from stops there, so the attempt ends with no Verdict for the
   * Retry Rules to act on. In `http` Mode, a page with a `<noscript>` is also
   * parsed in its inspection with scripting off, as its Formats parse it: one
   * that makes too many elements there ends the attempt the same way, before
   * its Verdict, while one that nests too deep there is read for its Verdict,
   * and fails the same way only once a Format other than `rawHtml`, which
   * needs no parse, is made of it. A page whose Verdict was a refusal and
   * whose Formats pass the depth's bound so ends `Blocked` all the same, with
   * no `page`.
   *
   * A body the Engine reads, in either Mode, is read up to `maxBodyBytes`
   * (see `FetcherOptions`), counted once the browser has undone its content
   * encoding; one longer, or whose `Content-Length` says so, is failed
   * without the page getting it, and is the error `InvalidRequest`, its
   * message naming the bound, whatever the Retry Rules say; nothing of it is
   * kept. The request's `actions` give the cases. In a browser Mode, the
   * page's own HTML, as the browser built it, read whole for its Verdict, its
   * Formats and a wait for its text, is kept no further than the longest
   * answer that can hold an HTML Xrio parses (`maxHtmlAnswerBytes`,
   * `Page.contentWithin`): a longer one is `InvalidRequest`, as a page
   * longer than Xrio parses is, once the answer has ended, and none of it
   * is kept past that bound.
   *
   * A caller that gives `pageRefused` has its own error, in place of
   * `InvalidRequest`, for each page the Fetch was served and refuses to read,
   * as the paragraphs above give them: a file to download, a PDF that cannot
   * be read, a page that nests deeper or makes more elements than Xrio parses,
   * or one longer than it parses or than one result holds, a body longer than
   * the Fetcher reads, and a response that is no page (`RefusedPageOptions`).
   * Every other `InvalidRequest` is the request's own, and stays one.
   *
   * A caller that gives `pageHeld` has its own error, in place of `Timeout`,
   * for a Fetch whose first attempt its Site's limits give no turn in the
   * time for its page (`HeldPageOptions`); one that ends with `Timeout`
   * before any attempt began for another reason, as a Session not prepared
   * in that time, still ends with it.
   *
   * Each attempt is one of its Site's requests, under the politeness limits
   * (`Politeness`): it waits for its turn, though one the browser fails
   * before its page is asked for sends nothing. A Fetch whose first attempt gets
   * none before the time for its page runs out fails with `Timeout`; one whose
   * later attempt gets none ends with the attempt before it.
   *
   * An attempt whose ending tells which Mode works at its Site, as its
   * Verdict does ({@link verdictOf}), or, once the request's input has begun,
   * whose ending before that input did, teaches its Site's Playbook that
   * ending, and the Engine's metrics count it. One that tells nothing, as one
   * the browser failed before any input or a PDF with no text, teaches
   * nothing and is not counted. The metrics time every Fetch that gives a
   * result or a typed error (`Telemetry`).
   *
   * An error the Fetch ends with once one of its attempts began carries the
   * `meta` of how it ran (`FailureMeta`): the Mode and Session of its last
   * attempt that began, that attempt's number, every attempt before it
   * counted, as `Blocked.attempts` counts them, and its time and cost until
   * it ended, every Session it prepared counted, one whose preparing failed
   * or that a time limit stopped included: each that had closed by then until
   * it closed, and each still open or closing then, as one whose preparing
   * the Fetch gave up, or one of a Fetch whose own time ran out, until the
   * Fetch ended. An attempt begins as its page is asked for, once its turn
   * among its Site's requests has started, as the Engine's log records it
   * ("The request's attempt began"). One whose page was never asked for has
   * not begun, as an `http` attempt whose first answer was due before the
   * browser could hold it, though the Retry Rules may go on from its Verdict
   * and the attempts after it count it. An error of a later attempt whose
   * page could not be set up thus gives the last attempt before it that
   * began in `meta`, with the later one's Session in the cost; so does one
   * the browser failed before its page was asked for, which a result's
   * `meta.attempts` counts when a later attempt gives the result. One the
   * Fetch ends with before any attempt began, as when its only attempt's
   * page could not be set up or had no turn, carries none, though its
   * Session used some.
   */
  readonly fetch: <
    E = never,
    P extends { readonly _tag: string } = never,
    H extends { readonly _tag: string } = never
  >(
    request: FetchRequest,
    options?: FetchOptions & PageRedirectOptions<E> & RefusedPageOptions<P> & HeldPageOptions<H> & LentSessionOptions
  ) => Effect.Effect<FetchResponse, FetchError | E | P | H>
  /**
   * Fetches as `fetch` does, for a caller that would rather have a page late
   * than not at all and can ask for it again, as the job queue can: a page
   * whose Site's errors or `Retry-After` hold it past the page's time, until
   * no later than `maxSiteWaitMs` from when the page finds the hold, fails
   * with `SiteHeld` instead of `Timeout`, which says when the hold ends. A
   * later attempt of the Retry Rules that gets no turn leaves the attempt
   * before it as the Fetch's last, as in `fetch`.
   */
  readonly fetchUnlessHeld: <E = never>(
    request: FetchRequest,
    options: FetchOptions & PageRedirectOptions<E> & { readonly maxSiteWaitMs: number }
  ) => Effect.Effect<FetchResponse, FetchError | SiteHeld | E>
  /**
   * Reads a file a discovery needs beside the pages it fetches, as a site's
   * robots.txt or a sitemap, as a Session reads a page in `http` Mode: in a
   * Fresh Session of its own, as one of its Site's requests under the
   * politeness limits, its answer counted as any page's, in no place in
   * flight by default, so that a judge of a page's redirect can read it while
   * the page holds its place, or in one when `options.place` asks
   * (`Politeness.Place`); and its navigation held at its response, so that
   * nothing of it runs. A 2xx's body is read no further than
   * `options.maxBytes`, whatever its length, and any other status's is not
   * read, so that a body slow to come keeps no answer back that its status
   * gives. It sends no referer, as a crawler asks for such a file. Unlike `fetch`, it judges no Verdict,
   * follows no Retry Rules, teaches the Site's Playbook nothing and keeps
   * nothing in the cache: whatever status the site gives is the file's
   * answer, for its caller to read. Its redirects are judged as a page's are
   * when `options` give a judge (`RedirectOptions.judgeRedirect`): one the
   * judge fails is not followed, and the read fails with the judge's failure,
   * and one to no http or https URL without a user name or password is not
   * followed either, and fails the read with `FileNotRead`. Fails with
   * `FileNotRead` when no response came, with why.
   */
  readonly fetchFile: <E = never>(
    url: HttpUrl,
    options: FileOptions & RedirectOptions<E>
  ) => Effect.Effect<FetchedFile, FileNotRead | E>
  /**
   * Fetches each of `request.urls` side by side, each as `fetch` fetches a
   * request of that URL with the request's other fields, under a request id
   * of its own: in a Fresh Session of its own, as one of its Site's requests
   * under the politeness limits, and within `timeoutMs` of the start, its
   * wait for a turn included. Gives one page for each URL, in their order,
   * with its result or its error. A page's failure, a URL the Guard refuses
   * included, is its own and leaves the others' results, so the request as
   * a whole never fails. Once all have ended, their Screenshots are counted,
   * the results' first, in that order, then the refused pages', in that
   * order too (`withinScreenshotsLength`): a page whose Screenshot would
   * pass the bounds `maxScreenshotsLength` names, theirs together or the
   * response's length, loses it, a result then failing with
   * `InvalidRequest`. The response's `meta` is the request's own id, which
   * no page's is: the one `options` gives, or a new one.
   */
  readonly fetchUrls: (request: FetchUrlsRequest, options?: FetchOptions) => Effect.Effect<FetchUrlsResponse>
  /**
   * Refuses, with `InvalidRequest`, a request of several URLs whose pages
   * share what none of them could be fetched with, before any starts, so
   * that the request is refused as a whole, not on each page: an option the
   * Fetcher cannot carry out or macOS on Linux, both refused by
   * `checkPageOptions`, a country no Session can leave from, headed Mode
   * where a headed Session cannot start, an
   * operating system no Session here can present, and a referer a browser
   * that is not Xrio Browser cannot send, in that order. Each is refused as a Fetch of one of
   * its pages would refuse it, from what the Session Pool found as it
   * started. A URL the Guard refuses is its own page's, and so is a Site the
   * settings pin to headed: each holds for one page alone.
   */
  readonly refuseShared: (request: FetchUrlsRequest) => Effect.Effect<void, InvalidRequest>
  /**
   * Runs diagnostic attempts through the same Session Pool, Verdict inspection
   * and Retry Rules as Fetch, and returns the last one. Retains refused and
   * partial pages for measurement, without turning them into successful Fetch
   * responses. After a document the Verdict reads as a block, the rules' `wait`
   * waits for the page to replace itself as a Fetch's does; the options'
   * budgets bound the other waits. After an attempt whose Verdict for the rules
   * ({@link diagnosticRetryVerdictOf}) is not `ok`, the rules' `new-session`
   * and `new-exit` start another, and the result notes each attempt before the
   * last, and the last too when the attempt its action began got no turn or no
   * time for its page. An attempt whose page is still a block when an action
   * could follow waits for its network and its assertion no longer than the
   * rules' wait, so that its time is left for that action. Each attempt waits
   * for its turn among its Site's requests as a Fetch's does. It loads its
   * page, so it refuses `http` Mode; its options say how it waits, so it
   * refuses a wait condition and actions; and it takes its own image of the
   * viewport, so it refuses a Screenshot, whose time it would otherwise keep.
   */
  readonly diagnose: (
    request: FetchRequest,
    options: DiagnosticOptions
  ) => Effect.Effect<DiagnosticResult, FetchError>
}>()("xrio/engine/Fetcher") {}

// Shares of a request's time: at most this much for checking the Session's
// Exit IP, which the Session can do without; and this much kept, once the
// wait for the page ends, for reading and rendering it, beside the time a
// Screenshot keeps (see `pageTimeMs`): its first half for the page's last
// read, which the browser can hold, the third quarter for a refused page's
// Formats, and the last for the Sessions to close (see `refusedPageDeadline`).
const checkShare = 0.3
const renderShare = 0.1

// The share of the page's time left that an attempt waits for its page's
// first answer when an action of the Retry Rules could follow its `timeout`:
// an exit that answers nothing then leaves the rest to another.
const answerShare = 0.5

/**
 * How long before its page's deadline an attempt's Playbook recording gives
 * up (`recordWithin`). An attempt records how it ended once it has read its
 * page and taken any Screenshot; after the recording, it ends, which can
 * still wait, up to the page's deadline, for the browser to answer a
 * response it is failing. So a recording that comes before the page's last
 * `keptForAnswerMs` starts no try once they have begun, but for a first try
 * that gets this Engine's connection in the cut's own millisecond, which
 * still runs. One that comes in them, or later, is given `lateRecordingMs`,
 * and its statements run on the Engine's thread beside the rest of the
 * Fetch.
 */
export const keptForAnswerMs = 50

/**
 * How long a Playbook recording that comes after its page's cut, as an
 * attempt's that ended at the page's deadline does, is given from when it
 * comes (`recordWithin`). This bounds what it may still start after its
 * attempt, and so how late it can land behind a later recording of its Site,
 * or after a reset of the Site's Playbook, and how long the Fetcher's close
 * waits for it, apart from its wait for this Engine's connection and a
 * transaction of it already under way. Beside another Engine's lock, its
 * tries come at 0, 1, 3, 7, 15 and 31 ms, so a lock held past about 31 ms
 * keeps it out, and the timed-out attempt teaches nothing: 50 ms trades that
 * loss against how long it may run on.
 */
export const lateRecordingMs = 50

// Why a recording did not land that a lock kept from its work to its cut:
// another Engine's, or this Engine's connection, which it got only after,
// as Storage refuses a try past the cut.
const cutBeforeRecorded = "the page's time ran out before the attempt was recorded"

// The same, for a recording that came after its page's cut: its page's time
// had run out before it came, and a lock, or this Engine's own work,
// outlasted its `lateRecordingMs`.
const lateCutBeforeRecorded = "a lock, or this Engine's own work, outlasted the time a late recording is given"

// Why a recording did not start: the Fetcher's close had begun.
const closedBeforeRecorded = "the Fetcher was closing before the attempt was recorded"

/**
 * Logs that the Site's Playbook could not learn from an attempt, and why,
 * and, for a recording that ended with a defect, its cause.
 */
const logUnlearned = (reason: string, cause: Cause.Cause<unknown> = Cause.empty) =>
  Effect.logWarning("The Site's Playbook could not learn from the attempt", cause).pipe(
    Effect.annotateLogs({ reason })
  )

/**
 * Where a Fetcher's Playbook recordings run (`recordWithin`): each in a fiber
 * no scope stops, so that no stop can drop a failure of its `COMMIT`, and
 * the Fetcher's close waits for all of them to end, as it waits for its
 * stopped loads.
 */
export interface Recordings {
  /**
   * Starts `recording`, and gives whether it did: not once the close of
   * these recordings has begun. A recording is counted before its fiber
   * starts, in one step, so that the close waits for every recording it has
   * not refused.
   */
  readonly start: (recording: Effect.Effect<void>) => Effect.Effect<boolean>
}

/** Recordings that the scope's close waits for. */
export const makeRecordings: Effect.Effect<Recordings, never, Scope.Scope> = Effect.gen(function*() {
  const running = new Set<Deferred.Deferred<void>>()
  let closing = false
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      closing = true
      return Effect.forEach([...running], Deferred.await, { discard: true })
    })
  )
  return {
    start: (recording) =>
      Effect.uninterruptible(Effect.suspend(() => {
        if (closing) return Effect.succeed(false)
        const ended = Deferred.makeUnsafe<void>()
        running.add(ended)
        const done = Effect.sync(() => {
          running.delete(ended)
          Deferred.doneUnsafe(ended, Effect.void)
        })
        return Effect.as(
          // Its fiber is interruptible, as `forkDetach` makes its fibers by
          // default, though nothing holds it that would stop it.
          Effect.forkDetach(Effect.ensuring(recording, done), { startImmediately: true }),
          true
        )
      }))
  }
})

/**
 * A Fetch's `recording` of how an attempt ended in its Site's Playbook,
 * given until its cut: `keptForAnswerMs` before `deadline`, the page's
 * deadline, or, for one that comes after that, as an attempt's that ended at
 * the page's deadline does, `lateRecordingMs` after it comes. It runs among
 * `recordings`, which take it as long as their own close has not begun; a
 * Fetch that the Fetcher's close stops records as it ends only when its
 * attempt tells something of its Site, as one does that had taken its
 * Verdict from before its first input action; that recording comes before
 * the recordings close, and they take it and wait for it. One that comes
 * once they are closing is not started, and that is logged. The cut is its
 * `Storage.CurrentLockCutoff`, which bounds what it may still start: each
 * try of it, first or not, runs nothing once it gets this Engine's
 * connection after the cut, and its wait for another Engine's lock ends
 * there. A transaction of it that began before the cut may end after it, its
 * `COMMIT` included. Its wait for this Engine's connection can go on past
 * the cut, as long as the statement ahead of it holds the connection, as
 * `Storage.lockWait`'s documentation gives for the 5 s.
 *
 * The attempt does not wait for the recording, so that no wait of the
 * recording's costs the Fetch its page, nor any of the time its page keeps;
 * a `COMMIT`'s own work, which runs on the Engine's thread, still can. An
 * attempt that waited for its recording past the Fetch's time would end a
 * Fetch whose page had loaded with `Timeout`. Nothing stops the recording,
 * its caller's stop and the Fetcher's close included, which waits for it: it
 * ends by itself, so that every failure of it is logged, a lock's at the cut
 * as the cut's and any other with its reason, and one that ends with a
 * defect with its cause.
 */
export const recordWithin = Effect.fn("Fetcher.recordWithin")(function*(
  recording: Effect.Effect<void, PlaybookFailed>,
  deadline: Monotonic.Moment,
  recordings: Recordings
) {
  yield* recordOnceAsked(Effect.succeed(true), recording, deadline, recordings)
})

/**
 * `recordWithin`, for a `recording` that runs only once `asked` has given
 * `true`, as an attempt's that got no answer at all does once its browser's
 * network service has answered: `asked` runs first among `recordings`, which
 * the attempt does not wait for, and the recording comes when it has
 * answered, so that its cut counts from then, and a slow answer of `asked`
 * takes none of the time a late recording is given. A failure of `asked`
 * records nothing, and is logged as the recording's would be.
 */
export const recordOnceAsked = Effect.fn("Fetcher.recordOnceAsked")(function*(
  asked: Effect.Effect<boolean>,
  recording: Effect.Effect<void, PlaybookFailed>,
  deadline: Monotonic.Moment,
  recordings: Recordings
) {
  const pageCut = Monotonic.at(deadline - keptForAnswerMs)
  // The recording, as it comes once `asked` has answered.
  const comes = Effect.gen(function*() {
    const now = yield* Monotonic.now
    const late = now >= pageCut
    const cut = late ? Monotonic.after(now, lateRecordingMs) : pageCut
    const lockedOut = late ? lateCutBeforeRecorded : cutBeforeRecorded
    yield* recording.pipe(
      // A lock's failure at the cut is the cut's: the lock's wait for the
      // recording ends there. Any other failure keeps its reason.
      Effect.catchTag(
        "PlaybookFailed",
        (error) =>
          Effect.flatMap(
            Monotonic.now,
            (failedAt) => logUnlearned(error.locked === true && failedAt >= cut ? lockedOut : error.reason)
          )
      ),
      Effect.provideService(CurrentLockCutoff, cut)
    )
  })
  // A refusal is logged in the same uninterruptible step as the refusal, so
  // that no stop of the caller drops its warning.
  yield* Effect.uninterruptible(Effect.tap(
    recordings.start(
      Effect.flatMap(asked, (go) => go ? comes : Effect.void).pipe(
        Effect.catchCause((cause) => logUnlearned("the recording failed", cause))
      )
    ),
    (started) => started ? Effect.void : logUnlearned(closedBeforeRecorded)
  ))
})

const isBlock = Schema.is(BlockVerdict)

/**
 * Whether a site that answers a page with `status` refuses it: by a status a
 * block's Verdict reads as a refusal (`Verdict.refusesBy`), or one with which
 * a site turns its visitor away (`Verdict.turnsAwayBy`).
 */
const refusedBy = (status: number): boolean => Verdict.refusesBy(status) || Verdict.turnsAwayBy(status)

/** A response header's value, whatever the case of its name. */
const headerOf = (headers: Readonly<Record<string, unknown>>, name: string): string | undefined => {
  const value = Object.entries(headers).find(([candidate]) => candidate.toLowerCase() === name)?.[1]
  return typeof value === "string" ? value : undefined
}

/**
 * Refuses what every page of a request shares and the Fetcher cannot carry
 * out: in `http` Mode, which renders nothing, a wait condition or actions,
 * which would have nothing to wait for or act on, or a Screenshot, which
 * would have nothing to show; `httpInAuto` in a Mode other than `auto`,
 * which alone chooses a Mode; and macOS on Linux, which no Session there
 * presents (`SessionPool.refuseMacosOnLinux`), so that it is refused before
 * an Engine, a browser or a wait for its Site's turn starts for it.
 */
export const checkPageOptions = Effect.fn("Fetcher.checkPageOptions")(
  function*(request: Pick<FetchRequest, "mode" | "httpInAuto" | "waitFor" | "actions" | "screenshot" | "persona">) {
    if (request.mode !== "auto" && request.httpInAuto) {
      return yield* new InvalidRequest({
        message:
          `httpInAuto lets auto read a page in http, and the request names ${request.mode}: leave it out, or use auto`
      })
    }
    if (request.mode === "http" && request.waitFor !== undefined) {
      return yield* new InvalidRequest({
        message:
          "A wait condition needs a Mode that renders the page, and http renders nothing: use auto, headless or headed"
      })
    }
    if (request.mode === "http" && request.actions !== undefined) {
      return yield* new InvalidRequest({
        message: "Actions need a Mode that renders the page, and http renders nothing: use auto, headless or headed"
      })
    }
    if (request.mode === "http" && request.screenshot !== undefined) {
      return yield* new InvalidRequest({
        message: "A Screenshot needs a page the browser renders, which http Mode does not; use auto, headless or headed"
      })
    }
    return yield* refuseMacosOnLinux(request.persona?.os).pipe(Effect.mapError(osRefused))
  }
)

/**
 * Refuses a request the Fetcher cannot carry out, before anything starts for
 * it: what `checkPageOptions` refuses, or a URL the Guard refuses
 * (`checkTarget`).
 */
export const checkRequest = Effect.fn("Fetcher.checkRequest")(
  function*(request: FetchRequest, guard: Guard["Service"]) {
    yield* checkPageOptions(request)
    return yield* checkTarget(request.url, guard)
  }
)

/** The error for a Session that cannot be in the country asked for. */
export const countryRefused = (error: CountryUnavailable) =>
  new InvalidRequest({ message: `Cannot fetch from ${error.country}: ${error.reason}` })

/** The error for a headed Session that cannot start here. */
export const headedRefused = (error: HeadedUnavailable) =>
  new InvalidRequest({ message: `Cannot fetch in headed Mode: ${error.reason}` })

/** The error for a Session that cannot present the operating system asked for. */
export const osRefused = (error: OsUnavailable) =>
  new InvalidRequest({ message: `Cannot present ${error.os}: ${error.reason}` })

/**
 * What a page whose Formats would be longer than one result holds reports:
 * the bound, the Format that passed it, and that fewer may fit; or, for a
 * page whose text cannot be read for its Verdict (`verdictText`), that it
 * cannot be judged.
 */
const formatsRefusedMessage = (error: Content.FormatsTooLong): string => {
  const most = error.maxLength.toLocaleString("en-US")
  switch (error.passed) {
    case "page":
      return `The page's HTML is longer than one result holds (${most} characters), so no Format of it can be made`
    case "absoluteUrls":
      return `The page is longer than one result holds (${most} characters of JSON) once its URLs are made absolute, so no Format but rawHtml can be made of it`
    case "verdictText":
      return "The page's text, as its Verdict reads it, is longer than one string holds once normalized, so the page cannot be judged and no Format of it can be made"
    default:
      return `The page's Formats are longer than one result holds (${most} characters of JSON): ${error.passed} passed it; ask for fewer Formats`
  }
}

/**
 * The reason a page whose Formats would be longer than one result holds is
 * refused, as `PageRefusal.reason` gives it: the bound, and what passed it,
 * the page, its HTML or its text, never a Format, since such a caller may
 * ask for none.
 */
const formatsRefusedReason = (error: Content.FormatsTooLong): string => {
  const most = error.maxLength.toLocaleString("en-US")
  switch (error.passed) {
    case "page":
      return `its HTML is longer than one result holds (${most} characters)`
    case "absoluteUrls":
      return `it is longer than one result holds (${most} characters of JSON) once its URLs are made absolute`
    case "verdictText":
      return "its text, as its Verdict reads it, is longer than one string holds once normalized"
    case "rawHtml":
      return `its HTML is longer than one result holds (${most} characters of JSON)`
    default:
      return `it is longer than one result holds (${most} characters of JSON)`
  }
}

/** What a page that alone takes more memory to read than a Content worker has does. */
const pageTooLarge = "takes more memory to read than a Content worker has"

/** What a page that alone takes more memory to read than a Content worker has reports. */
const pageTooLargeMessage = `The page ${pageTooLarge}, so no Format of it can be made`

/**
 * What a text response, such as `text/plain` or JSON, is when the document a
 * browser shows it in is longer than the HTML Content parses: in it `&`
 * takes five characters, and `<` and `>` four.
 */
const textTooLong = `is text whose document, as a browser shows it, is longer than the HTML Xrio parses (${
  maxFormatsLength.toLocaleString("en-US")
} characters, in which & takes five and < and > four)`

/** Why a PDF's text cannot be read. */
const pdfUnreadable = (error: Content.UnreadablePdf) =>
  ({
    needsPassword: "that needs a password to open; Xrio reads PDFs anyone can open",
    tooLarge: "too large to read",
    damaged: `too damaged to read${UrlNaming.siteText(`: ${error.detail}`)}`
  })[error.reason]

const isHttpUrl = Schema.is(HttpUrl)

/**
 * `target` as the contract's `HttpUrl`, which a judge of redirects is given:
 * an http or https URL with no user name or password, which a URL in a log,
 * an error or a response must not carry; `undefined` for any other, or for
 * text that is no URL. Read without throwing, since a site writes it.
 */
const webUrlOf = (target: string): HttpUrl | undefined => {
  const href = URL.parse(target)?.href
  return href !== undefined && isHttpUrl(href) ? href : undefined
}

/** The `NavigationFailed` reason of a redirect not followed for leading to no URL, as Chrome names it. */
export const invalidRedirect = "ERR_INVALID_REDIRECT"

/**
 * The `NavigationFailed` reason of a redirect not followed for leading to a
 * URL of another scheme or with a user name or password, as Chrome names it.
 */
export const unsafeRedirect = "ERR_UNSAFE_REDIRECT"

/**
 * The error of a redirect that is not followed, unjudged, for leading to no
 * `HttpUrl` (`webUrlOf`), named as Chrome names its own refusals:
 * `ERR_INVALID_REDIRECT` for one that leads to no URL, and
 * `ERR_UNSAFE_REDIRECT` for one that leads to a URL of another scheme or
 * with a user name or password, which the message tells apart without
 * naming the target.
 */
const redirectNotFollowed = (error: Page.RedirectRefused) => {
  const parsed = URL.parse(error.target)
  const [reason, why] = parsed === null
    ? [invalidRedirect, "to no URL"]
    : parsed.protocol === "http:" || parsed.protocol === "https:"
    ? [unsafeRedirect, "to a URL with a user name or password"]
    : [unsafeRedirect, "to a URL other than http or https"]
  const page = UrlNaming.named(error.url)
  return new NavigationFailed({
    message: `${page} could not be loaded: it redirected ${why}, which is not followed (${reason})`,
    reason
  })
}

/**
 * The caller's `judge` of a page's redirects, if any
 * (`RedirectOptions.judgeRedirect`), as a navigation's `mayFollow`: a
 * redirect to an `HttpUrl` is followed when the judge succeeds, and one it
 * fails is not, the failure kept by the redirect it refused
 * (`Redirect.requestId`) for `refusalOf` to give, so that a navigation
 * ends with the judge's failure for the redirect that stopped it, not one
 * the browser had given up by the time it was refused, as when a newer
 * navigation replaced it. A redirect to anything else is never followed, nor
 * the judge asked of it, and `refusalOf` gives nothing for it.
 */
const redirectJudging = <J>(judge: RedirectOptions<J>["judgeRedirect"]) => {
  const refusals = new Map<string, { readonly error: J }>()
  const mayFollow: AttemptPlan["mayFollow"] = judge === undefined ? undefined : (redirect: Page.Redirect) => {
    const url = webUrlOf(redirect.target)
    if (url === undefined) return Effect.succeed(false)
    return judge(url, redirect.url).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.sync(() => {
          refusals.set(redirect.requestId, { error })
          return false
        })
      )
    )
  }
  return {
    mayFollow,
    refusalOf: (refused: Pick<Page.RedirectRefused, "requestId">) => refusals.get(refused.requestId)
  }
}

/**
 * A Fetch's run ended at a redirect its `mayFollow` refused, the one the
 * browser paused by `requestId`, with the `meta` of how the Fetch ran until
 * then once one of its attempts began, as the Fetch's other errors carry it,
 * for `withRedirectJudge` to give its judge's failure with.
 */
export class RedirectStopped extends Schema.TaggedError<RedirectStopped>()("RedirectStopped", {
  requestId: Schema.String,
  meta: Schema.optionalKey(FailureMeta)
}) {}

/**
 * Runs a Fetch, `run`, with the caller's `judge` of its page's redirects, if
 * any, as the attempts' `mayFollow` (`redirectJudging`): one the judge fails
 * ends the Fetch with that failure, given again with the `meta` the run
 * ended with, when it has one (`RedirectRefusal.withMeta`), and one to
 * anything but an `HttpUrl` ends `run` as `redirectNotFollowed` says.
 */
export const withRedirectJudge = <J, A, E, R>(
  judge: PageRedirectOptions<J>["judgeRedirect"],
  run: (mayFollow: AttemptPlan["mayFollow"]) => Effect.Effect<A, E | RedirectStopped, R>
): Effect.Effect<A, E | J | Internal, R> =>
  Effect.suspend(() => {
    const judging = redirectJudging(judge)
    return run(judging.mayFollow).pipe(
      Effect.catch((error): Effect.Effect<never, E | J | Internal> => {
        if (!(error instanceof RedirectStopped)) return Effect.fail(error)
        const refused = judging.refusalOf(error)
        if (refused === undefined) {
          return Effect.fail(new Internal({ message: "A redirect was refused that its judge did not refuse" }))
        }
        return Effect.fail(error.meta === undefined ? refused.error : refused.error.withMeta(error.meta))
      })
    )
  })

/** What a response whose body is longer than the Fetcher reads did, which says how long it may be. */
const bodyTooLong = (error: Page.BodyTooLarge) => {
  const mebibytes = error.maxBodyBytes / mebibyte
  const most = Number.isInteger(mebibytes) ? `${mebibytes} MiB` : `${error.maxBodyBytes} bytes`
  return `sent a body larger than ${most}, the most the Engine reads of one response`
}

/** What `captureWhileShown` is told, and tells, of the page as the capture goes. */
export interface CaptureHooks<E> {
  /** An image too long, as it comes, before the look that decides it, unless the page has already moved on. */
  readonly tooLong?: (error: E) => void
  /**
   * The page's count of committed documents, as its events tell it with no
   * command, and the count as the read that judged the document drawn had
   * it: another count means the page has left that document since, before
   * the capture began included, whatever it shows now.
   */
  readonly revision?: { readonly at: number; readonly now: () => number }
}

/**
 * `capture` of the document `loaderId` while it is the page's, by
 * `current`'s look at the page's document, every 100 ms: `undefined` once
 * another has replaced it, whether the capture was still running then or
 * ended with an image too long (`ScreenshotTooLong`), which a capture of a
 * replaced document does not refuse; the capture's own outcome otherwise.
 * After an image too long, a page that has moved on since the document drawn
 * was judged, as its revision tells, gives it up at once, with nothing told;
 * otherwise `tooLong` is told, and the look decides: a look that fails
 * leaves it refused unless the page has moved on meanwhile. Once the
 * capture has its outcome, the looks every 100 ms no longer end the race
 * but by seeing another document, so that one in flight that fails then
 * cannot hide it. An image that comes once the page has moved on, by its
 * revision, is given up too, so that no image of another document, or of
 * the same one come back to, is taken for the one judged.
 */
export const captureWhileShown = Effect.fn("Fetcher.captureWhileShown")(function*<
  A,
  E extends { readonly _tag: string },
  R,
  E2,
  R2
>(
  capture: Effect.Effect<A, E, R>,
  current: Effect.Effect<{ readonly loaderId: string }, E2, R2>,
  loaderId: string,
  hooks: CaptureHooks<E> = {}
) {
  let captured = false
  const movedOn = () => hooks.revision !== undefined && hooks.revision.now() !== hooks.revision.at
  return yield* Effect.raceFirst(
    capture.pipe(
      // An image of a page that has moved on since the document drawn was judged is of another document, or of
      // that one come back to: given up as any capture of a replaced document is.
      Effect.map((image) => movedOn() ? undefined : image),
      Effect.onExit(() =>
        Effect.sync(() => {
          captured = true
        })
      ),
      Effect.catchIf(
        (error) => error._tag === "ScreenshotTooLong",
        (refused) =>
          Effect.suspend(() => {
            if (movedOn()) return Effect.succeed(undefined)
            hooks.tooLong?.(refused)
            return current.pipe(
              Effect.matchEffect({
                onFailure: () => movedOn() ? Effect.succeed(undefined) : Effect.fail(refused),
                onSuccess: (now) =>
                  now.loaderId !== loaderId || movedOn() ? Effect.succeed(undefined) : Effect.fail(refused)
              })
            )
          })
      )
    ),
    Effect.gen(function*() {
      const look = current.pipe(Effect.catch((error) => captured ? Effect.never : Effect.fail(error)))
      while ((yield* look).loaderId === loaderId) yield* Effect.sleep("100 millis")
      return undefined
    })
  )
})

/**
 * `capture` of the document a read judged, `judged`, its loader and the
 * page's revision as that read had it, while it is the page's
 * (`captureWhileShown`, by `snapshot`'s looks and its `revision`): a commit
 * after that read, before the capture began included, counts as the page
 * having left it. `keep` is given an image too long, with that revision, as
 * it comes, unless the page has already moved on.
 */
export const captureOfJudged = <A, E extends { readonly _tag: string }, R, E2, R2>(
  capture: Effect.Effect<A, E, R>,
  judged: { readonly loaderId: string; readonly revision: number },
  snapshot: { (): Effect.Effect<{ readonly loaderId: string }, E2, R2>; readonly revision: () => number },
  keep: (error: E, at: number) => void
) =>
  captureWhileShown(capture, snapshot(), judged.loaderId, {
    tooLong: (error) => keep(error, judged.revision),
    revision: { at: judged.revision, now: snapshot.revision }
  })

/**
 * The refusal of a Screenshot whose image came too long, kept with the
 * page's revision as the read that judged its document had it
 * (`CaptureHooks.revision`): `now`
 * gives it only while the page is still at that revision, as its events tell
 * at that moment, so that whatever reads it, the page's failure or the
 * Fetch's time, never finds one of a document the page has left, though it
 * came back to it. One kept once `over` says the Fetch's time limit is over
 * (`TimeLimit.isOver`) is ignored, so that an image that came too long past
 * the time cannot change what the Fetch answers.
 */
export const screenshotRefusal = (revision: () => number, over: () => boolean) => {
  let kept: { readonly refusal: InvalidRequest; readonly at: number } | undefined
  return {
    keep: (refusal: InvalidRequest, at: number) => {
      if (!over()) kept = { refusal, at }
    },
    now: (): InvalidRequest | undefined => kept !== undefined && revision() === kept.at ? kept.refusal : undefined
  }
}

/**
 * `pageFailed`, the page's own failure while it is drawn, but for one that
 * comes once `refusal` gives a refusal: a Screenshot whose image came too
 * long, of a document no other was seen to replace, which ends the Fetch
 * with that refusal, whatever fails while the document is checked.
 */
export const failedOrRefused = <E>(
  pageFailed: Effect.Effect<never, E>,
  refusal: () => InvalidRequest | undefined
): Effect.Effect<never, E | InvalidRequest> => pageFailed.pipe(Effect.catch((error) => Effect.fail(refusal() ?? error)))

/**
 * The error for a page whose Screenshot is longer than one may be
 * (`maxScreenshotLength`), which names `url` without its query, and which
 * was not kept.
 */
export const screenshotTooLong = (url: string) =>
  new InvalidRequest({
    message: `The Screenshot of ${UrlNaming.named(url)} is longer than ${
      maxScreenshotLength.toLocaleString("en-US")
    } characters of base64, the most one Screenshot may take`
  })

/** How one page of a request of several URLs ended, before its Screenshot is counted: its result, or its error. */
export interface PageOutcome {
  readonly url: FetchUrlsRequest["urls"][number]
  readonly requestId: string
  readonly outcome: Result.Result<FetchResponse, FetchError>
}

// What a Screenshot takes in a page's JSON: its field, and its base64, which needs no escape.
const screenshotLength = (screenshot: ScreenshotData) =>
  ",\"screenshot\":".length + JSON.stringify({ ...screenshot, data: "" }).length + screenshot.data.length
const screenshotOf = ({ outcome }: PageOutcome) =>
  Result.isSuccess(outcome)
    ? outcome.success.data.screenshot
    : outcome.failure._tag === "Blocked"
    ? outcome.failure.page?.screenshot
    : undefined

// Which bound a page's Screenshot would pass: the request's Screenshots' together, or the response's length.
type Passed = "screenshots" | "response"

/**
 * The response to a request of several URLs, its pages in `data` and
 * `requestMeta` as its `meta`, their Screenshots counted once all have
 * ended (`maxScreenshotsLength`): the results' first, in the order of
 * `urls`, then the refused pages' (`Blocked.page`), in that order too, so
 * that the image of a page the site refused, which a request carries by
 * default, never costs a result its own. A page whose Screenshot would take
 * the total past `bound` characters, or the response, written as JSON, past
 * `maxResponseLength`, the most one string holds, loses it: a result fails
 * with `InvalidRequest` naming the bound it would pass, with its request's
 * id and how it ran (`failureMetaOf`, none for a result from the cache), its
 * Formats not given, and a refused page stays refused without it. The pages
 * after it are counted on. Exactly: a page keeps its Screenshot when the
 * Screenshots kept with it stay within `bound` and the response, the pages
 * after it decided by this same rule, stays within `maxResponseLength`. So
 * the response is within `maxResponseLength` whenever any choice of the
 * Screenshots to keep within `bound` gives one that is, and the Screenshots
 * kept are those of the earliest pages in that order that can be. A request has at most
 * `maxFetchUrls` pages, so trying each page both ways, on lengths counted
 * once, follows at most 1,024 paths of ten steps.
 */
export const withinScreenshotsLength = (
  pages: Arr.NonEmptyReadonlyArray<PageOutcome>,
  bound: number,
  requestMeta: RequestMeta,
  maxResponseLength: number = constants.MAX_STRING_LENGTH
): FetchUrlsResponse => {
  // Each page as it ends.
  const ended = Arr.map(pages, ({ outcome, requestId, url }): EndedPage =>
    Result.isSuccess(outcome)
      ? { url, status: "succeeded", ...outcome.success }
      : { url, status: "failed", ...toErrorBody(outcome.failure, requestId) })
  // Without a Screenshot, nothing is lost, and nothing need be written out to count.
  if (!pages.some((page) => screenshotOf(page) !== undefined)) return { data: { pages: ended }, meta: requestMeta }
  const refusal = (url: string, passed: Passed) =>
    passed === "screenshots"
      ? `The Screenshot of ${UrlNaming.named(url)} would take this request's Screenshots past ${
        bound.toLocaleString("en-US")
      } characters of base64 together, the most one request's may take`
      : `The Screenshot of ${UrlNaming.named(url)} would take this request's response past ${
        maxResponseLength.toLocaleString("en-US")
      } characters of JSON, the most one string holds`
  // A page without its Screenshot, for the bound it would pass.
  const lostAs = ({ outcome, requestId, url }: PageOutcome, passed: Passed): EndedPage => {
    if (Result.isSuccess(outcome)) {
      const { meta } = outcome.success
      const failureMeta = failureMetaOf(meta)
      const refused = new InvalidRequest({
        message: refusal(url, passed),
        ...(failureMeta === undefined ? {} : { meta: failureMeta })
      })
      return { url, status: "failed", ...toErrorBody(refused, meta.requestId) }
    }
    const error = outcome.failure
    if (error._tag !== "Blocked" || error.page === undefined) {
      return { url, status: "failed", ...toErrorBody(error, requestId) }
    }
    const { screenshot: _screenshot, ...page } = error.page
    const kept = new Blocked({
      message: error.message,
      verdict: error.verdict,
      status: error.status,
      attempts: error.attempts,
      page,
      ...(error.meta === undefined ? {} : { meta: error.meta })
    })
    return { url, status: "failed", ...toErrorBody(kept, requestId) }
  }
  // Each page with what counting it needs: as it ended, its length kept, and, with a Screenshot, its length lost
  // for each bound it could pass.
  const counting = Arr.map(Arr.zip(pages, ended), ([page, whole]) => {
    const screenshot = screenshotOf(page)
    if (screenshot === undefined) return { whole, kept: JSON.stringify(whole).length, lost: undefined }
    const screenshots = JSON.stringify(lostAs(page, "screenshots")).length
    // A refused page's loss names no bound, so it is written out once.
    const lost = {
      screenshots,
      response: whole.status === "failed" ? screenshots : JSON.stringify(lostAs(page, "response")).length
    }
    // A refused page differs from its loss by its Screenshot alone; a result's loss is another page.
    const kept = whole.status === "failed"
      ? lost.screenshots + screenshotLength(screenshot)
      : JSON.stringify({ ...whole, data: { ...whole.data, screenshot: undefined } }).length +
        screenshotLength(screenshot)
    return { whole, kept, lost: { page, screenshot, ...lost } }
  })
  // The pages in the order their Screenshots are counted: the results, then the pages the site refused, each in
  // the order of `urls`. A response's length is the same in any order.
  const order = [
    ...counting.flatMap((page, index) => page.whole.status === "succeeded" ? [index] : []),
    ...counting.flatMap((page, index) => page.whole.status === "succeeded" ? [] : [index])
  ]
  // How each page from `position` of `order` on ends, by the rule above, given the Screenshots kept before it and
  // the length of the response so far, with the response's length once all have: `kept`, or the bound its
  // Screenshot would pass.
  const decide = (
    position: number,
    screenshots: number,
    response: number
  ): { readonly ends: ReadonlyArray<"kept" | Passed>; readonly response: number } => {
    const page = counting[order[position] ?? counting.length]
    if (page === undefined) return { ends: [], response }
    const { kept, lost } = page
    if (lost === undefined) {
      const rest = decide(position + 1, screenshots, response + kept)
      return { ends: ["kept", ...rest.ends], response: rest.response }
    }
    const total = screenshots + lost.screenshot.data.length
    if (total <= bound) {
      const rest = decide(position + 1, total, response + kept)
      if (rest.response <= maxResponseLength) return { ends: ["kept", ...rest.ends], response: rest.response }
    }
    const passed: Passed = total > bound ? "screenshots" : "response"
    const rest = decide(position + 1, screenshots, response + lost[passed])
    return { ends: [passed, ...rest.ends], response: rest.response }
  }
  // The response with no page, and then its pages apart by commas.
  const { ends } = decide(0, 0, JSON.stringify({ data: { pages: [] }, meta: requestMeta }).length + pages.length - 1)
  // Each page's end, by its place among the URLs.
  const endOf = new Map(order.map((index, position) => [index, ends[position]]))
  const kept = Arr.map(counting, ({ lost, whole }, index) => {
    const end = endOf.get(index)
    return lost === undefined || end === undefined || end === "kept" ? whole : lostAs(lost.page, end)
  })
  return { data: { pages: kept }, meta: requestMeta }
}

/**
 * The longest answer of the browser's the Engine reads for a page's HTML,
 * as the browser built it (`Page.contentWithin`): the longest that can hold
 * an HTML Content parses, `maxFormatsLength` UTF-16 code units, at six bytes
 * each, as Chrome writes one outside ASCII in JSON, with the answer's own
 * fields, about 192 MiB. One longer holds more than Content parses, so it
 * is refused as such a page is, once the answer has ended, none of it kept
 * past the bound.
 */
export const maxHtmlAnswerBytes: Page.BodyBytes = Page.BodyBytes.make(6 * maxFormatsLength + 1024)

// The types of a document a browser shows as an HTML page, by the type its response names, as Chrome gives it.
const htmlTypes: ReadonlySet<string> = new Set(["text/html", "application/xhtml+xml"])

/**
 * `askedFor`, the address a document of `mediaType` is judged as led to
 * from, when the document is an HTML page, and none otherwise: only an HTML
 * page says, by its address, why the site led the page to it
 * (`Verdict.Attempt`'s `askedFor`); a PDF, an image, a drawing, XML or text
 * does not.
 */
const askedForAPage = (mediaType: string, askedFor: string | undefined): string | undefined =>
  htmlTypes.has(mediaType) ? askedFor : undefined

/**
 * The message of the `InvalidRequest` for a page whose HTML, as the browser
 * built it, is longer than its answer may be (`maxHtmlAnswerBytes`), which
 * `html` names: longer than Content parses, as Content refuses a page.
 */
const htmlRefusal = (html: string) => `${htmlTooLong(html)}, so no Format of it can be made`

/** What `html`, a page's HTML as the browser built it, longer than its answer may be, is. */
const htmlTooLong = (html: string) =>
  `${html}, as the browser built it, is longer than Xrio parses (${
    maxFormatsLength.toLocaleString("en-US")
  } characters)`

/**
 * The error for a page that went on to another document during each of its
 * Screenshot's three captures in one Fetch, which the page did, not the
 * Engine, so the Fetch is not tried again. Each draw of a whole page fires a
 * `resize` event at the page, so a page that loads another document at that
 * event commonly does so during each capture, where a viewport Screenshot,
 * which fires none, can be taken. A capture is kept when the page is still on
 * the document it drew once the capture is done.
 */
export const screenshotRefused = (url: string, area: ScreenshotArea) =>
  new InvalidRequest({
    message: `${UrlNaming.named(url)} went on to another document during each capture of its Screenshot${
      area === "page"
        ? ": drawing the whole page fires a resize event at it, which a viewport Screenshot does not"
        : ""
    }`
  })

/**
 * What a page closed because one of its targets was not set up reports: the
 * `reason` of a Fetch's `NavigationFailed`, and the `message` of a diagnosis's
 * error.
 */
const targetNotSetUp = "TARGET_NOT_SET_UP"

/**
 * The error for a page closed because one of its targets was not set up, its
 * set-up having failed: a command the browser refused, or a defect of the
 * Engine's, as when a follower's set-up throws, which a new Session would
 * meet too, so it is not the browser's failure (`browserFailureIn`).
 */
export const notSetUp = (error: Targets.TargetNotSetUp) =>
  new NavigationFailed({ message: error.message, reason: targetNotSetUp })

/**
 * The error for a page whose renderer crashed, while it loaded or after, as
 * during an action: it names the document the page was at, without its
 * query, fragment or credentials.
 */
export const rendererCrashed = (error: Page.PageCrashed) =>
  new NavigationFailed({
    message: `The page's renderer crashed at ${UrlNaming.named(error.url)}`,
    reason: "PAGE_CRASHED"
  })

/**
 * Runs `effect` with the Session's page, failing as soon as one of the
 * Session's targets is not set up: its page is then closed, and whatever
 * `effect` reads of it would fail without naming the cause.
 */
const whileSetUp = <A, E, R>(session: Session, effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, session.failed)

/**
 * How an attempt's page fails apart from what the attempt does with it:
 * one of the Session's targets not set up, or the browser's failure of the
 * page (`browserLost`). It never succeeds.
 */
type PageFailed = Effect.Effect<
  never,
  Targets.TargetNotSetUp | Page.PageCrashed | CdpConnectionClosed | CdpTargetGone
>

/**
 * Fails once the browser has failed the page `snapshot` observes, which then
 * answers nothing more: its renderer crashed (`snapshot.crashed`), or the
 * Session's connection to the browser closed, with why it closed
 * (`connectionLost`); it never succeeds. An attempt races all it does
 * with the page once its document is observed with this, so that the
 * browser's failure ends whatever it waits for, a read, a navigation or the
 * network going quiet, while time is left for another Session.
 */
const browserLost = (session: Session, snapshot: Page.CurrentDocument) =>
  Effect.raceFirst(snapshot.crashed, connectionLost(session))

/**
 * Fails once the Session's connection to the browser has closed, with why it
 * closed, as the connection's own channel ends; it never succeeds. Of
 * `browserLost`, what an attempt with no document observer, in `http` Mode,
 * races: its held navigation races the crash itself.
 */
const connectionLost = (session: Session) => session.browserContext.connection.ended()

/**
 * What an attempt was stopped on that ends its Fetch, whatever came before
 * it and however the attempt then ends: a body past the bound, or a redirect
 * the attempt's `mayFollow` refused, by its judge or unjudged for where it
 * leads, which the page did not get.
 */
export type Refused = Page.BodyTooLarge | Page.RedirectRefused

/**
 * `hold`, an `http` Mode attempt's held navigation, raced with `lost`, the
 * loss of its browser's connection. A body past the bound the hold has
 * found, or a redirect it refused, as `stoppedOn` gives either, is the
 * attempt's end though the connection is then lost as its request is
 * failed: the response, not the browser, ended it, so that no retry takes a
 * new Session for it.
 */
export const heldOrLost = Effect.fn("Fetcher.heldOrLost")(function*<A, E, R, E2, R2, S extends Refused>(
  hold: Effect.Effect<A, E, R>,
  lost: Effect.Effect<never, E2, R2>,
  stoppedOn: () => S | undefined
) {
  return yield* Effect.raceFirst(
    hold,
    lost.pipe(
      Effect.catch((error) => {
        const found = stoppedOn()
        return found === undefined ? Effect.fail(error) : Effect.succeed<S>(found)
      })
    )
  )
})

/**
 * Starts the attempt's turn among its Site's requests unless the browser is
 * lost (`lost`), and fails with the loss if it is: one already lost, before
 * the turn's start can take the Site's next start, which it does in a step
 * of its own that a race with the loss would end only after; and one lost
 * while the turn waits.
 */
const startTurn = Effect.fn("Fetcher.startTurn")(function*<E>(turn: Turn, lost: Effect.Effect<never, E>) {
  yield* Effect.timeoutOption(lost, Duration.zero)
  return yield* Effect.raceFirst(turn.start, lost)
})

/**
 * Where a Fetch's caller asked its pages to arrive from: from no page
 * (`referer: null`), from its own referer, or, asking nothing, from the
 * default, Google's results, in a Session that can (`navigationOf`).
 */
type Arrival =
  | { readonly _tag: "None" }
  | { readonly _tag: "Referer"; readonly referer: string }
  | { readonly _tag: "Default"; readonly url: string }

/**
 * Where a Fetch of `url` arrives from when its caller names nothing: a link
 * on Google's results. That is a common way to reach a page for the first
 * time, where a first visit with no referer reads as an address typed in or
 * opened from outside the browser. The results page's policy, `origin`,
 * sends its origin alone, to an http page too. Such a link leads through
 * Google's redirecting page, `/goto`, so the page's request is the one after
 * a redirect: the navigation is sent through that page, whose request the
 * browser answers itself with the redirect, before anything of it is sent,
 * so nothing reaches Google.
 */
const defaultArrival = (url: string) => ({
  referrer: "https://www.google.com/",
  referrerPolicy: "origin" as const,
  through: `https://www.google.com/goto?${new URLSearchParams({ url: new URL(url).href }).toString()}`
})

/** The refusal of a caller's referer by a browser that would send it unlike any visit from a link. */
const refererRefused = () =>
  new InvalidRequest({
    message: "A referer needs Xrio Browser: this browser would send it as no visit from a link does"
  })

/**
 * Refuses a referer the browser would send unlike any visit from a link,
 * before anything starts, by the first browser the pool started: only Xrio
 * Browser's Sessions arrive from a referrer as a link on the referring page
 * does, and any other Chrome sends it with `Sec-Fetch-Site: none`. Each
 * Session refuses it again by its own browser (`navigationOf`), should a
 * later one not be Xrio Browser.
 */
const checkReferer = (request: Pick<FetchRequest, "referer">, pool: SessionPool["Service"]) =>
  request.referer === undefined || request.referer === null || pool.xrioBrowser
    ? Effect.void
    : Effect.fail(refererRefused())

/**
 * An attempt's arrival as its Session's navigation takes it, by the
 * Session's own browser (`Session.xrioBrowser`, `Session.navigatesThrough`),
 * which can differ from the first browser the pool started. Only Xrio
 * Browser's Sessions arrive from a referrer as a link on the referring page
 * does: in any other Chrome, which would send it with `Sec-Fetch-Site:
 * none`, a caller's referer is refused, and the default is no referer. In
 * Xrio Browser, the default is {@link defaultArrival}, sent through Google's
 * redirecting page where the browser knows `Xrio.navigateThrough`, and
 * otherwise from Google's results directly, as an earlier build arrives.
 */
const navigationOf = (
  arrival: Arrival,
  session: Session
): Effect.Effect<Pick<Page.NavigateOptions, "referrer" | "referrerPolicy" | "through">, InvalidRequest> => {
  if (arrival._tag === "None") return Effect.succeed({})
  if (arrival._tag === "Referer") {
    return session.xrioBrowser ? Effect.succeed({ referrer: arrival.referer }) : Effect.fail(refererRefused())
  }
  if (!session.xrioBrowser) return Effect.succeed({})
  const { through, ...referred } = defaultArrival(arrival.url)
  return Effect.succeed(
    session.navigatesThrough
      ? { ...referred, through: { url: through, browserContext: session.browserContext } }
      : referred
  )
}

/**
 * Where an attempt's page arrives from: no page, when the caller asks for
 * none; the caller's referer; or, when it names nothing, the default, which
 * each Session resolves by its own browser (`navigationOf`). Every Fetch's
 * first page in a Session is its Fresh Session's first visit to the Site,
 * which is where the default belongs. A second attempt after a first that
 * arrived from Google's results and was refused (`blocked`) arrives from no
 * page instead, as `referer: null` does; after a first that arrived from no
 * page, as the default does in a Session of a browser other than Xrio
 * Browser, it arrives by the default: some sites refuse a first visit from
 * Google's results that they serve when it comes as an address typed in, so
 * one of the attempts the Retry Rules already take arrives that other common
 * way, and the attempts after it by the default again. A referer the caller
 * names, `null` included, holds for every attempt. The page an escalation
 * loads in the same Session, after one that was no block, takes its own
 * attempt's arrival: with no referer named, the default again, as a result
 * opened again from the same results page in a new tab once the first has
 * closed, even when the attempt before it was the second after a refusal and
 * sent no referer.
 */
const arrivalOf = (
  request: Pick<FetchRequest, "referer" | "url">,
  attempt: number,
  first: Pick<Retried, "ended" | "arrivedFromResults"> | undefined
): Arrival => {
  if (request.referer === null) return { _tag: "None" }
  if (request.referer !== undefined) return { _tag: "Referer", referer: request.referer }
  return attempt === 2 && first?.arrivedFromResults === true && first.ended._tag === "Verdict" &&
      first.ended.verdict === "blocked"
    ? { _tag: "None" }
    : { _tag: "Default", url: request.url }
}

/**
 * An attempt's arrival as its Session's navigation takes it
 * (`navigationOf`), telling the Fetch whether it arrives from Google's
 * results, which decides the second attempt's after a refusal (`arrivalOf`).
 */
const arrivalFor = Effect.fn("Fetcher.arrivalFor")(function*(plan: AttemptPlan, session: Session) {
  const navigation = yield* navigationOf(plan.arrival, session)
  yield* plan.arrived(plan.arrival._tag === "Default" && navigation.referrer !== undefined)
  return navigation
})

/**
 * How long an attempt's redirects have been judged, on the monotonic clock:
 * time the Site's first answer is not waited for (`answeredBy`).
 */
export interface JudgingTime {
  /** Runs `judging`, counting its time. */
  readonly timed: <A, E, R>(judging: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** The time spent judging by `now`, a judging still under way counted to `now`. */
  readonly spentBy: (now: Monotonic.Moment) => number
}

/** A count of an attempt's judging time, from none. */
export const judgingTime = (): JudgingTime => {
  let spent = 0
  let since: Monotonic.Moment | undefined
  return {
    timed: (judging) =>
      Effect.acquireUseRelease(
        Effect.tap(Monotonic.now, (now) =>
          Effect.sync(() => {
            since = now
          })),
        () => judging,
        () =>
          Effect.map(Monotonic.now, (now) => {
            spent += now - (since ?? now)
            since = undefined
          })
      ),
    spentBy: (now) => spent + (since === undefined ? 0 : now - since)
  }
}

/**
 * The page's redirects judged in its turn by the attempt's `mayFollow`, if it
 * has one. None is told to the Site's politeness limits, as a redirect the
 * browser follows unjudged is not: a judge changes which targets are asked
 * for, and nothing else the limits count, as the Site's errors in a row. Its
 * judging is timed by `time`, which moves the wait for the page's first
 * answer back by as much (`answeredBy`), while the page keeps its place in
 * flight (`RedirectOptions.judgeRedirect`). `onRefused` hears of a refusal,
 * since the browser then fails its request and the navigation ends with no
 * other answer, which the limits must not read as none at all.
 */
export const judgingInTurn = (
  mayFollow: AttemptPlan["mayFollow"],
  time: JudgingTime,
  onRefused: () => void
): Pick<Page.HoldOptions, "mayFollow"> =>
  mayFollow === undefined ? {} : {
    mayFollow: (redirect) =>
      time.timed(mayFollow(redirect)).pipe(
        Effect.tap((follows) => follows ? Effect.void : Effect.sync(onRefused))
      )
  }

/** A response, by its status and headers, as the politeness limits read it. */
const respondedAs = (status: number, headers: Protocol.Network.Headers): Responded => ({
  _tag: "Responded",
  status,
  retryAfter: headerOf(headers, "retry-after")
})

/** A document's response, as the politeness limits read it. */
const respondedWith = (response: Protocol.Network.Response): Responded => respondedAs(response.status, response.headers)

/**
 * A response paused at the DevTools Fetch domain, to be read or held, as the
 * politeness limits read it: by its status and headers.
 */
const respondedPaused = (response: Pick<Page.HeldResponse, "status" | "headers">): Responded =>
  respondedAs(response.status, joinedHeaders(response.headers))

/**
 * The first answer of 400 or more to `page`'s documents, from its headers as
 * the network received them (`Page.observeDocumentResponses`), as the Site's
 * limits read it, with its status and the URL it answered, a redirect's
 * included: the browser gives a hold at the response a text
 * response only once it has sniffed 1,024 bytes of it, or its end, so an
 * error whose body stalls short of that is read from its headers. Subscribed
 * as it is called, and never succeeds when no such answer comes.
 */
const errorAsReceived = Effect.fn("Fetcher.errorAsReceived")(function*(page: Page.Page) {
  const responses = yield* Page.observeDocumentResponses(page)
  return Stream.runHead(responses.pipe(
    Stream.filterMap((response) =>
      response._tag === "Network" && response.status >= 400
        ? Result.succeed({
          url: response.url,
          status: response.status,
          answer: respondedAs(response.status, response.headers)
        })
        : Result.failVoid
    )
  )).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })))
})

/**
 * Whether a 2xx's `body`, read no further than `maxBytes`, is its whole body,
 * as `FetchedFile.whole` says.
 */
const knownWhole = (headers: Page.HeldResponse["headers"], body: Uint8Array, maxBytes: number): boolean => {
  if (body.byteLength < maxBytes) return true
  const encoding = headerOf(joinedHeaders(headers), "content-encoding")?.trim().toLowerCase() ?? ""
  return (encoding === "" || encoding === "identity") && Page.declaredLength(headers) === body.byteLength
}

/**
 * An attempt's page did not come in time: the Verdict `timeout`, which a
 * Fetch that ends with it reports as `Timeout`. `answered` when a response
 * of the site's came for the page before then, its headers alone enough, a
 * redirect's and an error's among them, which is what the Retry Rules count
 * an attempt answered by (`siteAnswerOf`): so the Fetch's error says that the
 * site did not answer exactly when the rules count it so. It says nothing of
 * what came after a redirect: whether the page it led to was asked for, and
 * what it sent, rest on the order of the browser's reports.
 */
export class NoAnswer extends Schema.TaggedError<NoAnswer>()("NoAnswer", {
  url: Schema.String,
  answered: Schema.optional(Schema.Literal(true))
}) {}

/**
 * A response held in `http` Mode that is no page, such as an image, which
 * Chrome shows in a viewer of its own: a Fetch that ends with it reports it
 * as `InvalidRequest`, which names its type.
 */
export class NotAPage extends Schema.TaggedError<NotAPage>()("NotAPage", {
  url: Schema.String,
  mediaType: Schema.String
}) {}

/**
 * A response that is a file to download, told by its headers as the browser
 * loads it, with no type, or by the first bytes of a body held as in `http`
 * Mode, with the type they give: a Fetch that ends with it reports it as
 * `InvalidRequest`, which names it.
 */
export class FileToDownload extends Schema.TaggedError<FileToDownload>()("FileToDownload", {
  url: Schema.String,
  mediaType: Schema.optional(Schema.String)
}) {}

/**
 * A text response held as in `http` Mode whose document, as a browser shows
 * it, is longer than the HTML Content parses: a Fetch that ends with it
 * reports it as `InvalidRequest`.
 */
export class TextTooLong extends Schema.TaggedError<TextTooLong>()("TextTooLong", {
  url: Schema.String
}) {}

/**
 * A page the Fetcher was served and refuses to read, as the attempt that met
 * it ends: it nests deeper, or makes more elements, than Xrio parses; its
 * HTML or its Formats are longer than Xrio parses or one result holds, or it
 * takes more memory to read than a Content worker has; its body is longer
 * than the Fetcher reads; or it is no page, a file to download or a PDF that
 * cannot be read.
 */
export type PageRefusalCause =
  | Content.PageTooDeep
  | Content.PageTooManyElements
  | Content.FormatsTooLong
  | Content.PageTooLarge
  | Content.UnreadablePdf
  | Page.HtmlTooLarge
  | Page.BodyTooLarge
  | NotAPage
  | FileToDownload
  | TextTooLong

/** A refusal said of the page `page` names, `clause` after it, and `after` past that in the message alone. */
const refusalSaying = (page: string, clause: string, after = "") => ({
  message: `${UrlNaming.named(page)} ${clause}${after}`,
  reason: `it ${clause}`
})

/** What a message of a page no Format can be made of ends with. */
const noFormat = ", so no Format of it can be made"

/** What a message of a response that is no page ends with. */
const fetchesPages = "; Xrio fetches pages"

/** A page's refusal: what the `InvalidRequest` a Fetch ends with says, and what its caller is told (`PageRefusal`). */
interface RefusalWords {
  readonly message: string
  readonly reason: string
}

/**
 * For each kind of page a Fetch of `url` refuses, the `message` of the
 * `InvalidRequest` it ends with, which names the page, and the `reason` a
 * caller that gives its own error is told (`PageRefusal`). A kind added to
 * `PageRefusalCause` does not compile until it has one here, and the Fetch
 * gives a caller's error for every kind this holds.
 */
const pageRefusalsOf = (url: string) =>
  ({
    PageTooDeep: (error) => refusalSaying(url, `${Content.refusalOf(error)}, more than Xrio parses`, noFormat),
    PageTooManyElements: (error) => refusalSaying(url, `${Content.refusalOf(error)}, more than Xrio parses`, noFormat),
    FormatsTooLong: (error) => ({ message: formatsRefusedMessage(error), reason: formatsRefusedReason(error) }),
    PageTooLarge: () => ({ message: pageTooLargeMessage, reason: `it ${pageTooLarge}` }),
    UnreadablePdf: (error) => refusalSaying(url, `is a PDF ${pdfUnreadable(error)}`),
    HtmlTooLarge: () => ({
      message: htmlRefusal(`The HTML of ${UrlNaming.named(url)}`),
      reason: htmlTooLong("its HTML")
    }),
    BodyTooLarge: (error) => refusalSaying(error.url, bodyTooLong(error)),
    NotAPage: (error) =>
      refusalSaying(
        error.url,
        `is ${UrlNaming.siteText(error.mediaType, "of another type")}, not a page`,
        fetchesPages
      ),
    FileToDownload: (error) =>
      refusalSaying(
        error.url,
        `is a file to download${error.mediaType === undefined ? "" : UrlNaming.siteText(`, ${error.mediaType}`)}`,
        fetchesPages
      ),
    TextTooLong: (error) => refusalSaying(error.url, textTooLong, noFormat)
  }) satisfies {
    readonly [Tag in PageRefusalCause["_tag"]]: (
      error: Extract<PageRefusalCause, { readonly _tag: Tag }>
    ) => RefusalWords
  }

/** The tags of the pages a Fetch was served and refuses to read, which `pageRefusalsOf` holds. */
const pageRefusalTags: ReadonlySet<string> = new Set(Object.keys(pageRefusalsOf("")))

/** Whether `error` is a page a Fetch was served and refuses to read. */
const isPageRefusal = (error: { readonly _tag: string }): error is PageRefusalCause => pageRefusalTags.has(error._tag)

/**
 * The `message` of the `InvalidRequest` a Fetch of `url` ends with for
 * `error`, and the `reason` a caller that gives its own error is told
 * (`PageRefusal`).
 */
export const pageRefusalOf = (error: PageRefusalCause, url: string): RefusalWords =>
  Match.valueTags(error, pageRefusalsOf(url))

/**
 * The request's wait condition did not hold by the time the request gives
 * its page: a Fetch that ends with it reports `Timeout`, with no other
 * attempt, since that time has run out.
 */
class NotReady extends Schema.TaggedError<NotReady>()("NotReady", {
  url: Schema.String,
  condition: Schema.String,
  /**
   * What the page took away from the check of the condition still being made
   * as the wait ended, between two of the check's commands, as `Page.TakenAway`
   * says: none when no check then had been made again for it.
   */
  taken: Schema.optionalKey(Schema.Literals(["document", "element"]))
}) {}

/**
 * The page at `url` went on to another document during the wait on its
 * network, and no read of the document it is on ended by the time the
 * request gives its page: a Fetch that ends with it reports `Timeout`, with
 * no other attempt, since that time has run out, and never the document the
 * page left.
 */
export class NotRead extends Schema.TaggedError<NotRead>()("NotRead", {
  url: Schema.String
}) {}

/**
 * The page at `url` went on taking away what a read of it named, between two
 * of the read's commands, until the request's time for its page ended
 * (`keptTakingAwayBy`): its document, as by going on to another, or an
 * element of it, as by taking the element out and putting another in its
 * place. A Fetch that ends with it reports `Timeout`, with no other attempt,
 * since that time has run out.
 */
export class KeptTakingAway extends Schema.TaggedError<KeptTakingAway>()("KeptTakingAway", {
  url: Schema.String,
  taken: Schema.Literals(["document", "element"])
}) {}

/** What a page went on replacing, as a message says it: its document, or the elements read in it. */
const replacedOf = (taken: Page.TakenAway["what"]) =>
  taken === "document" ? "its document" : "the elements read in its document"

/**
 * An attempt that could not begin because no time was left for its page once
 * its Session was ready. Nothing was sent for it, so a Fetch ends with the
 * attempt before it, or, when it was the first, with `Timeout`. An attempt
 * whose page gets no turn among its Site's requests (`NoTurnInTime`) has not
 * begun either.
 */
class NotBegun extends Schema.TaggedError<NotBegun>()("NotBegun", {
  message: Schema.String
}) {}

/**
 * An attempt whose Session was not prepared in the page's time, as when its
 * browser does not answer while it is set up: a Session that cannot be
 * prepared, so a Fetch ends with the attempt before it, or, when it was the
 * first, with `Timeout`.
 */
class NotPrepared extends Schema.TaggedError<NotPrepared>()("NotPrepared", {
  message: Schema.String
}) {}

/** The error for a request whose page had no time left once its Session was prepared. */
const noTimeLeft = (request: FetchRequest) =>
  new NotBegun({ message: `No time was left to load ${UrlNaming.named(request.url)} after preparing its Session` })

const notPreparedInTime = (request: FetchRequest) =>
  new NotPrepared({
    message: `The Session to load ${UrlNaming.named(request.url)} was not prepared in the page's time`
  })

/** Whether an attempt failed with `error` before anything was sent for its page. */
const notBegun = (error: unknown): error is NotBegun | NoTurnInTime =>
  error instanceof NotBegun || error instanceof NoTurnInTime

/** The error of a request whose page the Site's limits give no turn or start in time. */
const noTurn = (request: FetchRequest) => (error: NoTurnInTime) =>
  new Timeout({
    message: `${UrlNaming.named(request.url)} had no turn among ${error.site}'s requests in time: ${error.reason}`,
    timeoutMs: request.timeoutMs
  })

/**
 * The error of a request whose page the Site's limits give no turn or start
 * in time: `SiteHeld` when they hold the Site for no longer than
 * `maxSiteWaitMs` after they reported the hold, as they measured it on the
 * monotonic clock, and otherwise a `Timeout` that gives the limits' reason.
 */
export const heldOrNoTurn =
  (request: FetchRequest, maxSiteWaitMs: number) => (error: NoTurnInTime): Effect.Effect<never, SiteHeld | Timeout> =>
    error.heldUntil !== undefined && error.heldForMs !== undefined && error.heldForMs <= maxSiteWaitMs
      ? Effect.fail(new SiteHeld({ site: error.site, heldUntil: error.heldUntil }))
      : Effect.fail(noTurn(request)(error))

/**
 * A navigation, with whether the site has answered it yet, as its Site's
 * limits are told (`answered`), and whether any response of the site's has
 * come for it, a redirect's and its headers alone included (`responded`).
 */
interface Watched<A, E, R> {
  readonly navigation: Effect.Effect<A, E, R>
  readonly answered: () => boolean
  readonly responded: () => boolean
}

/** The `NoAnswer` of a page at `url`: `answered` when a response of the site's came (`Watched.responded`). */
const noAnswerOf = (url: string, responded: boolean) =>
  new NoAnswer({ url, ...(responded ? { answered: true as const } : {}) })

/**
 * `page`'s `navigation`, unless `answerBy` passes before the page has
 * `answered`: then `NoAnswer`, and the navigation is given up and the page
 * stopped. `answerBy` is moved back by the time its redirects were judged
 * (`judging`), which is no wait for the site. Without `answerBy`, the
 * navigation alone, which its own `maxWait` bounds.
 */
const answeredBy = Effect.fn("Fetcher.answeredBy")(function*<A, E, R>(
  page: Page.Page,
  { answered, navigation, responded }: Watched<A, E, R>,
  url: string,
  answerBy: Monotonic.Moment | undefined,
  judging?: JudgingTime
) {
  if (answerBy === undefined) return yield* navigation
  const reached = yield* Effect.raceFirst(
    navigation,
    Effect.gen(function*() {
      // A judging under way moves the time on as fast as the clock, so this waits again until it has ended.
      for (;;) {
        const now = yield* Monotonic.now
        const due = Monotonic.after(answerBy, judging?.spentBy(now) ?? 0)
        if (due <= now) return answered() ? yield* Effect.never : noAnswerOf(url, responded())
        yield* Effect.sleep(Duration.millis(due - now))
      }
    })
  )
  // Stopped on a fiber of its own, so that the answer is given now, however late the browser answers the stop.
  if (reached instanceof NoAnswer) yield* Effect.forkDetach(Page.stopLoading(page), { startImmediately: true })
  return reached
})

/**
 * Runs `closing` on a fiber of its own, begun at once, and waits for it until
 * `deadline` at most, in milliseconds on the monotonic clock (`Monotonic`): so
 * that what an attempt found is the answer by then, however late the browser
 * answers what closing its page and Session asks of it. Past the deadline,
 * `closing` goes on unwaited; a scope it has begun to close is closed already
 * for its parent, which does not wait for it either. A failure of `closing`,
 * which nothing may be waiting for, is logged as a warning when it ends
 * (`loggedClose`), and leaves what the attempt found as it is.
 */
export const closeBy = Effect.fn("Fetcher.closeBy")(
  function*(closing: Effect.Effect<void>, deadline: Monotonic.Moment) {
    const fiber = yield* Effect.forkDetach(loggedClose(closing), { startImmediately: true })
    const left = Math.max(0, deadline - (yield* Monotonic.now))
    yield* Fiber.await(fiber).pipe(Effect.timeoutOption(Duration.millis(left)))
  }
)

/**
 * `closing`, a failure of it logged as a warning, with its cause, rather
 * than given: the close of an attempt's page and Session, whose failure,
 * as a finalizer that dies, is reported so but changes no Fetch's answer.
 */
export const loggedClose = Effect.fn("Fetcher.loggedClose")(function*(closing: Effect.Effect<void>) {
  yield* closing.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("A Fetch's page or Session did not close cleanly; what the Fetch found stands", cause)
    )
  )
})

/**
 * Closes the scopes given, in their order, each even when closing one
 * before it failed, as a finalizer that dies does, so that a Session and
 * its Site's turn are let go however its page's close ends: fails, once all
 * are closed, with the failures of those that failed.
 */
export const closeInOrder = Effect.fn("Fetcher.closeInOrder")(function*(scopes: ReadonlyArray<Scope.Closeable>) {
  const failures: Array<Cause.Cause<never>> = []
  for (const each of scopes) {
    const exit = yield* Effect.exit(Scope.close(each, Exit.void))
    if (Exit.isFailure(exit)) failures.push(exit.cause)
  }
  yield* (failures.length === 0
    ? Effect.void
    : Effect.failCause(failures.reduce((all, each) => Cause.combine(all, each))))
})

/**
 * Closes a lent attempt's page and turns (`scopes`, in order, as
 * `closeInOrder` does), then hands its Fresh Session to its lender
 * (`handOver`), which closes it from then on. When one of them fails to
 * close, the Session is no Session left clean: it is closed, in
 * `sessionScope`, rather than handed over, and the close fails with every
 * failure.
 */
export const closeAndHandOver = Effect.fn("Fetcher.closeAndHandOver")(function*(
  scopes: ReadonlyArray<Scope.Closeable>,
  sessionScope: Scope.Closeable,
  handOver: Effect.Effect<void>
) {
  const closed = yield* Effect.exit(closeInOrder(scopes))
  if (Exit.isSuccess(closed)) return yield* handOver
  const session = yield* Effect.exit(Scope.close(sessionScope, Exit.void))
  return yield* Effect.failCause(Exit.isFailure(session) ? Cause.combine(closed.cause, session.cause) : closed.cause)
})

/**
 * Closes an attempt's page and then its turn, by `deadline` (`closeBy`),
 * for a Session kept for the next attempt: the turn though the page's close
 * fails (`closeInOrder`), so that the next attempt, in the same Session,
 * gets the Site's place this one held.
 */
export const closeKeptAttempt = Effect.fn("Fetcher.closeKeptAttempt")(function*(
  page: Scope.Closeable | undefined,
  turn: Scope.Closeable,
  deadline: Monotonic.Moment
) {
  yield* closeBy(closeInOrder([...(page === undefined ? [] : [page]), turn]), deadline)
})

/**
 * The one close of a Session's scopes, `closing`, begun at most once, by
 * whichever of its two callers comes first, on a fiber of its own: `by`,
 * an attempt's, which begins it if need be and waits for it until
 * `deadline` at most (`closeBy`); and `last`, the request scope's
 * finalizer, which begins it and waits for it only when nothing has begun
 * it, as for a page the request read, and otherwise leaves it going
 * unwaited. The scopes it closes are no other scope's children, so the
 * request's scope never closes them itself, as it would a Session whose
 * page had not finished closing by the deadline, past which the request
 * would wait again. A failure of the close is logged once, as it ends
 * (`loggedClose`), whichever began it, and changes no Fetch's answer.
 */
export const closeOnce = (closing: Effect.Effect<void>) => {
  let begun = false
  // That it has ended; a failure of it is logged once, by its own fiber, whichever caller began it.
  const done = Deferred.makeUnsafe<void>()
  // Whether this call began it.
  const begin = Effect.suspend(() => {
    if (begun) return Effect.succeed(false)
    begun = true
    return Effect.as(
      Effect.forkDetach(
        loggedClose(closing).pipe(
          Effect.withSpan("Fetcher.closeOnce"),
          Effect.ensuring(Deferred.done(done, Exit.void))
        ),
        { startImmediately: true }
      ),
      true
    )
  })
  return {
    by: (deadline: Monotonic.Moment) =>
      closeBy(Effect.asVoid(begin).pipe(Effect.andThen(Deferred.await(done))), deadline),
    last: Effect.gen(function*() {
      if (yield* begin) yield* Deferred.await(done)
    })
  }
}

/**
 * What a browser attempt ends with once a response the page did not get
 * stops it, as one past the bound does: the one place that says so. It is
 * set once, by whichever comes first: the first response the page stops on
 * (`whenStopped`), or one still being failed when the deadline comes. A
 * second set does nothing. Everything after reads it, so that no later
 * response, no answer of the browser's to a failing, late or refused, no
 * unwinding of what was stopped, and no deadline, changes what the attempt
 * ends with.
 */
export interface AttemptEnd {
  /** Sets it, unless it is set already. */
  readonly set: (response: Page.Stop) => void
  /** What it is set to; `None` until it is. */
  readonly get: () => Option.Option<Page.Stop>
  /** Waits until it is set, and gives what it was set to. */
  readonly whenSet: Effect.Effect<Page.Stop>
}

/**
 * An attempt's end (`AttemptEnd`) on the page's `bodies`. The page's first
 * stop is taken before anything else sets it, as it is read, so that a
 * stop the page met first is what the attempt ends with, though nothing had
 * read it yet when the deadline came. `onSet` hears what it is set to, as it
 * is set, so that the Fetch's own deadline answers with it too.
 */
export const attemptEnd = (
  bodies: Pick<Page.DocumentBodies, "whenStopped" | "firstStopped">,
  onSet: (response: Page.Stop) => void = () => {}
): AttemptEnd => {
  const once = Deferred.makeUnsafe<Page.Stop>()
  let value: Page.Stop | undefined
  // Published, and told, before any waiter wakes, as a waiter may resume at
  // once and read it.
  const setOnce = (response: Page.Stop) => {
    if (value !== undefined) return
    value = response
    onSet(response)
    Deferred.doneUnsafe(once, Effect.succeed(response))
  }
  const takeFirstStop = () => Option.map(bodies.firstStopped(), setOnce)
  return {
    set: (response) => {
      takeFirstStop()
      setOnce(response)
    },
    get: () => {
      takeFirstStop()
      return Option.fromNullishOr(value)
    },
    whenSet: Effect.raceFirst(
      Deferred.await(once),
      Effect.flatMap(bodies.whenStopped, (response) => {
        setOnce(response)
        return Deferred.await(once)
      })
    )
  }
}

/**
 * Ends a browser attempt that may meet a response the page did not get:
 * runs `attempt`, ended at once should the page meet one (`whenStopped`),
 * or at `deadline` should one still be being failed then (`stopping`),
 * and learns from its end as it ends unless such a response ended it, or is
 * still being failed. Then, by `deadline`, it waits for the browser to answer
 * any such failing (`settled`). A response that ended the attempt, stopped or
 * still stopping when the deadline came, is given to `notGot`, whose
 * result is the attempt's. Otherwise the browser refused the failing, as
 * for a request a newer navigation replaced, and the attempt's own end
 * stands: it is learned from, once, and given.
 */
export const endAttempt = Effect.fn("Fetcher.endAttempt")(function*<A, E, R, B, E2, R2>(
  bodies: Pick<Page.DocumentBodies, "stopped" | "stopping" | "settled">,
  end: AttemptEnd,
  attempt: Effect.Effect<A, E, R>,
  deadline: Monotonic.Moment,
  learnOnce: (exit: Exit.Exit<A, E>) => Effect.Effect<void>,
  notGot: (response: Page.Stop) => Effect.Effect<B, E2, R2>
) {
  // The attempt's end, when it was not learned from as it ended.
  let unlearned: Exit.Exit<A, E> | undefined
  const attempted = yield* attempt.pipe(
    Effect.onExit((exit) => {
      if (Option.isNone(bodies.stopped()) && Option.isNone(bodies.stopping())) return learnOnce(exit)
      return Effect.sync(() => {
        unlearned = exit
      })
    }),
    Effect.map(Option.some),
    // The attempt ends as soon as its end is set (`AttemptEnd`): by the
    // page's first stop, or by a response still being failed when the
    // deadline comes, however long the page's own command and the failing
    // go unanswered.
    Effect.raceFirst(Effect.as(end.whenSet, Option.none())),
    Effect.raceFirst(
      Effect.gen(function*() {
        yield* Effect.sleep(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now))))
        Option.map(bodies.stopping(), end.set)
        return Option.isSome(end.get()) ? Option.none() : yield* Effect.never
      })
    ),
    Effect.exit
  )
  const left = Math.max(0, deadline - (yield* Monotonic.now))
  // A response still being failed when the deadline comes counts as stopped,
  // as it was then, though the browser refuses its failing after.
  // Read in the timer's own arm, before the wait it ends is cut short.
  // Not waited for at all once the attempt's end is set: a later failing,
  // answered or not, changes nothing it ends with.
  if (Option.isNone(end.get())) {
    yield* Effect.raceFirst(
      bodies.settled,
      Effect.andThen(
        Effect.sleep(Duration.millis(left)),
        Effect.sync(() => void Option.map(bodies.stopping(), end.set))
      )
    ).pipe(Effect.raceFirst(Effect.asVoid(end.whenSet)))
  }
  // What the attempt ends with, read from its one place.
  const stopped = end.get()
  if (Option.isSome(stopped)) return { _tag: "NotGot" as const, value: yield* notGot(stopped.value) }
  if (unlearned !== undefined) yield* learnOnce(unlearned)
  const read = yield* attempted
  if (Option.isNone(read)) return yield* new Internal({ message: "The page stopped with nothing to read" })
  return { _tag: "Read" as const, value: read.value }
})

/**
 * What a browser attempt's first navigation gives when a response the page
 * did not get ended it first: that response, as it was when it ended the
 * navigation, so that the browser's later answer to its failing, as a
 * refusal of one still being failed at the deadline, changes nothing read.
 */
interface StoppedFirst {
  readonly _tag: "StoppedFirst"
  readonly response: Page.Stop
}
const stoppedWith = (response: Page.Stop): StoppedFirst => ({
  _tag: "StoppedFirst",
  response
})
const isStoppedFirst = (navigation: unknown): navigation is StoppedFirst =>
  typeof navigation === "object" && navigation !== null && "_tag" in navigation && navigation._tag === "StoppedFirst"

/**
 * What the Fetcher's watchers of a page's documents hear of their responses,
 * as `Page.observeDocumentResponses` reports them, each a response of the
 * site's, a redirect's included. `hear`, run for each, keeps that one came,
 * for `NoAnswer`'s `answered`, and tells `onResponse`, for the Retry Rules,
 * to which any response is the site's answer (`AttemptPlan.responseCame`):
 * so the error's words and the rules read the same fact.
 */
const responsesHeard = (onResponse: Effect.Effect<void>) => {
  let came = false
  return {
    came: () => came,
    hear: Effect.andThen(
      Effect.sync(() => {
        came = true
      }),
      onResponse
    )
  }
}

/**
 * Starts watching a navigation in a turn among the Site's requests, once it
 * has started, and gives the navigation, with whether the site has answered
 * it yet. It tells the Site's limits how the site answered, through
 * `answers`, for as long as the calling scope, the Session's, lasts: each
 * answer to the page's documents at most once, from what the browser
 * reports of it, so that a `Retry-After` holds the Site while a page still
 * loads, or once it has replaced itself (`documentAnswers`). An error is
 * told as its headers arrive, since the page gets a text response only once
 * the browser has sniffed 1,024 bytes of its body, or its end, which a short
 * body that stalls never brings; any other answer once its body is read or
 * the page gets it; and a redirect never. Its caller tells `answers` of the
 * responses whose bodies are read before the page gets them. And it tells
 * that the site gave no answer when the navigation failed on the network
 * before any response, unless it failed on the Session's exit, which no
 * site saw, or found a file to download. The site has also answered once
 * `answeredBefore` says it has, as when it answered with a redirect its
 * judge refused, which the limits are told nothing of (`judgingInTurn`).
 * `onResponse` hears of each response of the site's that comes, whatever
 * its status, and `responded` says whether one has, for `NoAnswer`'s
 * `answered`.
 */
const watchInTurn = Effect.fn("Fetcher.watchInTurn")(
  function*(
    turn: Turn,
    page: Page.Page,
    url: string,
    options: Page.NavigateOptions,
    answers: DocumentAnswers = documentAnswers(turn),
    answeredBefore: () => boolean = () => false,
    onResponse: Effect.Effect<void> = Effect.void
  ) {
    const responses = yield* Page.observeDocumentResponses(page)
    // Heard as they come, though the Site's limits may not be told of them yet.
    const heard = responsesHeard(onResponse)
    yield* Effect.forkScoped(Stream.runForEach(responses, (response) =>
      Effect.andThen(
        heard.hear,
        response._tag === "Network"
          ? answers.fromNetwork(
            response.loaderId,
            response.sentBefore,
            respondedAs(response.status, response.headers)
          )
          : response._tag === "Page"
          ? answers.fromPage(response.loaderId, response.sentBefore, respondedWith(response.response))
          // A redirect, which the Site's limits are told nothing of, as the network's report of one tells them nothing.
          : Effect.void
      )))
    const answered = () => answers.answered() || answeredBefore()
    const navigation = Page.navigate(page, url, options).pipe(
      Effect.tapError((error) =>
        error instanceof Page.NavigationError && !answered() && !toldNothingOfItsSite(error)
          ? turn.answered({ _tag: "NoResponse" })
          : Effect.void
      )
    )
    return { navigation, answered, responded: () => heard.came() || answered() }
  }
)

/** The browser's error name without its `net::` prefix, as the contract writes it. */
const errorName = (reason: string) => reason.replace(/^net::/, "")

/**
 * The failure of a page that went on to a document the browser could not
 * load, which shows Chrome's own error page in its place: `url` is the
 * address it could not reach, `networkError` the browser's error for it. It
 * is `NavigationFailed`, whose Verdict is `error`, so the Retry Rules act on
 * it as on a page whose first navigation failed.
 */
const couldNotLoad = (url: string, networkError: string) =>
  new NavigationFailed({
    message: `${UrlNaming.named(url)} could not be loaded: ${errorName(networkError)}`,
    reason: errorName(networkError)
  })

/**
 * The browser's errors for a navigation that failed on its route: its TLS
 * handshake failed, or the proxy opened no tunnel to the site. Some exits of a
 * residential pool pass a Session's Exit IP check and then fail every TLS
 * handshake, answering it with plain HTTP or a TLS alert, while another exit
 * of the pool loads the page. Such a failure tells nothing of the site, so
 * neither its politeness limits nor its Playbook learn from it.
 */
const exitFailures: ReadonlySet<string> = new Set([
  "net::ERR_SSL_PROTOCOL_ERROR",
  "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
  "net::ERR_TUNNEL_CONNECTION_FAILED"
])

/**
 * Whether a navigation failed on its Session's exit before any site read its
 * request: with one of the route's errors, which come before a request is
 * sent, and with none of its requests sent or redirected first. Chrome gives
 * the same errors for a TLS connection that breaks after the request, so the
 * error alone does not tell.
 */
export const failedOnItsExit = (error: Page.NavigationError): boolean =>
  !error.requestSent && exitFailures.has(error.reason)

/**
 * Whether a failed navigation tells nothing of how its site answers: it found
 * a file to download, or it failed on its Session's exit (see
 * {@link failedOnItsExit}). Neither the politeness limits nor a Playbook
 * learns from it.
 */
const toldNothingOfItsSite = (error: Page.NavigationError): boolean => error.download || failedOnItsExit(error)

/**
 * How long, in milliseconds from its start, the request's time for its page
 * lasts: `timeoutMs`, less what reading and rendering keep, and less what
 * drawing its Screenshot keeps when it asks for one (`screenshotTimeMs`, at
 * most half of `timeoutMs`), so that every wait of the page, a block's
 * included, ends with time left to draw it.
 */
export const pageTimeMs = (request: Pick<FetchRequest, "screenshot" | "timeoutMs">): number =>
  request.timeoutMs * (1 - renderShare) - Screenshot.timeKept(request)

/**
 * When the request's time for its page ends, in milliseconds on the
 * monotonic clock (`Monotonic`), as `startedAt` is: its `pageTimeMs` past
 * `startedAt`.
 */
const pageDeadline = (request: FetchRequest, startedAt: Monotonic.Moment) =>
  Monotonic.after(startedAt, pageTimeMs(request))

/**
 * When the page of a request whose live load ends by `endsBy`
 * (`FetchOptions.endsBy`) must be read: `endsBy`, less what the request's
 * `timeoutMs` keeps after its page, as `pageDeadline` keeps it before the end
 * of `timeoutMs`. The Fetch's page is held to it when it comes before its own
 * `pageDeadline`, and its turn among its Site's requests checked against it,
 * so that a caller that checks the Site's hold before the Fetch, as a Search
 * does before it takes a Session for its page, can check it against the same
 * moment.
 */
export const pageDeadlineBy = (request: Pick<FetchRequest, "screenshot" | "timeoutMs">, endsBy: Monotonic.Moment) =>
  Monotonic.at(endsBy - (request.timeoutMs - pageTimeMs(request)))

/**
 * When a refused page's Formats must be made by, for `Blocked`: `timeoutMs`
 * past `startedAt`, less a quarter of what reading and rendering keep. The
 * page's last read, which the browser can hold, ends half way through that
 * time at the latest (`settleBounds`, `holdByOf`), so the quarter after it is
 * the Formats', and the last quarter is left for the Sessions to close. A page
 * whose Formats take longer is left out of `Blocked` (`refusedPageOf`), as is
 * one the Fetch's `endsBy`, when it comes first, cuts off.
 */
const refusedPageDeadline = (request: FetchRequest, startedAt: Monotonic.Moment) =>
  Monotonic.after(startedAt, request.timeoutMs * (1 - renderShare / 4))

/** Logs why a Fetch ends with the refusal it settled on, and fails with it. */
const asSettled = (refusal: Blocked, reason: string) =>
  Effect.logWarning("The Fetch ends with the refusal it settled on").pipe(
    Effect.annotateLogs({ reason }),
    Effect.andThen(Effect.fail(refusal))
  )

/**
 * Runs a Fetch's live load within `timeoutMs`, and no later than `endsBy`
 * when given, read as the timer is armed (`TimeLimit.withinUntil`), and is
 * the one place that keeps a refused page refused. The load settles on the `Blocked` it would
 * end with as soon as it knows the page is refused: as its capture judges a
 * refusal, and again once the Retry Rules end on one; an attempt whose turn
 * starts unsettles it. Once it has settled, whatever the load goes on to do
 * that ends it otherwise, a failure, a defect or the end of `timeoutMs`, ends
 * the Fetch with that `Blocked`, which says what the site did, and the reason
 * is logged. Only an interruption from outside, or a `Blocked` of its own,
 * passes as it is. The load is given its time limit (`TimeLimit.within`), so
 * that an attempt the limit stops is timed to the moment it ran out, and the
 * Fetch is answered then, while the load's cleanup goes on in `owner`. Once an
 * attempt was stopped on a body past the bound, or on a redirect the
 * attempt refused (`Refused`), which the load gives to `refuse`, the load ends with
 * that refusal itself, whatever it settled on before
 * and however it then ends, the end of `timeoutMs` included, as what was
 * stopped may still be unwinding (`AttemptEnd`): a body past the bound ends
 * the request, a block met before it too. The load can also name where to
 * read the `InvalidRequest` the end of `timeoutMs` ends it with when it has
 * settled on no block, as a Screenshot whose image came too long before
 * then, while it is checked (`refuseAtLimit`), read in the timer's own step,
 * so that what the attempt's cleanup does after cannot change it; and where
 * to read a refusal an attempt is still being stopped on, its failing not
 * yet answered by the browser (`stoppingAtLimit`), which the end of
 * `timeoutMs` ends it with as if it had been stopped, as `endAttempt` counts
 * one at the page's own deadline, read in the same step. What the
 * load settles on, refuses or names once its limit is over
 * (`TimeLimit.isOver`), as a fiber it left running can before the timer
 * stops it, is ignored, so that nothing it does then changes the result the
 * limit gives.
 */
export const withinTimeLimit = <A, E, R>(
  timeoutMs: number,
  owner: Scope.Scope,
  load: (
    settle: (blocked: Blocked | undefined) => Effect.Effect<void>,
    limit: TimeLimit.TimeLimit,
    refuseAtLimit: (refusal: () => InvalidRequest | undefined) => Effect.Effect<void>,
    refuse: (refusal: Refused) => void,
    stoppingAtLimit: (stopping: () => Refused | undefined) => Effect.Effect<void>
  ) => Effect.Effect<A, E, R>,
  endsBy?: Monotonic.Moment
): Effect.Effect<A, E | Blocked | Timeout | InvalidRequest | Refused, R> =>
  Effect.suspend(() => {
    let settled: Blocked | undefined
    // The refusal an attempt was stopped on, once one is: what the Fetch
    // ends with, though its own deadline comes while what was stopped still
    // unwinds (`AttemptEnd`).
    let refusedWith: Refused | undefined
    let atLimit: (() => InvalidRequest | undefined) | undefined
    // The refusal as it was when the timer fired.
    let refusedAsItRanOut: InvalidRequest | undefined
    let stoppingNow: (() => Refused | undefined) | undefined
    // The refusal still being stopped on when the timer fired.
    let stoppingAsItRanOut: Refused | undefined
    return TimeLimit.withinUntil(
      timeoutMs,
      endsBy ?? Monotonic.at(Number.POSITIVE_INFINITY),
      owner,
      (limit) =>
        load(
          (blocked) =>
            Effect.sync(() => {
              if (!limit.isOver()) settled = blocked
            }),
          limit,
          (refusal) =>
            Effect.sync(() => {
              if (!limit.isOver()) atLimit = refusal
            }),
          (refusal) => {
            if (!limit.isOver()) refusedWith ??= refusal
          },
          (stopping) =>
            Effect.sync(() => {
              if (!limit.isOver()) stoppingNow = stopping
            })
        ),
      (limitMs): Effect.Effect<never, Blocked | Timeout | InvalidRequest | Refused> => {
        // In whole milliseconds, never below 0: what was left until `endsBy`
        // as the timer was armed is a fraction, or less than none.
        const ms = Math.max(0, Math.floor(limitMs))
        const refusal = refusedWith ?? stoppingAsItRanOut
        if (refusal !== undefined) return Effect.fail(refusal)
        if (settled !== undefined) return asSettled(settled, `the request's time of ${ms} ms ran out`)
        return refusedAsItRanOut === undefined
          ? Effect.fail(new Timeout({ message: `The fetch took longer than ${ms} ms`, timeoutMs: ms }))
          : Effect.fail(refusedAsItRanOut)
      },
      () => {
        refusedAsItRanOut = atLimit?.()
        stoppingAsItRanOut = stoppingNow?.()
      }
    ).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
        const failure = Option.getOrUndefined(Cause.findErrorOption(cause))
        // A refusal an attempt was stopped on is the end, whatever came before
        // it, and so is one still being stopped on when the time ran out.
        const stopped = refusedWith ?? stoppingAsItRanOut
        if (stopped !== undefined) {
          return failure instanceof Page.BodyTooLarge || failure instanceof Page.RedirectRefused
            ? Effect.failCause(cause)
            : Effect.fail(stopped)
        }
        const refusal = settled
        if (refusal === undefined) return Effect.failCause(cause)
        if (failure instanceof Blocked) return Effect.failCause(cause)
        // Nothing of a defect is put in the log, which it could carry a page's data into.
        return asSettled(refusal, failure === undefined ? "an unexpected failure" : `it then failed: ${tagOf(failure)}`)
      })
    )
  })

/** When the Fetch ends, from its page's deadline: what reading, rendering and the Screenshot keep, after it. */
const fetchEndOf = (request: FetchRequest, deadline: Monotonic.Moment) =>
  Monotonic.after(deadline, request.timeoutMs * renderShare + Screenshot.timeKept(request))

/** The request's time left, past `startedAt`. */
const timeLeft = Effect.fn("Fetcher.timeLeft")(function*(request: FetchRequest, startedAt: Monotonic.Moment) {
  return request.timeoutMs - ((yield* Monotonic.now) - startedAt)
})

/**
 * A held response's headers as the browser's DevTools reports a response's:
 * one entry a name, the values of a repeated one joined by line breaks.
 */
const joinedHeaders = (headers: ReadonlyArray<{ readonly name: string; readonly value: string }>) => {
  const joined: Record<string, string> = {}
  for (const { name, value } of headers) {
    const known = Object.keys(joined).find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ?? name
    const before = joined[known]
    joined[known] = before === undefined ? value : `${before}\n${value}`
  }
  return joined
}

/** An attempt's page, judged, as a Fetch returns it. */
interface Fetched {
  readonly url: string
  readonly status: number
  readonly verdict: VerdictName
  /** The page as inspected for its Verdict, which renders from the same parse. */
  readonly inspected: Content.Inspected
  /**
   * Whether a browser drew the page as inspected, and how to ask it what it
   * drew, for the render (`Content.Inspected`'s `render`), which sets when
   * that ask must end (`dataOf`).
   */
  readonly drawing: PageDrawing
  /** The page as rendered, when the request asked for it. */
  readonly screenshot?: ScreenshotData | undefined
  /** What the request's scripts returned, in the order they ran, when it has any. */
  readonly scripts?: ReadonlyArray<ScriptResult> | undefined
  /** Whether the page is a PDF, whose Formats are made of all of its text. */
  readonly pdf: boolean
  /**
   * A response read in `http` that a browser shows as its text, plain text
   * or JSON (`Content.Served`): every Mode shows it alike, so how much it
   * shows tells nothing of which Mode works (`Learned`).
   */
  readonly shownAsText?: true
  /**
   * A refusal whose response is no page, such as an image, judged as a page
   * that shows nothing: there is no page of it to carry.
   */
  readonly noPage?: true
  /**
   * A document a browser showed that is no HTML page, such as an image or
   * plain text, which no script of the site's fills (`fillsItself`): the
   * Retry Rules take no action on one that is `empty`.
   */
  readonly notHtml?: true
  /**
   * A document that is no HTML page, in any Mode, as an image, plain text,
   * XML or a drawing: it has no frame of its own, so its result warns of none
   * (`warningsOf`).
   */
  readonly noFrame?: true
  /**
   * The Mode that read the page, when it is not the attempt's: `http` for one
   * a browser Mode read as `http` Mode reads a body, its body too long to hand
   * to the browser (`Page.maxHandBackBytes`), so that none of it ran, or a
   * complete read of its main document, read before any of its scripts ran
   * (`FetcherOptions.completeReadsInAuto`). A complete read of the page's DOM
   * is the attempt's Mode's, as its scripts built the page.
   */
  readonly readAs?: "http"
  /**
   * The page in the request's Formats, with what they warn of, when they
   * were rendered as it was judged, as for a complete read, so that they are
   * not rendered again.
   */
  readonly rendered?: Content.Formatted
  /**
   * The page's main document as its early read was scored
   * (`FetcherOptions.earlyReadMemory`), when the browser's read returned in
   * its place is of that same document and was judged `ok`: how to teach
   * its Site how much of the browser's read the early read held, and the
   * HTML the browser's read was made of, which that Markdown is rendered
   * from.
   */
  readonly scored?: { readonly learn: ScoredDocument["learn"]; readonly source: Content.Source }
}

/**
 * A complete read of a page (`FetcherOptions.completeReadsInAuto`), to
 * return as its attempt's page: of its main document, at its body's end or
 * later, or of its DOM, read as `http` Mode reads a body, judged `ok`, and in
 * the request's Formats, its Markdown and text with the drawn text its main
 * content left out. `readAs` is `http` for a read of the main document, as
 * the server sent it, which none of its scripts ran on, and none for a read
 * of the DOM, which the browser built, its `rawHtml` that DOM. `kept` makes
 * its parse the Fetch's latest read, as the attempt returns it; it is let go
 * otherwise. `startedAt` is when its document began to be read, before the
 * page was asked for.
 */
interface CompleteRead {
  readonly url: string
  readonly status: number
  readonly inspected: Content.Inspected
  readonly rendered: Content.Formatted
  readonly readAs?: "http"
  readonly shownAsText?: true
  /** A document that is no HTML page, which has no frame of its own (`Fetched.noFrame`). */
  readonly noFrame?: true
  readonly startedAt: Monotonic.Moment
  readonly kept: Effect.Effect<void>
}

/**
 * The wait for an attempt's complete read (`completeReadOf`): `decided`
 * gives the read, or none; `abandon` tells it the attempt no longer wants
 * it, so that it takes no next step and lets its parse go.
 */
interface CompleteReadWait<A> {
  readonly decided: Effect.Effect<A | undefined>
  readonly abandon: Effect.Effect<void>
}

/**
 * An attempt's Content turn, shared by the browser's reads of its page and
 * the complete read of its main document, so that at most one of them is in
 * a Content call at a time. A Content call cut short ends its worker, and the
 * parses that worker holds of other pages, and each read's calls can stop the
 * other's: a complete read returned stops the browser's read, and the browser's
 * read, returned, leaves the complete read's step under way to end.
 *
 * The complete read takes each step of its Content work in the turn
 * (`step`), none once it is no longer `wanted` as its turn comes, so that a
 * browser read returned waits for at most the one step under way. It is
 * served, to be returned, only once the page is found still `shown`, which is
 * asked outside the turn, so that the browser's reads never wait for the
 * page's answer; and then only in its turn, while it is still wanted and
 * `open` still says nothing holds it back, read last (`serve`): from then on,
 * a browser read's call in the turn (`browser`) never begins, to be stopped
 * where it waits, so the browser's read is never in a Content call as the
 * complete read stops it.
 */
export const makeContentTurn = Effect.fn("Fetcher.makeContentTurn")(function*() {
  const turn = yield* Semaphore.make(1)
  let serving = false
  return {
    browser: <A, E, R>(call: Effect.Effect<A, E, R>) =>
      turn.withPermit(Effect.suspend(() => serving ? Effect.never : call)),
    step: <A, E, R>(wanted: () => boolean, step: Effect.Effect<A, E, R>) =>
      turn.withPermit(Effect.suspend(() => wanted() ? Effect.map(step, Option.some) : Effect.succeedNone)),
    serve: (wanted: () => boolean, shown: Effect.Effect<boolean>, open: () => boolean = () => true) =>
      Effect.flatMap(shown, (isShown) =>
        isShown
          ? turn.withPermit(Effect.sync(() => {
            if (!wanted()) return "abandoned" as const
            if (!open()) return "pending" as const
            serving = true
            return "served" as const
          }))
          : Effect.succeed("replaced" as const))
  }
})

/** An attempt's Content turn (`makeContentTurn`). */
type ContentTurn = Effect.Success<ReturnType<typeof makeContentTurn>>

/** The read `decided` gives, once it gives one: never, should it give none. */
const passed = <A>(decided: Effect.Effect<A | undefined>) =>
  Effect.flatMap(decided, (read) => read === undefined ? Effect.never : Effect.succeed(read))

/**
 * The first of an attempt's two reads of its page to end, after its
 * navigation's answer: the browser's, `browserRead`, or a complete read of
 * its main document (`completeRead`). Neither waits for the other. A
 * complete read first stops the browser's read; otherwise the complete read
 * is abandoned, as `CompleteReadWait` says, the browser's read given as it
 * ended, failed or not.
 */
export const firstRead = Effect.fn("Fetcher.firstRead")(function*<A, E, R, B>(
  browserRead: Effect.Effect<A, E, R>,
  completeRead: CompleteReadWait<B>
) {
  return yield* Effect.raceFirst(
    Effect.map(browserRead, (read) => ({ _tag: "Browser" as const, read })),
    Effect.map(passed(completeRead.decided), (read) => ({ _tag: "Complete" as const, read }))
  ).pipe(
    Effect.onExit((exit) => Exit.isSuccess(exit) && exit.value._tag === "Complete" ? Effect.void : completeRead.abandon)
  )
})

/**
 * Asks the browser to stop `page` loading, without waiting for its answer,
 * so that a page whose read is already in hand is not held by it.
 */
const stopLoadingNow = (page: Page.Page) =>
  Effect.asVoid(Effect.forkDetach(Page.stopLoading(page), { startImmediately: true }))

/**
 * What `decide` makes of what `arrival` gives, unless `abandoned` comes
 * first, which gives none and stops the wait for `arrival`. Once `arrival`
 * has given its value, `decide` runs to its end, abandoned or not, since a
 * Content worker cut short in the middle of a read is ended: it is `decide`
 * that looks, between its steps, whether it is still wanted.
 */
export const decidedUnlessAbandoned = Effect.fn("Fetcher.decidedUnlessAbandoned")(function*<D, E, A, E2, R2>(
  arrival: Effect.Effect<D, E>,
  abandoned: Effect.Effect<void>,
  decide: (arrived: D) => Effect.Effect<A | undefined, E2, R2>
) {
  const arrived = yield* Effect.raceFirst(Effect.map(arrival, Option.some), Effect.as(abandoned, Option.none()))
  return Option.isNone(arrived) ? undefined : yield* decide(arrived.value)
})

/** What a complete read's check reads of the page's current document (`stillShown`). */
interface ShownDocument {
  readonly loaderId?: Protocol.Network.LoaderId | undefined
  readonly url: string
  readonly navigating: boolean
}

// How long the check of the page's current document waits for the browser: a
// read it holds that long is held by a navigation to another document.
const shownCheckMs = 1_000

/**
 * Whether the page still shows the document of the request `requestId`,
 * which for a document is its loader's id, at `url`, the address its read is
 * made against, with no navigation to another under way, as `snapshot`
 * reads it within `shownCheckMs`: not when the page has gone on, or is
 * going, to another document, as a script that replaces the page does; nor
 * when the path or query of its address has changed within the document, as
 * a script's `history.replaceState` or `pushState` can change them, since
 * the page's relative links then lead from its new address, which a read
 * made against `url` would not follow; nor when the read fails. A change of
 * its fragment alone is not seen, as the browser gives the frame's address
 * and the document's request's without one, and changes where no link
 * leads: a relative link is resolved without its base's fragment.
 */
export const stillShown = Effect.fn("Fetcher.stillShown")(function*(
  snapshot: () => Effect.Effect<ShownDocument, unknown>,
  requestId: string,
  url: string
) {
  return yield* snapshot().pipe(
    Effect.timeoutOption(Duration.millis(shownCheckMs)),
    Effect.map((shown) =>
      Option.isSome(shown) && !shown.value.navigating && shown.value.loaderId === requestId &&
      shown.value.url === url
    ),
    Effect.orElseSucceed(() => false)
  )
})

/**
 * Learns how an attempt ended, once, with `learn`: from the first end given,
 * an end that is interruption alone telling nothing, as of an attempt
 * stopped before it ended. Any end given once the caller's input has begun
 * stands as how the page had ended until then, `beforeInput`'s, an end that
 * is interruption alone included: what the page did after is the input's
 * doing. While its two reads race (`racing`), an end given, as the browser's
 * read gives one as it ends, is kept instead of learned, since the race may
 * yet return the other read; `picked` ends the race and learns the end of
 * the read it returned, given, or else the end kept.
 */
export const learnedOnce = <A, E>(
  learn: (exit: Exit.Exit<A, E>) => Effect.Effect<void>,
  beforeInput: () => A | undefined = () => undefined
) => {
  let learned = false
  let racing = false
  let kept: Exit.Exit<A, E> | undefined
  const once = (given: Exit.Exit<A, E>): Effect.Effect<void> =>
    Effect.suspend(() => {
      const before = beforeInput()
      const exit = before === undefined ? given : Exit.succeed(before)
      if (learned || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))) return Effect.void
      if (racing) {
        kept ??= exit
        return Effect.void
      }
      learned = true
      return learn(exit)
    })
  return {
    learn: once,
    racing: Effect.sync(() => {
      racing = true
    }),
    picked: (exit?: Exit.Exit<A, E>) =>
      Effect.suspend(() => {
        racing = false
        const end = exit ?? kept
        kept = undefined
        return end === undefined ? Effect.void : once(end)
      })
  }
}

/** A read that is not returned early, and why (`scoredReadFrom`). */
const incompleteRead = (why: string) => ({ _tag: "Incomplete" as const, why })

/**
 * A page's main document whose read the early answers' score was given
 * (`FetcherOptions.earlyReadMemory`): the document, by the request id its
 * loader shares, so that only the browser's read of that same document is
 * set against its read; and `learn`, which teaches its Site, once, how the
 * read held: with the Markdown of the browser's read, made only once the
 * Fetch's result has settled, how much of it the read held; with none, or
 * none made, only that a page was scored. Unless a browser's read is set
 * against it, its Site learns as its Fetch ends that it was scored
 * (`FetchEnd`).
 */
interface ScoredDocument {
  readonly requestId: string
  readonly learn: (browser: Effect.Effect<string | undefined> | undefined) => Effect.Effect<void>
}

/**
 * The end of the Fetch a scored page is of (`ScoredDocument`): `settled`,
 * done once the Fetch has ended, its result kept by the cache and its
 * scopes closed, and its caller's resumption with the result already
 * scheduled, which what its Sites learn waits for, and then for the work
 * scheduled before it, before Content makes or compares a read, so that
 * none of that work, which runs on the Engine's own thread when Content has
 * no workers, takes the Fetch's time or comes before its caller has the
 * result; and
 * `atEnd`, which gives what to learn as the Fetch ends, before `settled`, of
 * a scored page no browser's read was set against.
 */
interface FetchEnd {
  readonly settled: Effect.Effect<void>
  readonly atEnd: (lesson: Effect.Effect<void>) => void
}

/** The end of the Fetch under way (`FetchEnd`), which `Fetcher.fetch` gives each Fetch. */
const CurrentFetchEnd = Context.Reference<FetchEnd>("xrio/engine/Fetcher/CurrentFetchEnd", {
  defaultValue: () => ({ settled: Effect.void, atEnd: () => {} })
})

/** A Fetch's end (`FetchEnd`), and `ended`, which the Fetch runs once it has ended, however it ends. */
const makeFetchEnd = () => {
  const settled = Deferred.makeUnsafe<void>()
  const lessons: Array<Effect.Effect<void>> = []
  const end: FetchEnd = { settled: Deferred.await(settled), atEnd: (lesson) => lessons.push(lesson) }
  const ended = Effect.suspend(() => Effect.forEach(lessons.splice(0), (lesson) => lesson, { discard: true })).pipe(
    Effect.ensuring(Deferred.succeed(settled, undefined))
  )
  return { end, ended }
}

/** A read Content could not make, as a read apart that gives why and holds no parse (`scoredReadFrom`). */
const unreadApart = (error: { readonly _tag: string }) =>
  Effect.succeed({ value: error._tag, kept: Effect.void, released: Effect.void })

/**
 * The Formats a read that may be returned early is rendered in, whatever the
 * request asks for: the score reads its Markdown and its text, and the
 * completeness check its Markdown and its metadata.
 */
const scoredFormats: ReadonlyArray<Format> = ["markdown", "metadata", "text"]

/**
 * How a page read as `http` Mode reads a body is drawn, for its render: as
 * no browser drew it, since none of its scripts ran, though a browser may
 * have held it, and that Mode gives no region around the page's own heading.
 */
const readAsServed: PageDrawing = { _tag: "NoBrowser" }

/**
 * Whether a browser drew a page, and how to ask it what it drew, as
 * `Content.Drawing` says, the ask ending by the moment `dataOf` gives it
 * when the page is rendered (`DrawnPage.drawnOn`).
 */
type PageDrawing =
  | { readonly _tag: "NoBrowser" }
  | {
    readonly _tag: "Browser"
    readonly drawn: (endsBy: Monotonic.Moment) => Effect.Effect<Content.DrawnPage | undefined>
  }

/**
 * When asking the browser what it drew of a page, and rendering the page
 * again with its answer, must end (`Content.Drawing`), past which the
 * page's first render, without the region around its heading, is given:
 * half way through what reading and rendering keep before the Fetch's end,
 * the end of its `timeoutMs` or `endsBy`, whichever comes first, so that a
 * page whose render was done in time is never lost to the ask.
 */
export const drawnRegionDeadline = (
  request: FetchRequest,
  startedAt: Monotonic.Moment,
  endsBy: Monotonic.Moment | undefined
): Monotonic.Moment => {
  const kept = request.timeoutMs * renderShare / 2
  const own = Monotonic.after(startedAt, request.timeoutMs - kept)
  return endsBy === undefined ? own : Monotonic.at(Math.min(own, endsBy - kept))
}

/** The `Network` events the score's inputs are counted from (`CompleteReadInputs.RequestLog`). */
const requestEvents = [
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.loadingFinished",
  "Network.loadingFailed"
] as const

/**
 * A judged page's content in the request's Formats, as a result's `data` and
 * a refused page in `Blocked` hold it: rendered from the parse its Verdict was
 * read from, so a Fetch renders only the page it ends with. Asking the
 * browser what it drew, for the region around the page's heading, ends by
 * `drawnBy` (`Content.Drawing`). With it, what the render warns of those
 * Formats (`Content.Formatted`), asked of a page judged `ok` alone, for its
 * result (`warningsOf`).
 */
export const dataOf = Effect.fn("Fetcher.dataOf")(function*(
  request: FetchRequest,
  page: Fetched,
  drawnBy: Monotonic.Moment
) {
  const drawing: Content.Drawing = page.drawing._tag === "NoBrowser" ? page.drawing : {
    _tag: "Browser",
    drawn: page.drawing.drawn(drawnBy),
    msLeft: Effect.map(Monotonic.now, (now) => Math.max(0, drawnBy - now))
  }
  // A PDF has no menus or other parts around its content to leave out.
  const { rendered, warnings } = page.rendered ?? (yield* page.inspected.render({
    formats: request.formats,
    fullPage: request.fullPage || page.pdf,
    ...(page.verdict === "ok" ? { warningsFor: request.formats } : {})
  }, drawing))
  // `rawHtml` is Content's: in `http` Mode what the server sent, even text
  // the page shows in a `<pre>`; for a PDF, the HTML made of its text.
  const data: FetchData = {
    url: page.url,
    ...rendered,
    ...(page.screenshot === undefined ? {} : { screenshot: page.screenshot }),
    ...(page.scripts !== undefined && Arr.isReadonlyArrayNonEmpty(page.scripts) ? { scripts: page.scripts } : {})
  }
  return { data, warnings }
})

/**
 * What a Fetch's result warns of its page, `meta.warnings` (`Warning`): that
 * a page judged `ok` shows little but its frame (`PageSignals.frameOnly`),
 * read from the parse its Formats are rendered from, and what its render
 * warned of its Formats, `rendered` (`dataOf`). Only an HTML page has a
 * frame, so a PDF, a document of another type in any Mode (`noFrame`), and
 * one shown as its text, warn of none.
 */
export const warningsOf = (page: Fetched, rendered: ReadonlyArray<Warning>): ReadonlyArray<Warning> =>
  page.verdict === "ok" && !page.pdf && page.noFrame === undefined && page.shownAsText === undefined
    ? [...(page.inspected.signals.frameOnly ? ["frameOnly" as const] : []), ...rendered]
    : []

/**
 * What `make` gives, when it is made by `deadline`: none when no time is left
 * to begin it, when `deadline` cuts it off, or when it ends after `deadline`
 * all the same. Work that holds the thread, as a page read on the Engine's
 * thread does, keeps the deadline's timer from firing until it returns, so it
 * can end after `deadline` and still win the race; it then counts as cut off.
 */
export const madeBy = <A, E, R>(deadline: Monotonic.Moment, make: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const left = deadline - (yield* Monotonic.now)
    if (left <= 0) return Option.none<A>()
    const made = yield* Effect.timeoutOption(make, Duration.millis(left))
    return Option.isSome(made) && (yield* Monotonic.now) > deadline ? Option.none<A>() : made
  })

/** The tag of a failure, for the log, or what it is when it has none. */
const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : typeof error

/** Logs why the page the site refused has no Screenshot, and gives `null`, which stands for none drawn. */
const notDrawn = (reason: string) =>
  Effect.logWarning("The Screenshot of the page the site refused was not drawn, so its page has none").pipe(
    Effect.annotateLogs({ reason }),
    Effect.as(null)
  )

/**
 * Why the page the site refused was left out of `Blocked` when it could not be
 * read into its Formats, for its line: what failed, and why, but for a
 * reader's account of the page, which a site's text can shape, in a Fetch
 * whose texts name nothing a site chose (`UrlNaming.siteText`).
 */
export const unreadRefusal = (error: Content.ReadFailure) =>
  `it could not be read into its Formats${
    error._tag === "UnreadableContent"
      ? UrlNaming.siteText(`: ${error.reason}`)
      : error._tag === "FormatsTooLong"
      ? `: its Formats are longer than one result holds (${error.passed} passed the bound)`
      : error._tag === "PageTooLarge"
      ? ": it takes more memory to read than a Content worker has"
      : `: it ${Content.refusalOf(error)}`
  }`

/**
 * The page the site refused, for `Blocked`: its content as `dataOf` renders
 * it, made by `renderBy` (`madeBy`); or nothing when its response, in `http`
 * Mode, is no page, when it cannot be read into its Formats, or when they are
 * not made by `renderBy`. A read in a worker is ended at `renderBy`; one on
 * the Engine's thread, which nothing ends, delays the Fetch until it returns,
 * and its page is then left out too. The Fetch still fails with `Blocked`,
 * which says what the site did, and for the last two the reason is logged,
 * as it is when the Fetch's own time limit ends the render
 * (`withinTimeLimit`): the page was asked for beside the error, never in
 * its place.
 */
export const refusedPageOf = Effect.fn("Fetcher.refusedPageOf")(
  function*(request: FetchRequest, page: Fetched, renderBy: Monotonic.Moment, endsBy?: Monotonic.Moment) {
    const none: { readonly page?: FetchData } = {}
    if (page.noPage) return none
    const leftOut = (reason: string) =>
      Effect.logWarning("The page the site refused is left out of Blocked").pipe(
        Effect.annotateLogs({ reason }),
        Effect.as(none)
      )
    // The ask of the browser for what it drew ends half of what reading and rendering keep before the Formats must be
    // made, and a quarter of it before the Fetch's `endsBy`, so that the render without it is given in time.
    const drawnBy = Monotonic.at(Math.min(
      renderBy - request.timeoutMs * renderShare / 2,
      (endsBy ?? Number.POSITIVE_INFINITY) - request.timeoutMs * renderShare / 4
    ))
    return yield* madeBy(renderBy, dataOf(request, page, drawnBy)).pipe(
      // Interrupted when the request's time runs out, or when the Fetch is
      // cancelled: the log names neither, since the work cannot tell them apart.
      Effect.onInterrupt(() =>
        Effect.logWarning("The page the site refused is left out of Blocked").pipe(
          Effect.annotateLogs({ reason: "the Fetch was interrupted while its Formats were made" })
        )
      ),
      Effect.flatMap(Option.match({
        onNone: () => leftOut("its Formats were not made by the time kept for them"),
        onSome: ({ data }) => Effect.succeed({ page: data })
      })),
      // Whatever the render fails with, a defect included, the page is left out, and the block stays.
      Effect.catch((error) => leftOut(unreadRefusal(error))),
      // Nothing of a defect is put in the log, which it could carry the page's data into, or fail to be written as.
      Effect.catchDefect(() => leftOut("it could not be read into its Formats: an unexpected failure"))
    )
  }
)

/** How the Retry Rules shape one attempt, for it to carry out. */
interface AttemptPlan {
  /**
   * When the rules' `wait` after a page read as `verdict` ends, the wait then
   * taken; or undefined, when the rules take no `wait` next. A wait on an
   * `empty` page ends after `waitMs` whatever follows it, or at the page's
   * deadline, if sooner. A wait on a page that `drawn` says draws a CAPTCHA
   * (`Verdict.drawsACaptcha`) lasts `drawnCaptchaWaitMs` in place of `waitMs`,
   * or `drawnCaptchaWaitMsByDefault` when the request leaves it out; and once
   * such a wait has expired in the Fetch (`drawnWaitExpired`), none is taken
   * on a drawn CAPTCHA again, so that the page is left as it is for the
   * rules' next action.
   */
  readonly waitUntil: (verdict: BlockVerdict | "empty", drawn: boolean) => Effect.Effect<Monotonic.Moment | undefined>
  /**
   * Tells the rules that a wait on a page that drew a CAPTCHA ran out with
   * the page still a block (`expired`), after which they wait on no drawn
   * CAPTCHA of the Fetch again (`waitUntil`). Of the drawn CAPTCHAs measured
   * on real sites, those that passed by themselves did so in the first wait
   * of their Fetch; none passed in a later Session of a Fetch whose earlier
   * wait had expired, so such a wait only takes time from the Sessions after
   * it.
   */
  readonly drawnWaitExpired: Effect.Effect<void>
  /**
   * Whether the rules now wait on no drawn CAPTCHA, a wait on one having
   * expired in the Fetch (`drawnWaitExpired`), so that what else waits on a
   * page within their wait, as a diagnosis's assertion does, takes no time on
   * one either.
   */
  readonly skipsDrawnWaits: () => boolean
  /**
   * Whether the rules' next action after a page read now as `verdict` would
   * be their `wait`, as `waitUntil` would take it, without taking it. None,
   * as for a diagnosis, reads as never: such an attempt judges its page only
   * once it has loaded (`drawnCaptchaFirst`). It reads the rules alone, not
   * whether a wait on a drawn CAPTCHA has expired in the Fetch, so that a
   * CAPTCHA drawn after one has is still judged as soon as it is drawn, and
   * `waitUntil` then takes no wait on it.
   */
  readonly waitsAfter?: ((verdict: BlockVerdict) => boolean) | undefined
  /** Whether an action of the rules could follow, once the page has ended as `verdict`. */
  readonly retryActionCanFollow: (verdict: VerdictName) => boolean
  /**
   * The share of the page's time left that it may take to give its first
   * answer: below 1 when an action of the rules could follow a `timeout`.
   */
  readonly answerShare: number
  /**
   * Tells the rules that the attempt is about to send the request's input to
   * its page, after which they take nothing more, whatever the attempt ends
   * with: another attempt would send that input again.
   */
  readonly inputBegins: Effect.Effect<void>
  /**
   * Tells the rules that the attempt's page is asked for, its turn started
   * and nothing left to refuse it: the attempt began, which they log.
   */
  readonly pageAskedFor: Effect.Effect<void>
  /**
   * Tells the rules that a response of the site's came for the attempt's
   * page, its headers alone, a redirect's or an error's among them, so that
   * the attempt counts as one the site answered, whatever it then ends with
   * (`underRetryRules`).
   */
  readonly responseCame: Effect.Effect<void>
  /** The attempt's number, the first being 1. */
  readonly attempt: number
  /** Where the attempt's page arrives from (`arrivalOf`). */
  readonly arrival: Arrival
  /**
   * Tells the Fetch whether the attempt's page arrived from Google's
   * results, as its Session's browser resolved `arrival` (`arrivalFor`).
   */
  readonly arrived: (fromResults: boolean) => Effect.Effect<void>
  /**
   * Tells the Fetch that the attempt's page is now this refusal, or no longer
   * one, so that the Fetch settles on its `Blocked` as soon as the page is
   * known to be refused (`withinTimeLimit`).
   */
  readonly refused: (refusal: Refusal | undefined) => Effect.Effect<void>
  /**
   * Tells the Fetch where to read the refusal of the attempt's Screenshot
   * whose image came too long, while it checks whether the document drawn
   * was replaced, so that the Fetch's time running out meanwhile ends it with
   * that refusal (`withinTimeLimit`).
   */
  readonly refusedAtLimit: (refusal: () => InvalidRequest | undefined) => Effect.Effect<void>
  /**
   * Tells the Fetch where to read a refusal the attempt's page is still being
   * stopped on, its failing not yet answered, so that the Fetch's time running
   * out meanwhile ends it with that refusal (`withinTimeLimit`). None unless
   * given, as for a diagnostic attempt.
   */
  readonly stoppingAtLimit?: ((stopping: () => Refused | undefined) => Effect.Effect<void>) | undefined
  /** Whether the Fetch's time limit is over (`TimeLimit.isOver`), after which what the attempt finds is ignored. */
  readonly over: () => boolean
  /**
   * Asked of each redirect of the page's document before it is followed
   * (`RedirectOptions.judgeRedirect`, `withRedirectJudge`): one it answers
   * `false` for ends the attempt with `Page.RedirectRefused`. Every redirect
   * is followed unless given.
   */
  readonly mayFollow?: ((redirect: Page.Redirect) => Effect.Effect<boolean>) | undefined
}

/** A page the site refused, as the Fetch's `Blocked` names it. */
interface Refusal {
  readonly url: string
  readonly status: number
  readonly verdict: BlockVerdict
}

/** What `Blocked` says of a refusal. */
const refusalMessage = (refusal: Pick<Refusal, "url" | "status">) =>
  `The site refused ${UrlNaming.named(refusal.url)} (HTTP ${refusal.status})`

/**
 * An attempt another followed: how it ended, how long it took, and what began
 * the next. One the browser failed has no Verdict: it took a new Session
 * whatever the Retry Rules say (see {@link browserFailureOf}).
 */
interface Retried {
  readonly ended:
    | { readonly _tag: "Verdict"; readonly verdict: VerdictName }
    | { readonly _tag: "BrowserFailure"; readonly reason: string }
  /** Whether its page arrived from Google's results, the default as its Session's browser resolved it. */
  readonly arrivedFromResults: boolean
  readonly action: RetryAction
  readonly tookMs: number
  /** Whether it ended before its page was asked for, so that it did not begin. */
  readonly beforeItsPage?: true
  /**
   * Why the attempt the action began did not go on to load its page, if it
   * did not: it got no turn or no time for it, or its Session could not be
   * prepared, with the error that says why.
   */
  readonly notBegun?: { readonly _tag: "NoTurnOrTime" } | { readonly _tag: "NoSession"; readonly reason: string }
}

/** What a Fetch's Sessions used, which its cost counts. */
interface Usage {
  readonly bytes: number
  readonly browserMs: number
}

const noUsage: Usage = { bytes: 0, browserMs: 0 }

/** What a Session has used so far, added to `before`. */
const usedBy = (usage: SessionUsage, before: Usage): Effect.Effect<Usage> =>
  Effect.map(
    Effect.all([usage.transferred, usage.browserMs]),
    ([bytes, browserMs]) => ({ bytes: before.bytes + bytes, browserMs: before.browserMs + browserMs })
  )

/**
 * What a Fetch's attempts have reached so far, kept as they go rather than
 * returned once they end, so that the Fetch can say what they cost whatever
 * it ends with, the end of its time included, which stops them where they are.
 */
interface Progress {
  /**
   * What every Session prepared for an attempt uses, from when it began
   * preparing: one whose attempt did not begin, or whose preparing failed or
   * was stopped, included.
   */
  readonly used: Set<SessionUsage>
  /**
   * The last attempt that began, with its number, Session and Mode: one began
   * as its page was asked for (`AttemptPlan.pageAskedFor`), once its turn
   * among its Site's requests had started, as the Engine's log records it.
   * An attempt whose page could not be set up before then, or that got no
   * turn or no time, has not begun; its number is still counted by the
   * attempts after it, as `Blocked.attempts` counts it.
   */
  began: { readonly attempt: number; readonly session: Session; readonly mode: ResolvedMode } | undefined
}

const noProgress = (): Progress => ({ used: new Set(), began: undefined })

/**
 * Fails with `siteTimeout`, the Fetch's end when its last attempt's page got
 * no answer at all, unless the network service of that attempt's browser
 * does not answer either (`Session.checkNetworkService`): then the silence
 * was the browser's, which gives every Session's page the same, in every
 * Mode, and the Fetch fails with an error of the Engine's own that names no
 * site as its cause, while the browser is replaced, so that the next
 * request starts on a new one. Asked once the Fetch's time has run out, as
 * the Fetch ends, so the request waits
 * `BrowserHealth.networkServiceRecheck` past its time, or longer while a long
 * message of the browser's is still arriving, as the browser check waits
 * past one (`BrowserHealth.recheckNetworkService`); no attempt that
 * began, as when none got its Session, leaves the site's timeout as it is.
 */
const siteSilentOrBrowserStalled = (
  progress: Progress,
  siteTimeout: Timeout
): Effect.Effect<never, Timeout | Internal> =>
  progress.began === undefined
    ? Effect.fail(siteTimeout)
    : Effect.flatMap(progress.began.session.checkNetworkService, (checked): Effect.Effect<never, Timeout | Internal> =>
      checked._tag === "Answered"
        ? Effect.fail(siteTimeout)
        : Effect.fail(browserStalled(checked.reason)))

/**
 * The error of a request the Engine could not serve because its browser's
 * network service stopped answering, for `reason`: the Engine's own, which
 * names no site as the cause, as a timeout would.
 */
export const browserStalled = (reason: string) =>
  new Internal({
    message: `The Engine's browser stopped loading pages, whatever their site: ${reason}. `
      + "It is replaced, and the next request starts on a new one"
  })

/** A Session as `meta` names it. */
const metaSessionOf = (session: Session) => ({
  id: session.id,
  os: session.os,
  ...(session.exitCountry === undefined ? {} : { exitCountry: session.exitCountry })
})

const remadeErrorAfterAttempts = remade(ErrorAfterAttempts)

/** `error` with `meta`, every other field as `error` has it (`remade`). */
const withMeta = (error: ErrorAfterAttempts, meta: FailureMeta): Effect.Effect<ErrorAfterAttempts> =>
  // `meta` is a value of its schema, whose encoding is the value itself.
  remadeErrorAfterAttempts(error, (fields) => ({ ...fields, meta }))

/**
 * What every Session of `progress` has used, each up to now: all it used,
 * once it has closed. A Session an escalation kept for the next attempt is
 * counted once.
 */
const usedIn = (progress: Progress): Effect.Effect<Usage> =>
  Effect.reduce(progress.used, () => noUsage, (used, usage) => usedBy(usage, used))

/** How a Fetch's attempts ended: the last one's outcome, Session and Mode, and how many were made. */
interface Ended<A, E> {
  readonly outcome: Exit.Exit<A, E>
  readonly session: Session
  readonly mode: ResolvedMode
  readonly attempts: number
  /**
   * The attempts the rules acted on, in order: those before the last, and
   * the last too when the attempt its action began did not begin.
   */
  readonly retried: ReadonlyArray<Retried>
}

/**
 * The Modes a Fetch's attempts may run in, in order: the first attempt runs
 * in the first, and each `escalate` of the Retry Rules moves the attempts
 * after it to the next.
 */
export type ModeLadder = readonly [ResolvedMode, ...Array<ResolvedMode>]

/** Why an attempt did not begin, for its line: the failure's tag. */
const reasonOf = (failure: unknown) =>
  typeof failure === "object" && failure !== null && "_tag" in failure ? failure._tag : "a defect"

/**
 * Logs one of the records this measurement reads, at the `info` level, with its fields as annotations. A logger
 * that fails leaves the request as it was: a record never changes what a Fetch or a diagnosis returns.
 */
const logRecord = (message: string, annotations: Record<string, unknown>): Effect.Effect<void> =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(annotations), Effect.catchCause(() => Effect.void))

/**
 * How much longer than its request's `timeoutMs` a diagnosis may take, for
 * its capture, before it is stopped.
 */
const diagnosisGraceMs = 10_000

/**
 * How often the Retry Rules' wait on an `empty` page reads the page again: a
 * page's scripts fill it with no new document, so there is no navigation to
 * wait for, and a read this often ends the wait soon after the page has words.
 */
const contentCheckMs = 250

/**
 * How long the block `blockedFor` times took to clear, read now that `read`,
 * the document that replaced it, is first judged, when that is no block, so
 * that a later wait on the page's own content does not count: or
 * `blockedFor` as it is, while the page is still a block.
 */
const clearedAt = Effect.fn("Fetcher.clearedAt")(
  function*(blockedFor: Stopwatch.Elapsed | undefined, read: { readonly verdict: VerdictName }) {
    if (blockedFor === undefined || isBlock(read.verdict)) return blockedFor
    const ms = yield* blockedFor
    const fixed: Stopwatch.Elapsed = Effect.succeed(ms)
    return fixed
  }
)

/**
 * The Modes the attempts of a request in `auto` run in, from `start`, the
 * Mode its Site's Playbook starts it in, through the costliest `auto`
 * escalates to: `headed` where a headed Session's windows stay out of
 * sight (`headedOutOfSight`), and `headless` elsewhere. A start in `headed`
 * there, which only a pin to it gives, is the caller's own choice, as naming
 * the Mode is, so it runs in `headed` alone: on macOS and Windows its
 * windows open on the user's screen, and on Linux without Xvfb its Session
 * cannot start.
 */
export const autoModesFrom = (start: ResolvedMode, headedOutOfSight: boolean): ModeLadder => {
  const modes = autoModes.filter((mode) => mode !== "headed" || headedOutOfSight)
  return modes.includes(start) ? [start, ...modes.slice(modes.indexOf(start) + 1)] : [start]
}

/** A Session an escalation keeps for the next attempt, with the scope it lives in and the one its attempts' turns live in. */
interface KeptSession {
  readonly session: Session
  readonly scope: Scope.Closeable
  readonly turns: Scope.Closeable
  readonly closing: ReturnType<typeof closeOnce>
  /** The scope of the page of its latest attempt, which its close closes first. */
  readonly page: { current: Scope.Closeable | undefined }
}

/**
 * What to do with a response to a page's document in `headless` Mode, by its
 * headers: read the body of one that may be a PDF Chrome shows, and hand it
 * to the page, which loads it in its PDF viewer, or shows it as Chrome would
 * when it is no PDF; hold one that may be a PDF Chrome would save as a file,
 * as `http` Mode holds a response, so that the Session saves nothing; and
 * let any other through unread (`Content.mayBePdf`).
 */
const pdfReading = (response: Pick<Page.HeldResponse, "headers">): Page.BodyReading => {
  const pdf = Content.mayBePdf(response.headers)
  return pdf === "shown" ? "read" : pdf === "saved" ? "held" : "unread"
}

/**
 * Reads the page's current document for its Verdict: its HTML, and where it
 * draws the elements named for a CAPTCHA outside its forms, of those drawn at
 * least as large as the Verdict reads.
 */
const readJudged = (
  page: Page.Page,
  snapshot: Page.CurrentDocument,
  maxHtmlBytes: Page.BodyBytes,
  readAgain?: (taken: Page.TakenAway) => Effect.Effect<void>
) =>
  Page.readDocument(page, snapshot, {
    drawnSelector: Content.drawnCaptchaSelector,
    drawnAtLeast: Content.drawnCaptchaAtLeast,
    maxHtmlBytes,
    ...(readAgain === undefined ? {} : { readAgain })
  })

/**
 * The read `reading` makes, told what the page takes away each time the read
 * is made again for it, ended with `KeptTakingAway` the first time the page
 * takes away what it named once `readBy` has come, by the moment the browser
 * refused the command that showed it (`Page.TakenAway`'s `atMs`), not the
 * later one the read told it, after its check: so that a page still
 * taking away its document, or an element read, between two of a read's
 * commands at the request's deadline for its page, as one that sends itself
 * to itself as soon as it has loaded does, is told apart from a slow one. A
 * read the page took nothing away from since `readBy`, as one made again once
 * before it and slow since, goes on past `readBy` as before, until the
 * request's time ends it.
 */
export const keptTakingAwayBy = Effect.fn("Fetcher.keptTakingAwayBy")(function*<A, E, R>(
  reading: (readAgain: (taken: Page.TakenAway) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
  readBy: Monotonic.Moment,
  url: string
) {
  // What the page took away the first time it did from `readBy` on, timed as the browser refused the command that
  // showed it, whatever the browser held after.
  const takenAfter = yield* Deferred.make<Page.TakenAway["what"]>()
  const readAgain = (taken: Page.TakenAway) =>
    Effect.sync(() => {
      if (taken.atMs >= readBy) Deferred.doneUnsafe(takenAfter, Exit.succeed(taken.what))
    })
  return yield* Effect.raceFirst(
    reading(readAgain),
    Effect.flatMap(Deferred.await(takenAfter), (taken) => Effect.fail(new KeptTakingAway({ url, taken })))
  )
})

/** A page a `headless` attempt opened: what follows its document, and what reads its PDFs' bodies. */
interface OpenedPage {
  readonly page: Page.Page
  readonly snapshot: Page.CurrentDocument
  readonly bodies: Page.DocumentBodies
  /**
   * Whether the request's own input on the page has begun, as its first
   * action that sends input, a click, typing, a scroll or a script, begins
   * it (`plan`'s `inputBegins`), a `wait` before it sending none: a document
   * judged from then on may have been led to by the caller, not by the site
   * alone (`Verdict.Attempt`'s `askedFor`). None for a page that runs no
   * actions.
   */
  readonly inputBegan?: () => boolean
  /**
   * Whether the request's actions are still to run on the page, as they run
   * once an attempt, on its first document that is no block: a document
   * judged before then may be one they sign in on (`Verdict.Attempt`'s
   * `actionsToRun`). None for a page that runs no actions.
   */
  readonly actionsToRun?: () => boolean
  /**
   * The target of the page's frame `frameId`, which runs in a renderer
   * process apart from the page's, as a frame of another site does; none
   * for any other frame (`Session`'s `targets`).
   */
  readonly frameTarget: (frameId: string) => Effect.Effect<Targets.Target | undefined>
  /**
   * The attempt's Content turn, which its reads of the page take their
   * Content calls in, when a complete read of its main document races them
   * (`makeContentTurn`).
   */
  readonly contentTurn?: ContentTurn | undefined
  /**
   * Runs a read of the page's DOM apart from a second look's read of its
   * HTML, when one races the attempt's reads: each document read takes away
   * the node ids the other read was given (`completeReadOf`). The first such
   * read stops the look's read under way and every later one, so that it
   * never waits for one.
   */
  readonly domReads?: (<A, E, R>(read: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) | undefined
  /**
   * The request's deadline for its page, at which a read of the page that
   * the page is still taking away ends (`keptTakingAwayBy`); none where the
   * request's time alone ends it.
   */
  readonly readBy?: Monotonic.Moment | undefined
}

/** What `pauseBeforeJudging` reads of the page's document. */
interface DocumentSeen {
  readonly loaderId?: Protocol.Network.LoaderId | undefined
  readonly loaded: boolean
  readonly networkQuiet: boolean
}

/**
 * Takes `pause`, the person's pause before a first click, typing or scroll,
 * before the attempt first judges the page, and gives whether the pause
 * ended by `deadline`. Should the page then be on a document other than
 * `navigated`, the one the navigation ended on, that document is waited for
 * as a page's own navigation is, until it has loaded and its network has
 * gone quiet, or until `deadline`, so that the judgement reads it ready, as it
 * reads the navigation's; should the page go back to `navigated` meanwhile,
 * as from the browser's back-forward cache, that is taken as it is. With no
 * `navigated`, every document counts as another.
 */
export const pauseBeforeJudging = Effect.fn("Fetcher.pauseBeforeJudging")(function*<
  E extends { readonly _tag: string }
>(
  snapshot: () => Effect.Effect<DocumentSeen, E>,
  pause: Effect.Effect<void>,
  navigated: Protocol.Network.LoaderId | undefined,
  deadline: Monotonic.Moment
) {
  const waited = yield* pause.pipe(
    Effect.timeoutOption(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now))))
  )
  if (Option.isNone(waited)) return false
  while (true) {
    const current = yield* HeldRead.untilAnswered(snapshot())
    if (navigated !== undefined && current.loaderId === navigated) return true
    if (current.loaded && current.networkQuiet) return true
    const left = deadline - (yield* Monotonic.now)
    if (left <= 0) return true
    yield* Effect.sleep(Duration.millis(Math.min(100, left)))
  }
})

/**
 * The document the pause before the first judgement counts for, should
 * `paused` say it was taken: the one that judgement read, when its Verdict
 * lets the actions run on it. A block's is none, so that a document the
 * Retry Rules' wait clears takes its own pause, even one the browser
 * restores under the block's own loader, as from its back-forward cache.
 */
export const pauseCreditedTo = (
  paused: boolean,
  read: { readonly verdict: unknown; readonly navigation: { readonly loaderId?: string | undefined } }
): Protocol.Network.LoaderId | undefined => paused && !isBlock(read.verdict) ? read.navigation.loaderId : undefined

/**
 * Waits for the page to replace the document `from` with one of its own, a
 * navigation the page starts itself, until that document reaches `until` as
 * `Page.navigate` counts it, or until `deadline`; checked at least once. The
 * page's document when the wait ends. When `madeAgain`, as for a Fetch, a
 * check the browser holds past a command's limit is made again
 * (`HeldRead.untilAnswered`), so that only the caller's own time ends it;
 * otherwise, as for a diagnosis, which records it, it fails as any command
 * does. Given `fromRevision`, the page's revision as `from` was read, a
 * document read at a later revision counts as another though it has `from`'s
 * loader, as one the page left and came back to from the back-forward cache.
 */
export const awaitOwnNavigation = Effect.fn("Fetcher.awaitOwnNavigation")(function*<
  S extends {
    readonly loaderId: string
    readonly revision: number
    readonly loaded: boolean
    readonly networkQuiet: boolean
  },
  E extends { readonly _tag: string },
  R
>(
  snapshot: () => Effect.Effect<S, E, R>,
  from: Protocol.Network.LoaderId | undefined,
  until: "load" | "networkQuiet",
  deadline: Monotonic.Moment,
  madeAgain: boolean,
  fromRevision?: number
) {
  while (true) {
    const current = madeAgain ? yield* HeldRead.untilAnswered(snapshot()) : yield* snapshot()
    const another = current.loaderId !== from || (fromRevision !== undefined && current.revision !== fromRevision)
    if (another && current.loaded && (until === "load" || current.networkQuiet)) return current
    const left = deadline - (yield* Monotonic.now)
    if (left <= 0) return current
    yield* Effect.sleep(Duration.millis(Math.min(100, left)))
  }
})

/**
 * Whether a document reads as idle as `idleRead` waits for it: none of the
 * requests the driver counts in flight for half a second (`networkIdle`),
 * with no navigation to another document under way (`navigating`), since a
 * page that reads as idle while it navigates is the page it is leaving.
 */
const isIdle = (document: { readonly networkIdle: boolean; readonly navigating: boolean }) =>
  document.networkIdle && !document.navigating

/**
 * How often `awaitNetworkIdle` reads the page while it waits: often enough
 * that the page is read within a tenth of a second of its network going
 * idle, and seldom enough that the reads cost the page nothing noticeable.
 */
const idlePollMs = 100

/**
 * When `awaitNetworkIdle` stops waiting on a document that is not idle:
 * `idleBy` once the page is no longer bringing it its data, and `dataBy`, no
 * earlier, however it stands.
 */
export interface IdleBounds {
  readonly idleBy: Monotonic.Moment
  readonly dataBy: Monotonic.Moment
}

/**
 * What ended `awaitNetworkIdle`: the document going idle; the page going on
 * to another document; or the bound it reached, `idleBy` or `dataBy`.
 */
export type IdleWaitEnd = "idle" | "navigation" | "idleBy" | "dataBy"

/**
 * Waits until the page's document `shown`, as last read, is idle, none of
 * the requests the driver counts in flight for half a second
 * (`networkIdle`), with no navigation to another document under way
 * (`navigating`), or until the page has gone on to another document, or
 * until `bounds` end the wait: `idleBy` once the page is no longer bringing
 * the document its data, as `awaitingData` tells, with no command to the
 * browser, both before the wait's last read of the page and after it, and
 * `dataBy` in any case, so that the data an app draws its page from, and the
 * page a navigation it starts once that data has come takes it to, are
 * waited for past `idleBy`. Should a page read as idle while a navigation it
 * started waits for its answer, as a script's redirect once its data has
 * come does, it is waited on until that navigation commits, so that the page
 * it is leaving is not read. Gives the page's document when the wait ends,
 * as last read should a bound come while a read is under way, and what ended
 * it. A check the browser holds past a command's limit is made again
 * (`HeldRead.untilAnswered`), until `idleBy`, and past it for `idlePollMs` at
 * a time, so that a read the browser holds keeps no wait more than that past
 * the moment the page is no longer bringing the document its data. Once the
 * page has committed another document, as its `revision` tells, `idleBy`
 * no longer ends the wait: a read the browser held while a navigation
 * committed is followed by another, which ends it on the document committed
 * should the browser answer it before `dataBy`. A
 * document read as idle before `idleFrom` does not end the wait, so that a
 * request the page sends meanwhile is seen and waited for
 * (`drawnQuietMs`); the bounds end it as they would otherwise.
 */
export const awaitNetworkIdle = Effect.fn("Fetcher.awaitNetworkIdle")(function*<
  S extends {
    readonly loaderId: string
    readonly revision: number
    readonly networkIdle: boolean
    readonly navigating: boolean
  },
  E extends { readonly _tag: string },
  R
>(
  snapshot: { (): Effect.Effect<S, E, R>; readonly revision: () => number },
  shown: S,
  bounds: IdleBounds,
  awaitingData: () => boolean,
  idleFrom?: Monotonic.Moment
) {
  const ended = (document: S, endedBy: IdleWaitEnd) => ({ document, endedBy })
  let current = shown
  while (true) {
    const now = yield* Monotonic.now
    if (now >= bounds.dataBy) return ended(current, "dataBy")
    // Past `idleBy`, the page is read every `idlePollMs`, a read the browser holds given no longer. The wait ends
    // once no data is under way after a read, so that a request sent while it was read keeps the wait; and, for a
    // read the browser answered, before it too, so that the read tells whether a page whose last request for data
    // has just stopped counting is idle, as it then is but for a beacon or a preflight.
    const past = now >= bounds.idleBy
    const quietBefore = past && !(yield* Effect.sync(awaitingData))
    const next = past ? Math.min(bounds.dataBy, now + idlePollMs) : bounds.idleBy
    const read = yield* HeldRead.untilAnswered(snapshot()).pipe(Effect.timeoutOption(Duration.millis(next - now)))
    const after = yield* Monotonic.now
    if (Option.isSome(read)) {
      current = read.value
      if (current.loaderId !== shown.loaderId || current.revision !== shown.revision) {
        return ended(current, "navigation")
      }
      if (isIdle(current) && (idleFrom === undefined || after >= idleFrom)) return ended(current, "idle")
    }
    // A read the browser held tells nothing of the page, so the page's network as it is now ends the wait, unless
    // the page has committed another document since `shown`: the browser holds reads while a navigation is under
    // way, and can answer the one held at the commit only once its poll has ended, so a later read, should the
    // browser answer it before `dataBy`, gives that document.
    if (
      past && (quietBefore || Option.isNone(read)) && !(yield* Effect.sync(awaitingData)) &&
      snapshot.revision() === shown.revision
    ) {
      return ended(current, after >= bounds.dataBy ? "dataBy" : "idleBy")
    }
    yield* Effect.sleep(Duration.millis(Math.max(0, Math.min(idlePollMs, next - after))))
  }
})

/**
 * After `awaitNetworkIdle` ended with `ended` at `waitEnded`, within
 * `bounds`: what ended it, as `idleRead` logs it, the bound it reached named
 * `cap` when that bound is `capBy`, `idleWaitMs` from its start, and
 * `deadline` when it is a share of the page's time left; and until when the
 * document read after it is given to settle, or, for a document the page
 * went on to, given at the least: the bound that governed the wait, `dataBy`
 * once the page's data kept it past `idleBy`, and `idleBy` otherwise.
 */
export const afterIdleWait = (
  ended: IdleWaitEnd,
  waitEnded: number,
  bounds: IdleBounds,
  capBy: number
): { readonly endedBy: "idle" | "navigation" | "cap" | "deadline"; readonly settleBy: Monotonic.Moment } => ({
  endedBy: ended === "idle" || ended === "navigation"
    ? ended
    : (ended === "idleBy" ? bounds.idleBy : bounds.dataBy) >= capBy
    ? "cap"
    : "deadline",
  settleBy: ended === "idleBy" || waitEnded <= bounds.idleBy ? bounds.idleBy : bounds.dataBy
})

/**
 * The bounds of `idleRead`'s wait on a document, set at `now` for a page
 * whose deadline is `deadline`: `idleBy` at `idleWaitMs` from `now` or
 * `idleShare` of the time left, whichever comes first, and `dataBy` at
 * `idleWaitMs` or `dataShare` of it, with `capBy`, `idleWaitMs` from `now`,
 * which names the bound reached `cap` (`afterIdleWait`). A document the page
 * went on to during a wait is given bounds of its own so, and `notBefore`,
 * the ones it would have had otherwise, keeps each from ending sooner.
 */
export const idleBoundsFrom = (
  now: Monotonic.Moment,
  deadline: Monotonic.Moment,
  notBefore?: IdleBounds
): { readonly bounds: IdleBounds; readonly capBy: number } => {
  const left = Math.max(0, deadline - now)
  const capBy = now + idleWaitMs
  return {
    bounds: {
      idleBy: Monotonic.at(Math.max(notBefore?.idleBy ?? 0, Math.min(capBy, now + left * idleShare))),
      dataBy: Monotonic.at(Math.max(notBefore?.dataBy ?? 0, Math.min(capBy, now + left * dataShare)))
    },
    capBy
  }
}

/**
 * How long at most a page with no wait condition and no actions, judged
 * `ok` once it has loaded and its network has gone quiet
 * (`Page.Navigation.networkQuiet`), is waited on until its network goes
 * idle, none of the requests the driver counts in flight for half a second
 * (`idleRead`): an app that draws its page from data it asks for after its
 * load can hold two such requests open, by Chrome's measure of quiet, or ask
 * for it once the driver's count was idle, and is read before it has drawn
 * the page. A page drawn in its own document that asks for nothing
 * more is idle as soon as it is quiet, and is not waited on; one that keeps
 * a request open with no answer is waited on this long. A body gone silent,
 * a beacon open a while, or a POST to another Site with no answer a while,
 * stops counting, so it holds the wait no longer.
 */
export const idleWaitMs = 5_000

/**
 * How long `idleRead` waits at least on a page the Retry Rules' wait for its
 * content has just found drawn, before the page reading as idle ends the
 * wait: half a second, Chrome's own measure of a network gone quiet, and the
 * driver's for one gone idle. That wait reads the page the moment it has
 * words, often while its network is idle, an app having drawn its frame from
 * its scripts alone, a moment before it asks for the data it draws its content
 * from; where a page's first read comes only once its network has been quiet
 * for half a second after its load.
 */
const drawnQuietMs = 500

/**
 * The share of the page's time left that `idleRead` waits at most while
 * none of the page's requests that can bring it its data is under way, so
 * that the rest is left to the Retry Rules' actions and to reading the page.
 */
const idleShare = 0.25

/**
 * The share of the page's time left that `idleRead` waits at most while a
 * request of the page's that can bring it its data is under way, past
 * `idleShare`: such a request can bring the data an app draws its page from,
 * which comes late on a slow route, and is otherwise cut before it lands. Half, as an attempt
 * gives a page's first answer (`answerShare`), leaves the other half to
 * reading the page and to the Retry Rules' actions.
 */
const dataShare = 0.5

/** The Verdicts other than `ok`, after which an action of the Retry Rules can follow. */
const retriedVerdicts = Verdicts.literals.filter((verdict) => verdict !== "ok")

/** How often an attempt looks, while its page loads, for a CAPTCHA the page draws over its viewport. */
const captchaLookMs = 500

/**
 * How often a page that is no block, waited for until it has loaded and its
 * network gone quiet, is judged again, so that one that turns out a block is
 * given as that block within about this long (`settledUnlessBlock`).
 */
const settleLookMs = 1_000

/**
 * The share of the page's time left that a page that is no block, still
 * loading, is waited for when the request has actions (`settledUnlessBlock`):
 * the rest is theirs, and their wait condition's, as when a slow picture they
 * do not need holds the page's load.
 */
const actionsSettleShare = 0.5

/** How long `settledUnlessBlock` waits for a page to settle, and by when its read once that time has run out ends. */
export interface SettleBounds {
  readonly settleBy: Monotonic.Moment
  readonly readBy: Monotonic.Moment
}

/** Whether a document was read once it had loaded and its network had gone quiet, as a navigation waits for. */
const isSettledRead = (read: { readonly navigation: { readonly loaded: boolean; readonly networkQuiet: boolean } }) =>
  read.navigation.loaded && read.navigation.networkQuiet

/** What `settledUnlessBlock` reads of a document an attempt judged. */
interface SettlingRead {
  readonly verdict: unknown
  readonly navigation: {
    readonly revision: number
    readonly loaded: boolean
    readonly networkQuiet: boolean
    readonly errorPage: boolean
  }
}

/**
 * `effect`, ended at the moment `end` gives, which is read as it starts and
 * every `idlePollMs` while it runs, so that an end set again meanwhile, as
 * for a document the page commits while the browser holds a read of it, is
 * the one that ends it; none when it has not ended by then.
 */
export const boundedBy = Effect.fn("Fetcher.boundedBy")(function*<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  end: Effect.Effect<Monotonic.Moment>
) {
  return yield* Effect.raceFirst(
    Effect.map(effect, Option.some),
    Effect.gen(function*() {
      while (true) {
        const now = yield* Monotonic.now
        const by = yield* end
        if (now >= by) return Option.none<A>()
        yield* Effect.sleep(Duration.millis(Math.min(idlePollMs, by - now)))
      }
    })
  )
})

/**
 * `read` as the attempt goes on with it: a document that is no block, read
 * before it had loaded and its network gone quiet, as one whose CAPTCHA went
 * while it went on loading, or one a wait reached at its end, is waited for
 * until it has, as a navigation waits for its page, and judged again by
 * `judge`, so that no page is taken as it is before then. While it is
 * waited for, it is judged every `settleLookMs`, so that a page that turns
 * out a block, as one that draws its own CAPTCHA as it loads, is given as
 * that block at once; and it is waited for until the `settleBy` of `bounds`
 * at most, each step of it, the browser's reads included, ending by then;
 * ended so, the page is read once more, by `readBy`, and is otherwise the
 * last judgement that ended. `bounds` is read at each look, while each step
 * runs (`boundedBy`) and after that last read, so that bounds set again
 * meanwhile, as for a document the page commits while the browser holds its
 * read, are the ones that end it, and a document that last read finds the
 * page has committed is given its time to settle in turn, by its own. Any
 * other reading is given as it is. `snapshot` reads the document the page
 * holds.
 */
export const settledUnlessBlock = Effect.fn("Fetcher.settledUnlessBlock")(function*<
  D extends SettlingRead,
  E,
  R,
  S extends {
    readonly loaderId: string
    readonly revision: number
    readonly loaded: boolean
    readonly networkQuiet: boolean
  },
  SE extends { readonly _tag: string },
  SR
>(
  judge: Effect.Effect<D, E, R>,
  snapshot: () => Effect.Effect<S, SE, SR>,
  read: D,
  bounds: Effect.Effect<SettleBounds>
) {
  let current = read
  while (true) {
    // Whether the settling ended by its time, the page still loading.
    let cut = false
    while (!isBlock(current.verdict) && !current.navigation.errorPage && !isSettledRead(current)) {
      const now = yield* Monotonic.now
      const { settleBy } = yield* bounds
      if (now >= settleBy) {
        cut = true
        break
      }
      // Each step, the browser's reads included, which it can hold while the page goes on to another document,
      // ends by `settleBy`; one cut off leaves the page as the last judgement that ended read it.
      const step = Effect.gen(function*() {
        yield* awaitOwnNavigation(
          snapshot,
          undefined,
          "networkQuiet",
          Monotonic.at(Math.min(Monotonic.after(now, settleLookMs), settleBy)),
          true
        )
        return yield* judge
      })
      const stepped = yield* boundedBy(step, Effect.map(bounds, (renewed) => renewed.settleBy))
      if (Option.isNone(stepped)) {
        cut = true
        break
      }
      current = stepped.value
    }
    // Ended by its time, the page is read once more, by `readBy`, as a navigation reads its page once its time
    // has run out, so that what the page showed by then is read, though the last step was cut off before its read.
    if (!cut || (yield* bounds).readBy <= (yield* Monotonic.now)) return current
    const last = yield* boundedBy(judge, Effect.map(bounds, (renewed) => renewed.readBy))
    if (Option.isNone(last)) return current
    current = last.value
    // A document the page committed meanwhile, which that read found, settles in turn by bounds of its own; with
    // none set again, its time has run out, as the last one's had.
    if ((yield* bounds).settleBy <= (yield* Monotonic.now)) return current
  }
})

/**
 * The bounds of `idleRead`'s wait on the document the page is on (`wait`),
 * set at `start` for a page whose deadline is `deadline` (`idleBoundsFrom`),
 * and of that document's reads and its time to settle (`renewed`), set again
 * for each document the page commits, at the first look after the commit
 * that reads `committed`, the page's revision, which needs no command and so
 * comes though the browser holds a read of the page: at each read and each
 * step of settling, every `idlePollMs` while one runs (`boundedBy`), and as
 * a wait on the network ends (`waitEnded`), which is the first look for a
 * document committed during that wait. From then, never ending before the
 * last ones, its time to settle runs until its own `idleBy`, and its reads,
 * as each read after a wait ends, by `readByAfter`. The Engine's log records
 * each document so given bounds, with how long from then each gives, so that
 * a Fetch's renewed waits can be read from it as it ran. `boundFor` is the
 * revision of the document `start` sets them for. `rulesCanFollow` says
 * whether an action of the Retry Rules could follow a Verdict other than
 * `ok`, which a read after the wait may give: a read then ends after half
 * the time left after `idleBy`, or after the wait should it have gone past
 * it, so that the rest is left to the rules' waits and actions; otherwise by
 * the page's deadline.
 */
export const documentBounds = (
  start: Monotonic.Moment,
  deadline: Monotonic.Moment,
  committed: () => number,
  boundFor: number,
  rulesCanFollow: boolean
) => {
  let wait = idleBoundsFrom(start, deadline)
  // What the next document's bounds never end before: the last ones, or, once a wait has ended, the bound that
  // governed it (`afterIdleWait`).
  let floor = wait.bounds
  const readByAfter = (waitEnded: number) => {
    const from = Math.max(wait.bounds.idleBy, waitEnded)
    return rulesCanFollow
      ? Monotonic.at(Math.min(deadline, from + Math.max(0, deadline - from) * answerShare))
      : deadline
  }
  let settle: SettleBounds = { settleBy: wait.bounds.idleBy, readBy: readByAfter(start) }
  // Bounds of its own for the document of revision `revision`, from `at`, recorded in the Engine's log.
  const renewFrom = (at: Monotonic.Moment, revision: number) => {
    boundFor = revision
    wait = idleBoundsFrom(at, deadline, floor)
    floor = wait.bounds
    settle = { settleBy: wait.bounds.idleBy, readBy: readByAfter(at) }
    return logRecord("The page committed another document, so the attempt gives it bounds of its own", {
      settleMs: Math.round(settle.settleBy - at),
      readMs: Math.round(settle.readBy - at)
    })
  }
  // The revision of the document of the last read taken (`committedRead`), and whether the read of the document the
  // page is on has gone on past its read bound, as no read of it was taken by then.
  let taken = boundFor
  let readOn = false
  // The bounds of the reads and time to settle of the document the page is on now, set again should it have
  // committed another. While no read of it has been taken, its reads go on to the page's deadline: there is no read
  // of the page to fall back on, as a read of the document it left is not taken. Its read going past its own bound so
  // is recorded in the Engine's log, once for each document.
  const renewed = Effect.gen(function*() {
    const now = yield* Monotonic.now
    const revision = committed()
    if (revision !== boundFor) {
      readOn = false
      yield* renewFrom(now, revision)
    }
    if (taken === boundFor) return settle
    if (now >= settle.readBy && !readOn) {
      readOn = true
      yield* logRecord("No read of the document the page is on has ended by its bound, so the attempt reads it on", {
        readMs: Math.round(deadline - now)
      })
    }
    return { settleBy: settle.settleBy, readBy: deadline }
  })
  return {
    /** The bounds of the wait on the network of the document the page is on. */
    get wait() {
      return wait
    },
    /**
     * The bounds of the reads and time to settle of the document the page is
     * on now, set again should it have committed another; while no read of it
     * has been taken, its reads end by the page's deadline.
     */
    renewed,
    /**
     * `judge`, made again until the document it read is the one the page has
     * committed as the read ends, as `committed` tells: a document the page
     * left while the browser answered the read, or while its content was
     * inspected, is never taken, and the one the page is on is read in its
     * place, by bounds of its own, as often as the page goes on. The bounds
     * are looked at after every read (`renewed`), so that each document a
     * read finds is given its own and recorded. Whoever runs it bounds it
     * (`boundedBy`), so that a page that never stops replacing itself is
     * ended by the Fetch's time limit.
     */
    committedRead: Effect.fn("Fetcher.committedRead")(function*<
      D extends { readonly navigation: { readonly revision: number } },
      E,
      R
    >(judge: Effect.Effect<D, E, R>) {
      while (true) {
        const read = yield* judge
        yield* renewed
        if (read.navigation.revision === boundFor) {
          taken = boundFor
          return read
        }
      }
    }),
    /**
     * `read` as the attempt takes it once its reads have ended: once the
     * page's deadline has passed, a document the page has left is never
     * taken, and the attempt fails with `NotRead`, as no read of the one it
     * is on ended by then.
     */
    taken: Effect.fn("Fetcher.takenRead")(function*<
      D extends { readonly navigation: { readonly revision: number; readonly url: string } }
    >(read: D) {
      if (read.navigation.revision !== committed() && (yield* Monotonic.now) >= deadline) {
        return yield* new NotRead({ url: read.navigation.url })
      }
      return read
    }),
    /**
     * Takes the end of a wait on the document's network, by `ended` at
     * `waitEnded`, on the document of revision `revision` as the wait last
     * read it: a document the page went on to has bounds of its own from
     * then, never ending before the bound that governed the wait, recorded as
     * any other's are; the one waited on is read by `readByAfter` and settles
     * by that bound. Gives what ended the wait (`afterIdleWait`).
     */
    waitEnded: Effect.fn("Fetcher.waitEnded")(
      function*(ended: IdleWaitEnd, revision: number, waitEnded: Monotonic.Moment) {
        const after = afterIdleWait(ended, waitEnded, wait.bounds, wait.capBy)
        floor = { idleBy: after.settleBy, dataBy: after.settleBy }
        if (ended === "navigation") yield* renewFrom(waitEnded, revision)
        else settle = { settleBy: after.settleBy, readBy: readByAfter(waitEnded) }
        return after.endedBy
      }
    ),
    /** Sets the bounds of a wait on the network of a document that has settled, from `at`, never ending before the last ones. */
    waitAgain: (at: Monotonic.Moment) => {
      wait = idleBoundsFrom(at, deadline, wait.bounds)
      floor = wait.bounds
    }
  }
}

/** The bounds of `idleRead`'s waits on the page's documents, as `documentBounds` keeps them. */
export type DocumentBounds = ReturnType<typeof documentBounds>

/**
 * The page judged again by `judge` once `idleRead`'s wait on its network
 * ended, as `bounds` has taken that end: its read ends by the read bound of
 * the document the page is on, set as the wait ended, or set again should
 * the page commit another document meanwhile, though the browser holds the
 * read (`DocumentBounds`' `renewed`); `seen` is told of it; and it is then
 * given its time to settle by the bounds of the document it is on, set again
 * so too (`settledUnlessBlock`). Each of its reads is of the document the
 * page has committed as the read ends, made again should the page have left
 * the one it read (`DocumentBounds`' `committedRead`). None when the read did
 * not end by then.
 */
export const judgedAfterWait = Effect.fn("Fetcher.judgedAfterWait")(function*<
  D extends SettlingRead,
  E,
  R,
  S extends {
    readonly loaderId: string
    readonly revision: number
    readonly loaded: boolean
    readonly networkQuiet: boolean
  },
  SE extends { readonly _tag: string },
  SR
>(
  judge: Effect.Effect<D, E, R>,
  snapshot: () => Effect.Effect<S, SE, SR>,
  bounds: DocumentBounds,
  seen: (read: D) => Effect.Effect<void>
) {
  const committed = bounds.committedRead(judge)
  const again = yield* boundedBy(committed, Effect.map(bounds.renewed, (renewed) => renewed.readBy))
  if (Option.isNone(again)) return again
  yield* seen(again.value)
  return Option.some(yield* settledUnlessBlock(committed, snapshot, again.value, bounds.renewed))
})

/**
 * The page's document, as a navigation gives it, once the page draws a
 * CAPTCHA over its viewport as the Verdict reads one (`Verdict.drawsACaptcha`)
 * before it has loaded and its network gone quiet, as when its load waits
 * on slow requests or its network stays busy after it: looked for every
 * `captchaLookMs` on a document
 * of the site's that answered, that is not the browser's error page and
 * that the page is not leaving, and given only if the page is still on it
 * after the look. It never ends otherwise, nor once the document has loaded
 * and its network gone quiet, when the navigation it races ends by itself;
 * a look that fails counts as none, since that navigation reports the
 * page's failures.
 *
 * Through a slow route, a page's load can wait half a minute and more on
 * requests the page does not need, while the CAPTCHA it drew is there from
 * its first seconds. Judged then, the Retry Rules' wait, and the attempts
 * after it, get the time that the page would otherwise spend loading behind
 * it.
 */
const drawnCaptchaFirst = Effect.fn("Fetcher.drawnCaptchaFirst")(function*(
  page: Page.Page,
  snapshot: Page.CurrentDocument
) {
  const look = Effect.gen(function*() {
    const current = yield* snapshot()
    if (
      current.response === undefined || current.networkError !== undefined || current.errorPage ||
      current.navigating || (current.loaded && current.networkQuiet)
    ) return Option.none<Page.Navigation>()
    const drawn = yield* Page.drawnSizes(page, Content.drawnCaptchaSelector, Content.drawnCaptchaAtLeast)
    if (!Verdict.drawsACaptcha(drawn)) return Option.none<Page.Navigation>()
    // Still the same document, so that what the attempt then judges is the one that drew it.
    const after = yield* snapshot()
    if (after.loaderId !== current.loaderId || after.revision !== current.revision) {
      return Option.none<Page.Navigation>()
    }
    const { errorPage, loaded, loaderId, networkQuiet, response, url } = after
    return Option.some<Page.Navigation>({
      url,
      loaded,
      networkQuiet,
      errorPage,
      ...(loaderId === undefined ? {} : { loaderId }),
      ...(response === undefined ? {} : { response })
    })
  })
  while (true) {
    yield* Effect.sleep(Duration.millis(captchaLookMs))
    const seen = yield* look.pipe(Effect.orElseSucceed(() => Option.none<Page.Navigation>()))
    if (Option.isSome(seen)) return seen.value
  }
})

/**
 * The errors a diagnostic attempt records with `diagnosticError` instead of
 * failing with: the browser's, an event of it that could not be read, a
 * crashed renderer, content that could not be read, and a selector of its
 * assertion that the browser cannot read. A failed navigation, a network
 * error and a target not set up are recorded where they are found, each with
 * its own message.
 */
export type DiagnosisFailure =
  | CdpError
  | Page.UnreadableEvent
  | Page.PageCrashed
  | Content.UnreadableContent
  | Content.FormatsTooLong
  | Content.PageTooLarge
  | Content.PageTooDeep
  | Content.PageTooManyElements
  | Page.InvalidSelector
  | Page.HtmlTooLarge

/**
 * The errors of a diagnosis that it, and a Fetch, report as `Internal`: all
 * but a crashed renderer, which is `NavigationFailed`, and a selector the
 * browser cannot read, the caller's mistake, a page that nests deeper, or
 * makes more elements, than Xrio parses, and a page whose Formats are longer
 * than one result holds, whose text cannot be read for its Verdict, that
 * takes more memory to read than a Content worker has, or whose HTML, as the
 * browser built it, is longer than Xrio parses, each `InvalidRequest`.
 */
type InternalFailure = Exclude<
  DiagnosisFailure,
  | Page.PageCrashed
  | Page.InvalidSelector
  | Content.PageRefused
  | Content.FormatsTooLong
  | Content.PageTooLarge
  | Page.HtmlTooLarge
>

/**
 * The message of the `Internal` error a Fetch reports for each of these
 * errors, which a diagnosis reports too. Most of them carry no message of
 * their own, so each kind says what it is; a kind added to
 * `DiagnosisFailure` does not compile until it has a handler here.
 */
const internalMessage = (error: InternalFailure): string =>
  Match.valueTags(error, {
    // The browser's message is the browser's text; the command and its code are the Engine's own.
    CdpProtocolError: (protocolError) =>
      UrlNaming.siteText(
        `The browser: ${protocolError.message}`,
        `The browser refused ${protocolError.method} (${protocolError.code})`
      ),
    CdpConnectionClosed: (closed) => `The browser: ${closed.reason}`,
    CdpTimeout: (timeout) => `The browser did not answer ${timeout.method} in time`,
    CdpTargetGone: (gone) => `The browser: the page went away during ${gone.method}`,
    CdpMessageTooLarge: (tooLarge) =>
      `The browser's answer to ${tooLarge.method} was ${tooLarge.bytes} bytes, past the ${tooLarge.maxBytes} the Engine reads of one`,
    UnreadableEvent: (unreadable) => `The browser sent an event that could not be read: ${unreadable.method}`,
    UnreadableContent: (unreadable) => `The page could not be read${UrlNaming.siteText(`: ${unreadable.reason}`)}`
  })

// A Fetch's `Internal` error for one of these errors.
const internal = (error: InternalFailure) => Effect.fail(new Internal({ message: internalMessage(error) }))

/** How a Session's preparation can fail, which leaves the attempt it was for unbegun. */
type PreparationFailure =
  | NotPrepared
  | CountryUnavailable
  | OsUnavailable
  | HeadedUnavailable
  | InvalidProxySource
  | RelayUnavailable
  | PersonaUnavailable
  | BrowserNotStarted
  | CdpError

/**
 * The message of the error a Fetch reports for a Session it could not
 * prepare, as each kind says it; a kind added to `PreparationFailure` does
 * not compile until it has a handler here.
 */
const preparationMessage = (error: PreparationFailure): string =>
  Match.valueTags(error, {
    NotPrepared: (notPrepared) => notPrepared.message,
    CountryUnavailable: (unavailable) => countryRefused(unavailable).message,
    OsUnavailable: (unavailable) => osRefused(unavailable).message,
    HeadedUnavailable: (unavailable) => headedRefused(unavailable).message,
    InvalidProxySource: (invalid) => `The Proxy Source: ${invalid.reason}`,
    RelayUnavailable: (unavailable) => `The Relay: ${unavailable.reason}`,
    PersonaUnavailable: (unavailable) => `No Persona for the Session: ${unavailable.reason}`,
    BrowserNotStarted: (notStarted) => `The browser: ${notStarted.reason}`,
    CdpProtocolError: internalMessage,
    CdpConnectionClosed: internalMessage,
    CdpTimeout: internalMessage,
    CdpTargetGone: internalMessage,
    CdpMessageTooLarge: internalMessage
  })

const failures = () => ({
  CountryUnavailable: (error: CountryUnavailable) => Effect.fail(countryRefused(error)),
  OsUnavailable: (error: OsUnavailable) => Effect.fail(osRefused(error)),
  HeadedUnavailable: (error: HeadedUnavailable) => Effect.fail(headedRefused(error)),
  InvalidProxySource: (error: InvalidProxySource) => Effect.fail(new Internal({ message: preparationMessage(error) })),
  RelayUnavailable: (error: RelayUnavailable) => Effect.fail(new Internal({ message: preparationMessage(error) })),
  PersonaUnavailable: (error: PersonaUnavailable) => Effect.fail(new Internal({ message: preparationMessage(error) })),
  BrowserNotStarted: (error: BrowserNotStarted) => Effect.fail(new Internal({ message: preparationMessage(error) })),
  CdpProtocolError: internal,
  CdpConnectionClosed: internal,
  CdpTimeout: internal,
  CdpTargetGone: internal,
  CdpMessageTooLarge: internal,
  UnreadableEvent: internal,
  TargetNotSetUp: (error: Targets.TargetNotSetUp) => Effect.fail(notSetUp(error))
})

/**
 * Why a page's actions cannot reach it: it is a PDF, shown by Chrome or one it
 * would save, whose text Xrio reads from its body, which is never in the page,
 * and Chrome's viewer holds nothing an action could reach; or it is a page
 * read from its body that the page was not given, as one too long to hand
 * back, which has nothing at all.
 */
type Unreached = "pdf" | "notGiven"

const unreachedReason = (why: Unreached) =>
  why === "pdf"
    ? "is a PDF, whose text is read from its body"
    : "was read from its body, which the page could not be given"

/**
 * The error of a request whose actions, from the one at `index` on, cannot
 * reach its page, for `why`. It names that action, `actions`' own description
 * of it, and its index.
 */
const actionsUnreached = (url: string, actions: Action.Prepared, index: number, why: Unreached) =>
  Effect.fail(
    new ActionFailed({
      message: `${actions.descriptions[index] ?? actions.first}: ${UrlNaming.named(url)} ${
        unreachedReason(why)
      }: actions do not reach it`,
      index
    })
  )

/**
 * The message of a request whose selector the browser cannot read: the
 * caller's mistake, `InvalidRequest`. The selector, as given, can name a URL,
 * which a message must not hold with its query or user info.
 */
const selectorRefused = (error: Page.InvalidSelector) =>
  `The browser cannot read the selector ${CallerText.withoutSecrets(error.selector)}`

/**
 * The message of the `InvalidRequest` for a page that nests deeper, or makes
 * more elements, than Xrio parses, which `page` names: the bound, and that no
 * Format of it can be made.
 */
const parseRefusal = (page: string, error: Content.PageRefused) =>
  `${Content.refusalMessage(page, error)}, so no Format of it can be made`

/**
 * A typed operation failure, without browser protocol payloads: a crashed
 * renderer is `NavigationFailed` with `PAGE_CRASHED`, a selector the browser
 * cannot read, a page that nests deeper, or makes more elements, than Xrio
 * parses, and a page whose Formats are longer than one result holds, whose
 * text cannot be read for its Verdict, that takes more memory to read than a
 * Content worker has, or whose HTML, as the browser built it, is longer than
 * Xrio parses are `InvalidRequest`, as in a Fetch, and every other
 * error is `Internal`, with the message a Fetch's `Internal` gives it.
 */
export const diagnosticError = (error: DiagnosisFailure): NonNullable<DiagnosticResult["error"]> =>
  error._tag === "PageCrashed"
    ? { type: "NavigationFailed", message: "PAGE_CRASHED" }
    : error._tag === "InvalidSelector"
    ? { type: "InvalidRequest", message: selectorRefused(error) }
    : error._tag === "PageTooDeep" || error._tag === "PageTooManyElements"
    ? { type: "InvalidRequest", message: parseRefusal("The page", error) }
    : error._tag === "FormatsTooLong"
    ? { type: "InvalidRequest", message: formatsRefusedMessage(error) }
    : error._tag === "PageTooLarge"
    ? { type: "InvalidRequest", message: pageTooLargeMessage }
    : error._tag === "HtmlTooLarge"
    ? { type: "InvalidRequest", message: htmlRefusal("The page's HTML") }
    : { type: "Internal", message: internalMessage(error) }

/**
 * What `learn` is given of an attempt's page: its Verdict; whether it is a
 * PDF, since a PDF with no text teaches the Playbook nothing (`verdictOf`);
 * how long a block took to clear; and what it shows, since a page in `http`
 * that shows almost nothing is no success there
 * (`Playbook.fewestCharactersInHttp`), but for a page every Mode shows alike,
 * a PDF or one shown as text.
 */
interface Learned {
  readonly verdict: VerdictName
  readonly pdf: boolean
  readonly shownAsText?: true
  readonly clearedAfterMs?: number | undefined
  readonly inspected?: { readonly signals: { readonly characters: number } }
}

/** How a page an attempt judged ended it, or how the attempt failed. */
type AttemptExit<A> = Exit.Exit<A & { readonly verdict: VerdictName }, { readonly _tag: string }>

/** How the browser failed when its connection closed, as when it exited or was replaced ({@link browserFailureOf}). */
const connectionClosed = "the browser's connection closed"

/**
 * Whether the browser's connection closed in the attempt `retried` records
 * before its page was asked for, as when the browser exited: not a renderer
 * that crashed or a page that went away in a browser that ran on, nor a
 * browser lost once the attempt had begun, after which the Fetch goes on as
 * after any other failure of the browser's.
 */
const lostBeforeItsPage = (retried: Retried | undefined): boolean =>
  retried?.ended._tag === "BrowserFailure" && retried.ended.reason === connectionClosed &&
  retried.beforeItsPage === true

/**
 * The error of a request whose browser closed its connection, or could not
 * be started, before the attempt's page was asked for, right after it had
 * closed its connection before the page of the attempt before, as when every
 * browser launched exits soon after its start: the browser could not be kept
 * running. With `reason`, the closed connection's or why no browser could be
 * started, when there is one.
 */
const notKeptRunning = (reason: string | undefined) =>
  new Internal({
    message: "The browser could not be kept running: it was lost before the page was asked for, "
      + `right after it had been in the attempt before${reason === undefined ? "" : ` (${reason})`}`
  })

/**
 * How the browser failed, as `error` tells it, in the Fetch's log and a
 * diagnosis's notes; undefined for an error that is not the browser's
 * failure ({@link browserFailureOf}).
 */
const browserFailureIn = (error: unknown): string | undefined =>
  error instanceof Page.PageCrashed
    ? "its renderer crashed"
    // A target not set up is no failure of the browser's (`notSetUp`).
    : error instanceof CdpTargetGone
    ? "its page went away"
    // A connection that closed on a defect in reading the browser's
    // messages is the driver's own failure, which another browser meets too.
    : error instanceof CdpConnectionClosed
    ? error.defect === true ? undefined : connectionClosed
    : undefined

/**
 * The note a capture of a diagnosis gives when its read failed, so that the
 * diagnosis keeps what it observed before, if anything. A closed connection
 * ends every read, and a capture can meet it before the race with the page's
 * loss does. For a connection closed on a defect of the driver's own, the
 * capture notes that the page could not be read any more, as the race would.
 * For the browser's own closed connection, it notes that the browser failed
 * the attempt only where the diagnosis has recorded the browser's failure
 * (`browserFailed`), the record the retry and the screenshot read, unless a
 * target's set-up failure decides otherwise after the race. After an earlier
 * failure that is not the browser's, nothing records it, and the capture keeps
 * its own note where the race would give the browser's. Any other failure
 * keeps the capture's own note.
 */
export const captureNote = (error: unknown, browserFailed: boolean): string =>
  error instanceof CdpConnectionClosed && error.defect === true
    ? "the page could not be read any more; retained the last observed document"
    : error instanceof CdpConnectionClosed && browserFailed
    ? "the browser failed the attempt; retained the last observed document"
    : "final capture failed; retained the last observed document"

/**
 * How the browser failed an attempt, if it did, rather than the page's site
 * or the Engine: the page's renderer crashed, the page's target went away
 * under a command, or the browser's connection closed, as when it crashed
 * or the Session Pool replaced it for not answering. Undefined for
 * any other failure: one of the Engine's own, such as a command the browser
 * refused, a target's set-up that failed, or a connection closed on a defect
 * in reading the browser's messages, is not the browser's to fail again
 * elsewhere.
 *
 * A new Session, in a renderer of its own, and after a lost connection in a
 * browser of its own, may well not meet such a failure, so the Fetch tries
 * again in one, whatever its Retry Rules say, and no Playbook learns from it,
 * since it tells nothing of the Site. A page that crashes its renderer
 * whatever Session loads it, as one that runs out of memory does, is loaded
 * again up to the request's attempt limit.
 */
export const browserFailureOf = (cause: Cause.Cause<{ readonly _tag: string }>): string | undefined => {
  return browserFailureIn(Option.getOrUndefined(Cause.findErrorOption(cause)))
}

/** How the browser failed an attempt that failed, if it did ({@link browserFailureOf}). */
const failedAttemptInTheBrowser = (exit: Exit.Exit<unknown, { readonly _tag: string }>): string | undefined =>
  Exit.isFailure(exit) ? browserFailureOf(exit.cause) : undefined

/**
 * The Verdict an attempt that failed ended with: `error` when the page could
 * not be loaded; `timeout` when it did not answer in time; and `empty` for a
 * response in `http` Mode that is no page, such as an image, and no refusal,
 * which shows nothing there that a Format could hold, so that a request in
 * `auto` escalates it to `headless`, where Chrome shows it as it would. A
 * block is no failure of the attempt but a page it judged, as one the site
 * refused in `http` Mode is (`attemptHeld`). The browser's failures
 * ({@link browserFailureOf}), a file to download, a PDF that cannot be read,
 * a body longer than the Fetcher reads, a redirect its judge refused, a page
 * closed because one of its targets' set-up failed, a wait condition
 * the browser cannot read or that did not hold in the page's time, an action
 * whose element is not there or that did not end in the page's time, a
 * request with actions whose page is a PDF, a page that nests deeper than
 * Xrio parses, a Screenshot longer than one may be, a failure of the
 * Engine's own, and an attempt cut short have none.
 */
const failedVerdictOf = (cause: Cause.Cause<{ readonly _tag: string }>): VerdictName | undefined => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause))
  if (error instanceof Page.NavigationError) return error.download ? undefined : "error"
  if (error instanceof NavigationFailed) return "error"
  if (error instanceof NoAnswer) return "timeout"
  if (error instanceof NotAPage) return "empty"
  return undefined
}

/**
 * What an attempt's end tells of the site's answer to its page, for
 * `underRetryRules`: `answered` when a response came, a page judged, one
 * that is no page (`NotAPage`), or one whose page did not come in time
 * (`NoAnswer` with `answered`); `unanswered` when the attempt's time ran out
 * with no response (`NoAnswer` without it); and `unknown` for any other
 * end, as the network's or the browser's failure, a failure on the Session's
 * exit among them, which by itself tells nothing of the page. An attempt
 * that was told a response came (`AttemptPlan`'s `responseCame`), a
 * redirect's included, is `answered`, as one that failed after the site
 * answered it, unless it ended with a `NoAnswer`, which says itself whether
 * the site had answered when its time ran out.
 */
type SiteAnswer = "answered" | "unanswered" | "unknown"

/** The `SiteAnswer` of a Fetch's attempt that ended as `exit`. */
const siteAnswerOf = (exit: Exit.Exit<unknown, unknown>): SiteAnswer => {
  if (Exit.isSuccess(exit)) return "answered"
  const error = Option.getOrUndefined(Exit.findErrorOption(exit))
  if (error instanceof NotAPage) return "answered"
  if (error instanceof NoAnswer) return error.answered === undefined ? "unanswered" : "answered"
  return "unknown"
}

/**
 * The Verdict of a page an attempt judged, or none for a PDF with no text:
 * every Mode reads a PDF the same way, from its bytes, so such a PDF reads the
 * same whichever Mode loads it.
 */
const pageVerdictOf = (page: { readonly verdict: VerdictName; readonly pdf: boolean }): VerdictName | undefined =>
  page.verdict === "empty" && page.pdf ? undefined : page.verdict

/**
 * The Verdict an attempt ended with, for the Retry Rules to act on: its page's,
 * as {@link pageVerdictOf} gives it, or, for one that failed, as
 * {@link failedVerdictOf} gives it. On an attempt with none, the rules
 * take no action: it ends the Fetch, unless it is the browser's failure
 * ({@link browserFailureOf}), which a new Session follows whatever the
 * rules say. For a PDF with no text, another attempt in a new
 * Mode cannot change the result, and the Engine takes it that a site serves a
 * file alike to every Session, so another in a new Session would only be one
 * more request to its Site. So too for an empty document a browser showed
 * that is no HTML page, such as an image (`fillsItself`).
 */
export const retryVerdictOf = (
  exit: AttemptExit<{ readonly pdf: boolean; readonly notHtml?: true | undefined }>
): VerdictName | undefined =>
  Exit.isSuccess(exit)
    ? (exit.value.verdict === "empty" && exit.value.notHtml === true ? undefined : pageVerdictOf(exit.value))
    : failedVerdictOf(exit.cause)

/**
 * Whether a document a browser showed from `response` can be filled by
 * scripts of the site's: an HTML page can, while an image, a PDF or plain
 * text the browser shows in a viewer of its own runs none.
 */
const fillsItself = (response: { readonly mimeType: string }): boolean =>
  response.mimeType === "text/html" || response.mimeType === "application/xhtml+xml"

/**
 * Whether `idleRead` waits on `read`, a document an attempt judged, in a
 * request with no actions and no wait condition, which say themselves when
 * the page is ready: a page judged `ok` that has loaded and whose network
 * has gone quiet (`Page.Navigation.networkQuiet`), but is not idle
 * (`isIdle`): a request of its document in flight, as Chrome's measure of
 * quiet allows two, or one sent, or a silent body that resumed, once the
 * driver's count was idle, or a navigation to another document under way, since a page read as idle while
 * it navigates is the page it is leaving; an HTML page, which a script of the
 * site's fills (`fillsItself`); and none of `idledOn`, the documents waited
 * on so before. A page of any other Verdict has a wait of the Retry Rules'
 * own: an empty one, a wait for its content, and a block, a wait on its
 * check; so the idle wait takes none of the time those waits, and the
 * actions after them, are given. A page `drawn`, which the Retry Rules' wait
 * for its content has just read with words, is waited on though it reads as
 * idle, since it may ask for its data a moment later (`drawnQuietMs`).
 */
export const waitsForIdle = (
  read: {
    readonly verdict: VerdictName
    readonly pdf: boolean
    readonly response: { readonly mimeType: string }
    readonly navigation: {
      readonly loaderId: string
      readonly errorPage: boolean
      readonly loaded: boolean
      readonly networkQuiet: boolean
      readonly networkIdle: boolean
      readonly navigating: boolean
    }
  },
  idledOn: ReadonlySet<string>,
  drawn = false
): boolean =>
  read.verdict === "ok" && !read.navigation.errorPage && !read.pdf && fillsItself(read.response) &&
  isSettledRead(read) && (drawn || !isIdle(read.navigation)) && !idledOn.has(read.navigation.loaderId)

/**
 * Whether `idleRead` first gives `read`, a page the Retry Rules' wait for its
 * content ended on, in a request with no actions and no wait condition, its
 * time to settle (`settledUnlessBlock`) before it waits on its network
 * (`waitsForIdle`): a page judged `ok` before it had loaded and its network
 * gone quiet, which that wait either went on to (`replaced`), as an app
 * that shows its frame in its own document at once, or read blank and then
 * with words in the same document (`drawn`), as an app the page went on to
 * just after its navigation ended, which draws its frame before its load.
 * Either may ask for its data once it has loaded, which a read made before
 * then never sees.
 */
export const settlesFirst = (
  read: {
    readonly verdict: VerdictName
    readonly navigation: { readonly loaded: boolean; readonly networkQuiet: boolean }
  },
  replaced: boolean,
  drawn: boolean
): boolean => (replaced || drawn) && read.verdict === "ok" && !isSettledRead(read)

/**
 * Whether `idleRead` still waits on the network of `settled`, the page
 * `read` became once given its time to settle (`settlesFirst`), though it is
 * judged `empty`: the same document, read `ok` before its load and blank
 * once it had loaded and its network had gone quiet, with a request still in
 * flight (`waitsForIdle`, as were it `ok`), as an app that clears its frame
 * at its load while it asks for its data, which then draws the page. The
 * Retry Rules' wait for its content has already ended on it, so without this
 * wait the attempt would end on the blank page before its data came.
 */
export const blanksOnSettling = (
  read: { readonly verdict: VerdictName; readonly navigation: { readonly loaderId: string } },
  settled: Parameters<typeof waitsForIdle>[0],
  idledOn: ReadonlySet<string>
): boolean =>
  read.verdict === "ok" && settled.verdict === "empty" &&
  settled.navigation.loaderId === read.navigation.loaderId && waitsForIdle({ ...settled, verdict: "ok" }, idledOn)

/**
 * The Verdict a diagnostic attempt ended with, for the Retry Rules to act on:
 * its page's, `error` for a page that could not be loaded. The browser's
 * failures, which a diagnostic attempt gives as `browserFailure`
 * ({@link browserFailureOf}), a file to download and the Engine's own
 * failures have none, as in a Fetch: a target not set up that is not the
 * browser's failure, its set-up having failed rather than taken too long,
 * is the Engine's own, though it reads as `NavigationFailed`. Nor, as in a
 * Fetch (`retryVerdictOf`), has an empty document that is no HTML page,
 * such as an image, which no script of the site's fills.
 */
export const diagnosticRetryVerdictOf = (
  exit: Exit.Exit<
    {
      readonly verdict: VerdictName
      readonly error?: DiagnosticResult["error"]
      readonly browserFailure?: string | undefined
      readonly notHtml?: true | undefined
    },
    unknown
  >
): VerdictName | undefined => {
  if (Exit.isFailure(exit)) return undefined
  const { browserFailure, error, notHtml, verdict } = exit.value
  if (browserFailure !== undefined) return undefined
  if (verdict === "empty" && notHtml === true) return undefined
  if (error === undefined) return verdict
  return error.type === "NavigationFailed" && error.message !== targetNotSetUp ? verdict : undefined
}

/**
 * The Verdict an attempt ended with, for its Site's Playbook to learn from: its
 * page's, as {@link pageVerdictOf} gives it; and, for one that failed, as
 * {@link failedVerdictOf} gives it; unless the attempt tells nothing of which
 * Mode works at its Site. A PDF with no text has none, since it would count
 * against whichever Mode read it, where another would have read it alike. A
 * response that is no page, such as an image, tells only what that URL serves,
 * and a page that failed with one of the errors of a Session's exit before any
 * request was sent tells nothing of the Site at all ({@link failedOnItsExit}).
 * Through a Proxy Source, such a page failed on its Session's exit, which no
 * site saw. Direct, it may be the site's, but every Mode makes the same
 * handshake in the same browser, so it tells nothing of which Mode works there.
 * Any other failure to load, such as a certificate the browser refuses, is
 * `error`. The browser's failures ({@link browserFailureOf}) have none, as
 * failures of the browser's own.
 */
export const verdictOf = (exit: AttemptExit<{ readonly pdf: boolean }>): VerdictName | undefined => {
  if (Exit.isSuccess(exit)) return pageVerdictOf(exit.value)
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  return (error instanceof Page.NavigationError && toldNothingOfItsSite(error)) || error instanceof NotAPage
    ? undefined
    : failedVerdictOf(exit.cause)
}

/** Bytes in a mebibyte, the unit the Engine's longest body is set in. */
export const mebibyte = 1024 * 1024

export { defaultMaxBodyMiB }

/**
 * A bound the Fetcher can keep on a body: a whole number of bytes from 1 to
 * `defaultMaxBodyMiB` MiB. A page of plain text becomes one string with each
 * `&` escaped to 5 characters, which a longer body could make longer than V8
 * allows; `Infinity` would bound nothing.
 */
export const MaxBodyBytes = Page.BodyBytes.check(Schema.isLessThanOrEqualTo(defaultMaxBodyMiB * mebibyte))

/** The longest body the Fetcher is given cannot be used (`MaxBodyBytes`). */
export class InvalidMaxBodyBytes extends Schema.TaggedError<InvalidMaxBodyBytes>()("InvalidMaxBodyBytes", {
  reason: Schema.String
}) {}

/**
 * The longest answer of the browser's the Engine reads for a layout snapshot
 * of a page's DOM on the complete reads' schedule (`CompleteReadSchedule`),
 * 256 MiB, so that a page cannot make each scheduled read hold and decode
 * up to the connection's own bound on a message, 500 MiB: one longer gives
 * no read at that moment, as a DOM past the HTML's bound gives none. It is
 * above that bound (`maxHtmlAnswerBytes`, about 192 MiB), since a snapshot
 * holds, beside the page's text, the layout of each of its nodes and text
 * boxes, and well above the snapshot of the largest page the score was
 * measured on.
 */
const maxSnapshotAnswerBytes = Connection.MessageBytes.make(256 * mebibyte)

/**
 * The setting of `completeReadsInAuto` that decides at the body's end of a
 * page's main document alone, by the body-end model's threshold at `level`
 * (`returnsAtBodyEndAt`): the browser's DOM is never read for the decision,
 * no layout snapshot is taken, and a read that is not returned then is left
 * to the browser at once, at the cost of reading and scoring that one
 * document.
 */
export const CompleteReadsAtBodyEnd = Schema.Struct({ at: Schema.Literal("bodyEnd"), level: BodyEndLevel })
export type CompleteReadsAtBodyEnd = typeof CompleteReadsAtBodyEnd.Type

/**
 * The setting of `completeReadsInAuto` that decides at the body's end of a
 * page's main document at `level`, as `CompleteReadsAtBodyEnd` does, and
 * then once more, at a second look about 500 ms after it, at a page not
 * returned there (`returnsAtSecondLookAt`): from the page's requests, its
 * metrics and layout size at 100, 250 and 500 ms, its load events by then
 * and one read of its HTML at 500 ms, its served document's read is
 * returned when the second look's score reaches the level's threshold. The
 * browser's DOM is read once, with no layout snapshot, and nothing of the
 * page is read after the second look, nor sent to the browser after the body
 * end once the page has been returned there, but the enabling of the page's
 * metrics as the body ends, which count from it.
 *
 * At `strict`, which no second look keeps its share at without a Site's
 * memory, the setting is valid only with `FetcherOptions.earlyReadMemory`
 * (`secondLookRefusal`): a page whose Site's earlier pages taught how their
 * early reads held is decided by the memory models at both moments, and any
 * other page as `{ at: "bodyEnd", level: "strict" }` decides it, with no
 * second look.
 */
export const CompleteReadsWithSecondLook = Schema.Struct({
  at: Schema.Literal("bodyEndAndHalfSecond"),
  level: BodyEndLevel
})
export type CompleteReadsWithSecondLook = typeof CompleteReadsWithSecondLook.Type

/**
 * The settings of `completeReadsInAuto`: off or on, at every moment, as
 * booleans, at the body's end alone, at a level (`CompleteReadsAtBodyEnd`),
 * or at the body's end and a second look, at a level
 * (`CompleteReadsWithSecondLook`).
 */
export const CompleteReadsInAuto = Schema.Union([Schema.Boolean, CompleteReadsAtBodyEnd, CompleteReadsWithSecondLook])
export type CompleteReadsInAuto = typeof CompleteReadsInAuto.Type

/**
 * Why `setting` cannot be used with memory on or off (`earlyReadMemory`), or
 * none when it can: a second look at `strict` decides only with a Site's
 * memory (`CompleteReadsWithSecondLook`).
 */
export const secondLookRefusal = (setting: CompleteReadsInAuto, earlyReadMemory: boolean): string | undefined =>
  typeof setting === "object" && setting.at === "bodyEndAndHalfSecond" && setting.level === "strict" &&
    !earlyReadMemory
    ? "a second look at the level strict decides only with earlyReadMemory"
    : undefined

/**
 * `completeReadsInAuto` cannot be used: it is neither a boolean nor a
 * setting of a known moment at a known level, or one that needs memory
 * without it (`secondLookRefusal`); or its switch of memory,
 * `earlyReadMemory`, is not a boolean.
 */
export class InvalidCompleteReadsInAuto
  extends Schema.TaggedError<InvalidCompleteReadsInAuto>()("InvalidCompleteReadsInAuto", {
    reason: Schema.String
  })
{}

/** How to build the Fetcher. */
export interface FetcherOptions {
  /**
   * The rates that price each result, as `Cost.priced` applies them; none
   * unless given, and then no result has a price.
   */
  readonly rates?: Cost.Rates
  /**
   * The longest body, in bytes, a Fetch reads of one response, once the
   * browser has undone its content encoding: `defaultMaxBodyMiB` MiB unless
   * given, and at most that (`MaxBodyBytes`); the Fetcher refuses another with
   * `InvalidMaxBodyBytes` as it is made. Every body the Engine reads is
   * held in its memory whole, so this bounds what one response can make it
   * take.
   */
  readonly maxBodyBytes?: number
  /**
   * Whether a Fetch in `auto` may return its page before the browser's read
   * of it, in its `headless` attempt, on a direct Route: as soon as the body
   * of the page's main document has arrived, read as `http` Mode reads a
   * body, or at the reads of the page's DOM about 1,000 and 2,000 ms after
   * that, each read as `http` Mode reads a body too. A read is returned only
   * when it is judged `ok` and `completeReadScore` is confident enough that
   * it holds the page, its Markdown and text ending with the drawn text its
   * main content left out. The browser's navigation is the same one, which
   * goes on to the browser's read of the page otherwise, or when the
   * browser's read ends first (`readsCompleteAtBodyEnd` says which requests
   * may take it). A read of the main document is returned as `http` Mode
   * reads one, none of its scripts having run, and its `meta.mode` is `http`;
   * a read of the DOM, which the page's scripts built, is returned in the
   * attempt's Mode, `headless`, its `rawHtml` the DOM's HTML at that read.
   * As `CompleteReadsAtBodyEnd`, a read is returned only at the body's end,
   * and nothing of the page is read or scored after it. As
   * `CompleteReadsWithSecondLook`, the main document's read is returned at
   * the body's end or at a second look about 500 ms after it, and nothing of
   * the page is read or scored after that.
   * Off unless given, and with no score, nothing is returned early.
   */
  readonly completeReadsInAuto?: CompleteReadsInAuto
  /**
   * The score `completeReadsInAuto` decides by (`CompleteReadScore`), as
   * `readScore` or `checkScore` has checked it (`CheckedScore`): the Engine
   * gives its own.
   */
  readonly completeReadScore?: CheckedScore
  /**
   * Whether the early answers of `completeReadsInAuto`, set at the body's end
   * (`CompleteReadsAtBodyEnd`) or with a second look
   * (`CompleteReadsWithSecondLook`), learn from each Site's earlier pages:
   * for each attempt whose main document's read was scored, its Site's
   * Playbook learns how much of the browser's read of that same document,
   * judged `ok`, the scored read held (`Playbooks.recordEarlyRead`), set
   * against the Markdown of the browser's read, rendered apart from the
   * result, whatever the request's Formats, once the Fetch has returned, so
   * that a Fetch takes no longer with it than without, and with no region
   * around the page's heading, as the early read has none; or only that a
   * page was scored, for one
   * returned early, one whose browser read was not judged `ok`, failed or
   * was cut off, or whose result failed to render, one a retry follows, or
   * one whose page went on to another document. A page is decided by the
   * Site's memory as its Playbook holds
   * it when the page's document has been read. Off unless given, and with
   * `completeReadsInAuto` `true` or off, nothing is learned.
   */
  readonly earlyReadMemory?: boolean
  /**
   * The longest answer of a layout snapshot on the complete reads' schedule
   * it reads, in bytes: `maxSnapshotAnswerBytes`, 256 MiB, unless given,
   * which the Engine leaves it at. One longer gives no read at that moment.
   */
  readonly maxSnapshotAnswerBytes?: Connection.MessageBytes
}

/**
 * A read of a Fetch's page made apart from its latest (`KeepRead.apart`):
 * what it gave, with its parse held in a scope of its own until `kept`
 * makes it the latest read, as `keep` would have, or `released` lets it go.
 */
interface ReadApart<A> {
  readonly value: A
  readonly kept: Effect.Effect<void>
  readonly released: Effect.Effect<void>
}

/**
 * Keeps the parse of the latest read of a Fetch's page, for its render, in a
 * scope of its own within `scope`, the Fetch's, and lets each earlier read's
 * go once a later read succeeds: a page an attempt reads again, after a block
 * replaced itself, after its actions ran or after a wait condition held, and
 * the page of an attempt before a retry, which stays the Fetch's result when
 * the retry never begins. The latest read's parse goes with `scope`.
 *
 * Its `apart` reads beside the latest read without letting it go, as a read
 * of the page's main document at its body's end does while the browser reads
 * the page, and gives that read's parse to be kept or let go once the attempt
 * knows which of the two it returns.
 */
const latestReadIn = (scope: Scope.Scope) => {
  let latest: Scope.Closeable | undefined
  const makeLatest = (own: Scope.Closeable) =>
    Effect.suspend(() => {
      const earlier = latest
      latest = own
      return earlier === undefined ? Effect.void : Scope.close(earlier, Exit.void)
    })
  const apart = <A, E>(read: Effect.Effect<A, E, Scope.Scope>): Effect.Effect<ReadApart<A>, E> =>
    Effect.gen(function*() {
      const own = yield* Scope.fork(scope)
      const value = yield* read.pipe(Scope.provide(own), Effect.onError(() => Scope.close(own, Exit.void)))
      return { value, kept: makeLatest(own), released: Scope.close(own, Exit.void) }
    })
  const keep = <A, E>(read: Effect.Effect<A, E, Scope.Scope>): Effect.Effect<A, E> =>
    Effect.flatMap(apart(read), ({ kept, value }) => Effect.as(kept, value))
  return Object.assign(keep, { apart })
}

/** How an attempt keeps its reads of its page (`latestReadIn`). */
type KeepRead = ReturnType<typeof latestReadIn>

/** Told nothing of the documents a wait of the Retry Rules judges (`Seen` in `make`). */
const seenByNone = (): Effect.Effect<void> => Effect.void

/**
 * Builds the Fetcher. Fails with `InvalidMaxBodyBytes` for a longest body it
 * cannot keep, and with `InvalidCompleteReadsInAuto` for a setting of
 * complete reads that is none, or a switch of their memory that is no
 * boolean, before it asks for any service, once, rather than on each Fetch.
 */
export const make = Effect.fn("Fetcher.make")(function*(
  {
    completeReadsInAuto: givenCompleteReads = false,
    completeReadScore,
    earlyReadMemory: givenMemory = false,
    maxBodyBytes: given = defaultMaxBodyMiB * mebibyte,
    maxSnapshotAnswerBytes: maxSnapshotBytes = maxSnapshotAnswerBytes,
    rates = {}
  }: FetcherOptions = {}
) {
  // The most of a snapshot read for what the browser drew: its own bound, or the complete read's, if less.
  const drawnBytes = Connection.MessageBytes.make(Math.min(maxSnapshotBytes, DrawnPage.maxDrawnBytes))
  const maxBodyBytes = yield* Schema.decodeUnknownEffect(MaxBodyBytes)(given).pipe(
    Effect.mapError((error) => new InvalidMaxBodyBytes({ reason: `maxBodyBytes: ${error.message}` }))
  )
  // Checked as the Engine checks them, for a Fetcher built with options read from elsewhere.
  const earlyReadMemory = yield* Schema.decodeUnknownEffect(Schema.Boolean)(givenMemory).pipe(
    Effect.mapError((error) => new InvalidCompleteReadsInAuto({ reason: `earlyReadMemory: ${error.message}` }))
  )
  const completeReadsInAuto = yield* Schema.decodeUnknownEffect(CompleteReadsInAuto, { onExcessProperty: "error" })(
    givenCompleteReads
  ).pipe(
    Effect.mapError((error) => new InvalidCompleteReadsInAuto({ reason: `completeReadsInAuto: ${error.message}` })),
    Effect.flatMap((setting) => {
      const refusal = secondLookRefusal(setting, earlyReadMemory)
      return refusal === undefined
        ? Effect.succeed(setting)
        : Effect.fail(new InvalidCompleteReadsInAuto({ reason: `completeReadsInAuto: ${refusal}` }))
    })
  )
  // The level a read is returned at when the body's end is the first moment decided at, none for every moment, and
  // the level of the second look after it, none without one.
  const bodyEndLevel = typeof completeReadsInAuto === "object" ? completeReadsInAuto.level : undefined
  const secondLookLevel = typeof completeReadsInAuto === "object" && completeReadsInAuto.at === "bodyEndAndHalfSecond"
    ? completeReadsInAuto.level
    : undefined
  // Only the settings at a level learn from a Site's earlier pages: `true`'s moments were measured with no memory.
  const remembers = earlyReadMemory && typeof completeReadsInAuto === "object"
  const pool = yield* SessionPool
  const content = yield* Content.Content
  const guard = yield* Guard
  const politeness = yield* Politeness
  const cache = yield* Cache
  const playbooks = yield* Playbooks
  // Where a request stopped at the end of its time finishes stopping, as its
  // pages and Sessions close, once its caller has been answered: the
  // Fetcher's own scope, so that the Engine waits for them as it stops.
  const stoppedLoads = yield* Effect.scope
  // And its Playbook recordings, which it waits for too.
  const recordings = yield* makeRecordings

  /**
   * Judges a page read in `mode`, at `source.url`, which the site led the
   * Fetch to from `askedFor`, the address it asked for, or none once the
   * caller's own input has begun, from its HTML and, where a browser laid it
   * out, the sizes at which it draws the elements named for a CAPTCHA, of
   * those drawn at least as large as the Verdict reads (`captchasDrawn`), and
   * gives it as inspected, to render from the same parse while the scope
   * stays open. The Verdict reads the page at `judgedAt` when given, the
   * address its document was brought from, where that is not `source.url`,
   * as for a frame's document that renamed itself. `actionsToRun` says the
   * request's actions are still to run on the page (`Verdict.Attempt`'s).
   * The response's media type says whether the document is an HTML page
   * (`Verdict.Attempt`'s `htmlPage`). `scriptsRan` says whether the page's
   * scripts ran where its HTML was taken (`Content.InspectOptions`).
   */
  const inspect = Effect.fn("Fetcher.inspect")(function*(
    source: Content.Source,
    askedFor: string | undefined,
    response: Pick<Protocol.Network.Response, "status" | "headers" | "mimeType">,
    mode: ResolvedMode,
    captchasDrawn: ReadonlyArray<Page.DrawnSize>,
    { actionsToRun = false, judgedAt = source.url, scriptsRan }: {
      readonly actionsToRun?: boolean
      readonly judgedAt?: string
      readonly scriptsRan?: boolean
    } = {}
  ) {
    const refreshHeader = headerOf(response.headers, "refresh")
    const inspected = yield* content.inspect(source, scriptsRan === undefined ? { mode } : { mode, scriptsRan })
    const verdict = Verdict.judge({
      _tag: "Loaded",
      url: judgedAt,
      askedFor,
      htmlPage: htmlTypes.has(response.mimeType),
      status: response.status,
      signals: inspected.signals,
      refreshHeaderAfter: refreshHeader === undefined ? undefined : Content.refreshDelayOf(refreshHeader),
      asksForAuthentication: headerOf(response.headers, "www-authenticate") !== undefined,
      captchasDrawn,
      actionsToRun
    })
    return { verdict, inspected }
  })

  /** The Verdict of a page read in `mode`, whose parse is let go at once. */
  const judge = (
    source: Content.Source,
    askedFor: string | undefined,
    response: Pick<Protocol.Network.Response, "status" | "headers" | "mimeType">,
    mode: ResolvedMode,
    captchasDrawn: ReadonlyArray<Page.DrawnSize>
  ) => Effect.scoped(Effect.map(inspect(source, askedFor, response, mode, captchasDrawn), ({ verdict }) => verdict))

  /**
   * Reads the page's current document and judges it: for a PDF, the HTML
   * made of the text of its body, which `bodies` read as it arrived.
   *
   * A page whose body draws nothing but one frame (`PageSignals.onlyAFrame`)
   * that fills the viewport (`Page.readFillingFrame`) shows its reader the
   * frame's document, so that document is judged and rendered in its place:
   * - at its own address, or, for a frame a script wrote or a `srcdoc`, at
   *   the page's base URL, against which a browser reads its links and its
   *   own `<base>`;
   * - with its own response's status and headers when the page's network
   *   reported them, and the page's otherwise; but with the page's when the
   *   page's status refuses it (`refusedBy`) and the frame's does not, as a
   *   refusal does that shows its notice in a frame;
   * - as asked for at its owner element's `src`, and at the address its
   *   document was brought from, its response's, whatever address it has
   *   given itself since, so that only a frame the site led on from there, by
   *   a redirect or by replacing it, is read as one the site sent its visitor
   *   to (`Verdict.Attempt`'s `askedFor`); a frame with no `src`, or once the
   *   caller's input has begun, as asked for nowhere;
   * - and, when the page's status refuses it and its own document is a
   *   block, as that block, unless the frame's is one too: a page the site
   *   refused stays refused, however long the notice its frame shows, the
   *   frame's document then rendered for the refused page. A page served
   *   otherwise that is a block only by what its frame's fallback says, which
   *   no reader sees, is not kept so.
   *
   * A page that went on to another document while its frame was read is read
   * again, as `Page.readDocument` reads a page that changes: the first time
   * at once, then at the pace of the driver's reads made again
   * (`Page.paceReadAgain`), as often as the page goes on so, with no bound of
   * its own, so that a page that settles is judged on its last document and
   * only the request's time ends one that never does: past `readBy`, the
   * first document it goes on from ends the read with `KeptTakingAway`
   * (`keptTakingAwayBy`), which the Fetch reports as `Timeout`. The page's
   * own document is judged when its frame cannot be read, as when the frame
   * went meanwhile.
   *
   * A document the browser could not load, as when a page replaces itself with
   * an unreachable one, fails with the browser's reason. A read the browser
   * holds past a command's limit is made again (`HeldRead.untilAnswered`),
   * until the request's time ends the Fetch with `Timeout`, as for any page
   * that used up its time.
   */
  const judged = Effect.fn("Fetcher.judged")(
    function*(
      request: FetchRequest,
      {
        actionsToRun: actionsToRunNow,
        bodies,
        contentTurn,
        domReads,
        frameTarget,
        inputBegan,
        page,
        readBy,
        snapshot
      }: OpenedPage,
      keep: KeepRead
    ) {
      // A Content call in the attempt's Content turn, when it has one.
      const inTurn = <A, E, R>(call: Effect.Effect<A, E, R>) =>
        contentTurn === undefined ? call : contentTurn.browser(call)
      // The page read and judged, and read again as often as the page goes on to another document while its frame
      // is read, `readAgain` told of each document it went on from and of everything the driver's reads make again
      // for: one `keptTakingAwayBy` over every try, so that a read that tells it and ends at once, as a frame's read
      // that finds the page gone on does, still ends the whole past `readBy`.
      const reads = (readAgain?: (taken: Page.TakenAway) => Effect.Effect<void>) =>
        Effect.gen(function*() {
          for (let tries = 0;; tries++) {
            yield* Page.paceReadAgain(tries)
            const pageRead = readJudged(page, snapshot, maxHtmlAnswerBytes, readAgain)
            const { drawnSizes, html, navigation } = yield* HeldRead.untilAnswered(
              domReads === undefined ? pageRead : domReads(pageRead)
            )
            const { networkError, response } = navigation
            if (networkError !== undefined) return yield* couldNotLoad(navigation.url, networkError)
            if (response === undefined) {
              return yield* new Internal({
                message: `${
                  UrlNaming.named(request.url)
                } went on to a document without an HTTP response, such as a blank page`
              })
            }
            const pdf = Page.showsPdf(navigation)
            const source = { html: pdf ? yield* pdfHtmlOf(navigation, bodies) : html, url: navigation.url }
            const inputHasBegun = inputBegan?.() === true
            const actionsToRun = actionsToRunNow?.() === true
            // The page's document, or the frame's that fills it, read while the page's parse is kept, which is small
            // when the page draws only a frame; none when the page went on meanwhile, to be read again, as the frame's
            // read told `readAgain`.
            const judgedRead = Effect.gen(function*() {
              const read = yield* inTurn(inspect(
                source,
                askedForAPage(response.mimeType, inputHasBegun ? undefined : request.url),
                response,
                "headless",
                drawnSizes,
                { actionsToRun }
              ))
              // The response of the document judged, and the HTML it was judged from, which a frame that fills the
              // page replaces with its own below.
              const ofThePage = { ...read, shownResponse: response, source }
              if (pdf || !read.inspected.signals.onlyAFrame) return ofThePage
              const frameRead = Page.readFillingFrame(page, snapshot, navigation, frameTarget, {
                maxHtmlBytes: maxHtmlAnswerBytes,
                ...(readAgain === undefined ? {} : { readAgain })
              })
              const found = yield* HeldRead.untilAnswered(domReads === undefined ? frameRead : domReads(frameRead))
              if (found._tag === "MovedOn") return undefined
              if (found._tag === "None") return ofThePage
              const { frame } = found
              // Its links read as the browser reads them: against its own address, or, for one a script wrote or a
              // `srcdoc`, against the page's base, with its own `<base>` read against that as Content reads it.
              const shownAt = webUrlOf(frame.url)
              const shown = { html: frame.html, url: shownAt ?? webUrlOf(frame.parentBaseUrl ?? "") ?? navigation.url }
              const framesOwn = frame.response ?? response
              const judgedBy = refusedBy(response.status) && !refusedBy(framesOwn.status)
                ? response
                : framesOwn
              const framed = yield* inTurn(inspect(
                shown,
                inputHasBegun ? undefined : frame.requested,
                judgedBy,
                "headless",
                drawnSizes,
                {
                  actionsToRun,
                  // Where its document was brought from, whatever address it has given itself since.
                  judgedAt: shownAt === undefined ? shown.url : webUrlOf(frame.response?.url ?? "") ?? shownAt
                }
              ))
              // A page the site refused with its status stays a block though its frame, which shows the refusal, is no
              // block by itself. Not a page that is a block by what its fallback alone says, which no reader sees.
              const refused = refusedBy(response.status) && isBlock(read.verdict)
              const ofTheFrame = {
                ...framed,
                shownResponse: framesOwn,
                source: shown,
                frame: { frameId: frame.frameId, loaderId: frame.loaderId }
              }
              return refused && !isBlock(framed.verdict) ? { ...ofTheFrame, verdict: read.verdict } : ofTheFrame
            })
            const judgedNow = yield* keep(judgedRead)
            if (judgedNow !== undefined) {
              return { navigation, response, pdf, drawnSizes, frame: undefined, ...judgedNow }
            }
          }
        })
      return yield* readBy === undefined ? reads() : keptTakingAwayBy(reads, readBy, request.url)
    }
  )

  /** A document an attempt read and judged. */
  type Read = Effect.Success<ReturnType<typeof judged>>

  /**
   * Told of each document a wait of the Retry Rules judges, as soon as it is
   * judged, so that a caller tracking the page, as a Screenshot's capture
   * does, holds the latest Verdict should the page fail during the wait.
   */
  type Seen = (read: Read) => Effect.Effect<void>

  /**
   * How a wait of the Retry Rules ended: `cleared`, on a document that is no
   * block, or, for a wait on an `empty` page, one that is no longer `empty`;
   * `expired`, on a block, or a page still `empty`, when its time ran out or
   * the page stopped replacing itself; `error-page`, on Chrome's own error page, which a
   * document it brought failed to, and which runs nothing that could clear;
   * and, so that no wait that began goes unrecorded, `failed`, when judging a
   * document it brought failed the attempt, or `interrupted`, when the Fetch
   * was stopped during it.
   */
  type WaitOutcome = "cleared" | "expired" | "error-page" | "failed" | "interrupted"

  /**
   * Runs `waitFor`, a wait of the Retry Rules on `read`, and records it in
   * the Engine's log, beside the line for the action the rules take next, so
   * that what `waitMs` and `drawnCaptchaWaitMs` cost and save can be read
   * from a Fetch as it ran: the Verdict that began it, whether that page
   * drew a CAPTCHA a person must solve (`Verdict.drawsACaptcha`), which
   * decides which of the two it lasts, how it ended (`WaitOutcome`): on a
   * document `unchanged` holds for, `expired`, and on any other, `cleared`;
   * and how long it took. Its start is logged too, with the same Verdict and
   * CAPTCHA, so that a wait whose process ends during it, which records no
   * end, still counts; the two are recorded as one, so that a wait stopped as
   * it starts records both. The lines are at the `info` level, which the
   * command line shows with `--log-level info`. `drawnExpired` runs once a
   * wait on a page that drew a CAPTCHA has ended `expired`.
   */
  const recordedWait = Effect.fn("Fetcher.recordedWait")(
    function*<E, R>(
      read: Read,
      waitFor: Effect.Effect<Read, E, R>,
      unchanged: (read: Read) => boolean,
      drawnExpired: Effect.Effect<void> = Effect.void
    ) {
      const took = yield* Stopwatch.start
      const began = { verdict: read.verdict, drawn: Verdict.drawsACaptcha(read.drawnSizes) }
      return yield* recorded(
        logRecord("The Retry Rules' wait began", began),
        waitFor,
        (exit) =>
          Effect.gen(function*() {
            const outcome: WaitOutcome = Exit.isSuccess(exit)
              ? (exit.value.navigation.errorPage ? "error-page" : unchanged(exit.value) ? "expired" : "cleared")
              : Exit.hasInterrupts(exit)
              ? "interrupted"
              : "failed"
            yield* logRecord("The Retry Rules' wait ended", { ...began, outcome, waitedMs: Math.round(yield* took) })
            if (began.drawn && outcome === "expired") yield* drawnExpired
          })
      )
    }
  )

  /**
   * The Retry Rules' wait on `read`, a document the Verdict read as a block:
   * each document the page replaces itself with is judged, until one is no
   * block, or is Chrome's own error page, which runs nothing of the site's,
   * or until `waitEnds`, when the page is judged as it is then, so that a
   * check that passed in place, with no document of its own, is seen. A
   * reading that is no block of a document still loading is given its time to
   * settle (`settledUnlessBlock`), within what `settleBounds` gives when it
   * begins. Each read of the page, which the browser can hold, as while the
   * page goes on to a document that answers late or never, ends by `holdBy`,
   * the wait otherwise ending with the last judgement that ended. `seen` is
   * told of each document the wait judges. Gives the document it ended on,
   * recorded as `recordedWait` says, with `drawnExpired`.
   */
  const waitForCheck = Effect.fnUntraced(
    function*(
      request: FetchRequest,
      opened: OpenedPage,
      keep: KeepRead,
      read: Read,
      waitEnds: Monotonic.Moment,
      settleBounds: Effect.Effect<SettleBounds>,
      holdBy: Monotonic.Moment,
      seen: Seen,
      drawnExpired: Effect.Effect<void>
    ) {
      // A document judged now, its read ending by `by`, and given its time to settle should it be no block and still
      // loading, told to `seen`; none when the read did not end by then, as one the browser held.
      const judgedBy = (by: Monotonic.Moment) =>
        Effect.gen(function*() {
          const judgedRead = yield* judged(request, opened, keep).pipe(
            Effect.timeoutOption(Duration.millis(Math.max(0, by - (yield* Monotonic.now))))
          )
          if (Option.isNone(judgedRead)) return Option.none<Read>()
          const settledRead = yield* settledUnlessBlock(
            Effect.suspend(() => judged(request, opened, keep)),
            opened.snapshot,
            judgedRead.value,
            Effect.succeed(yield* settleBounds)
          )
          yield* seen(settledRead)
          return Option.some(settledRead)
        })
      // Each document the page replaces itself with, judged, until the loop's end.
      const waitFor = Effect.gen(function*() {
        let current = read
        while (
          isBlock(current.verdict) && !current.navigation.errorPage && (yield* Monotonic.now) < waitEnds
        ) {
          // A block judged before its document had loaded and its network gone quiet, as one that drew a CAPTCHA
          // as it loaded, is judged again once it has: its check may have passed in place meanwhile, as the page
          // went on loading.
          const settled = isSettledRead(current)
          // Each read of the page ends by `holdBy`, though the browser holds it, as while the page goes on to a
          // document that never answers; the wait then ends with the last judgement that ended.
          const reached = yield* awaitOwnNavigation(
            opened.snapshot,
            settled ? current.navigation.loaderId : undefined,
            "networkQuiet",
            waitEnds,
            true
          ).pipe(Effect.timeoutOption(Duration.millis(Math.max(0, holdBy - (yield* Monotonic.now)))))
          if (Option.isNone(reached)) return current
          if (settled && reached.value.loaderId === current.navigation.loaderId) break
          const next = yield* judgedBy(holdBy)
          if (Option.isNone(next)) break
          current = next.value
        }
        // At the wait's end, the page as it is then, whether or not it has settled: a check that passed in place,
        // with no document of its own, shows only here. Its read, too, ends by `holdBy`.
        if (isBlock(current.verdict) && !current.navigation.errorPage) {
          const last = yield* judgedBy(holdBy)
          if (Option.isSome(last)) current = last.value
        }
        return current
      })
      return yield* recordedWait(read, waitFor, (current) => isBlock(current.verdict), drawnExpired)
    }
  )

  /**
   * The Retry Rules' wait on `read`, a page the Verdict read as `empty`, in a
   * browser Mode: a page's scripts can fill it after the attempt first
   * judged it, with no navigation to wait for, so the page is read and
   * judged again every `contentCheckMs`, until it is no longer `empty`, as
   * soon as it has words, or is no HTML page, or Chrome's own error page,
   * neither of which a script of the site's fills (`fillsItself`), or until
   * `waitEnds`. Each read is bounded by what is left of the wait, so that a
   * page whose renderer is busy, and answers none, holds the Fetch no longer
   * than the wait: one not done by `waitEnds` is given up, and the wait ends
   * on the last document judged. Gives the document it ended on, recorded as
   * `recordedWait` says, with the Verdict `empty`.
   */
  const waitForContent = Effect.fn("Fetcher.waitForContent")(
    function*(
      request: FetchRequest,
      opened: OpenedPage,
      keep: KeepRead,
      read: Read,
      waitEnds: Monotonic.Moment,
      seen: Seen
    ) {
      const waitFor = Effect.gen(function*() {
        let current = read
        while (current.verdict === "empty" && fillsItself(current.response) && !current.navigation.errorPage) {
          const left = waitEnds - (yield* Monotonic.now)
          if (left <= 0) break
          yield* Effect.sleep(Duration.millis(Math.min(contentCheckMs, left)))
          const next = yield* judged(request, opened, keep).pipe(
            Effect.timeoutOption(Duration.millis(Math.max(0, waitEnds - (yield* Monotonic.now))))
          )
          if (Option.isNone(next)) break
          current = next.value
          yield* seen(current)
        }
        return current
      })
      return yield* recordedWait(read, waitFor, (current) => current.verdict === "empty")
    }
  )

  /**
   * Runs the request's actions on a document that is no block, at most once
   * an attempt, and gives the document they leave, judged; or gives the
   * document as it is.
   */
  type Act<E> = (page: Read, clearedAfterMs: number | undefined) => Effect.Effect<Read, E>

  /**
   * What every document an attempt goes on with takes once it is judged, in
   * this order: how long a block before it took to clear, read from
   * `blockedFor` when it is no block, before any wait of the caller's; then
   * `act`, the request's actions, which run once an attempt and give the
   * document they leave; then, when that is no block and no PDF, the
   * request's wait condition (`ready`), until `deadline`, failing with
   * `NotReady` when it does not hold by then, and a read and judgement of
   * the document again once it holds, since the page may have changed or
   * gone on to another document meanwhile. A block is returned as it is.
   */
  const readyToRead = Effect.fn("Fetcher.readyToRead")(function*<E>(
    request: FetchRequest,
    opened: OpenedPage,
    keep: KeepRead,
    read: Read,
    ready: WaitCondition.Watched | undefined,
    deadline: Monotonic.Moment,
    blockedFor: Stopwatch.Elapsed | undefined,
    act: Act<E>
  ) {
    if (isBlock(read.verdict)) return { read, clearedAfterMs: undefined }
    const clearedAfterMs = blockedFor === undefined ? undefined : yield* blockedFor
    const acted = yield* act(read, clearedAfterMs)
    // A PDF's text is in its body, read as it arrived, never in the page, so it waits for nothing.
    if (ready === undefined || isBlock(acted.verdict) || acted.pdf) return { read: acted, clearedAfterMs }
    // A crashed renderer answers none of the condition's checks: the
    // attempt's race with the browser's failure (`browserLost`) ends the
    // wait then, as every other wait of the attempt.
    if (!(yield* ready.until(deadline))) {
      const taken = ready.taken()
      return yield* new NotReady({
        url: acted.navigation.url,
        condition: ready.description,
        ...(taken === undefined ? {} : { taken })
      })
    }
    // The page may have changed, or gone on to another document, while it was waited for.
    return { read: yield* judged(request, opened, keep), clearedAfterMs }
  })

  /**
   * Captures the Screenshot the request asks of the page `read` gave. The
   * browser never answers a capture whose page goes on to another document
   * while it draws, so the capture is then given up, and the new document is
   * waited for until `deadline`, judged, taken on as `readyToRead` takes it,
   * and captured, up to three captures in all. `clearedAfterMs` is how long
   * the block `blockedFor` times took to clear, before any wait of the
   * caller's, read from the first such document that is no block. No
   * Screenshot when the request asks for none, or the page is a block and
   * the request does not ask for the page the site refused (`blockedPage`).
   * Each capture is bounded by the request's own time, which bounds the
   * Fetch.
   *
   * With `blockedPage`, a block's image is part of the page the site refused,
   * which is asked for beside the error, and a page known to be refused stays
   * refused whatever its drawing does. So this one place keeps the latest
   * document judged, as soon as it is judged; and whenever that document is
   * a block, any failure while it is drawn, its document's checks, the wait
   * for a document that replaces it and that document's reading included,
   * and the end of the time the request keeps for drawing
   * (`Screenshot.timeKept`), each leave that block without a Screenshot,
   * logged, so that a Fetch that ends with it is still `Blocked` in its time.
   * That time ends past the page's deadline, or sooner, past the moment a
   * capture of a block begins, so that a block whose capture is never
   * answered, or whose replacement never comes, holds the Fetch no longer
   * than the time kept, however early the block came; the waits of a page
   * that is no block, as for a check it goes on to, keep the page's time.
   * A replacement that has not loaded by the page's deadline leaves the
   * block too, and so does one that is no block when the captures are
   * spent: it was never drawn, so the Fetch ends with the refusal it
   * replaced, as without `blockedPage`. A document that is no block is
   * drawn, and fails, as its own.
   */
  const withScreenshot = Effect.fn("Fetcher.withScreenshot")(function*<E, W>(
    request: FetchRequest,
    opened: OpenedPage,
    keep: KeepRead,
    read: Read,
    ready: WaitCondition.Watched | undefined,
    deadline: Monotonic.Moment,
    blockedFor: Stopwatch.Elapsed | undefined,
    act: Act<E>,
    retryWaits: (
      read: Read,
      blockedFor: Stopwatch.Elapsed | undefined,
      seen: Seen
    ) => Effect.Effect<{ readonly read: Read; readonly clearedBy: Stopwatch.Elapsed | undefined }, W>,
    pageFailed: PageFailed,
    refused: (refusal: Refusal | undefined) => Effect.Effect<void>,
    refusedAtLimit: AttemptPlan["refusedAtLimit"],
    over: AttemptPlan["over"]
  ) {
    const asked = request.screenshot
    const { page, snapshot } = opened
    // The refusal of an image that came too long, with the page's revision
    // as the read that judged its document had it. The page's failure and
    // the Fetch's time read it
    // (`failedOrRefused`, `refusedAtLimit`) only while the page is still at
    // that revision, as its events tell at that moment.
    const tooLong = screenshotRefusal(snapshot.revision, over)
    const failed = failedOrRefused(pageFailed, tooLong.now)
    yield* refusedAtLimit(tooLong.now)
    // The latest document judged, which a failure or the cutoff leaves the page with when it is a block.
    let shown = read
    let clearedAfterMs: number | undefined

    const asBlocked = (reason: string) =>
      Effect.map(notDrawn(reason), () => ({ read: shown, screenshot: undefined, clearedAfterMs }))
    // Tells the Fetch whether the latest document judged is refused, so that
    // it settles on that refusal while the page is drawn.
    const judgedNow = (judgedRead: Read) => {
      const { verdict } = judgedRead
      return refused(
        isBlock(verdict) ? { url: judgedRead.navigation.url, status: judgedRead.response.status, verdict } : undefined
      )
    }
    // When the time kept for drawing a block ends: past the page's deadline,
    // or, once a capture begins on a block before it, past that beginning.
    let drawnBy = Monotonic.after(deadline, Screenshot.timeKept(request))
    // Whether the page is now a refusal asked for whose time for drawing has
    // ended, which is then left as it is at once, with no wait for the cutoff.
    const pastItsTime = Effect.map(
      Monotonic.now,
      (now) => request.blockedPage && isBlock(shown.verdict) && now >= drawnBy
    )
    const captures = Effect.gen(function*() {
      yield* judgedNow(shown)
      for (let capture = 0; capture < 3; capture++) {
        if (asked === undefined || (isBlock(shown.verdict) && !request.blockedPage)) {
          return { read: shown, screenshot: undefined, clearedAfterMs }
        }
        if (yield* pastItsTime) return yield* asBlocked("it was judged after the time kept for drawing it")
        if (isBlock(shown.verdict)) {
          drawnBy = Monotonic.at(Math.min(drawnBy, Monotonic.after(yield* Monotonic.now, Screenshot.timeKept(request))))
        }
        const { loaderId } = shown.navigation
        // An image too long of a page that is no block refuses the Fetch, should its time end, or the page fail,
        // while the document drawn is checked.
        // Tied to the revision of the read that judged this document, so that a commit since it, before the
        // capture began included, counts as the page having left it.
        const at = shown.navigation.revision
        const screenshot = yield* captureOfJudged(
          Screenshot.capture(page, asked, Duration.millis(request.timeoutMs)),
          shown.navigation,
          snapshot,
          (_tooLong, judgedAt) => {
            if (!isBlock(shown.verdict)) tooLong.keep(screenshotTooLong(request.url), judgedAt)
          }
        )
        // The image is the document judged only while the page is still at that read's revision, as the page's
        // events tell, though it came back to the same loader since.
        if (screenshot !== undefined && (yield* snapshot()).loaderId === loaderId && snapshot.revision() === at) {
          return { read: shown, screenshot, clearedAfterMs }
        }
        // The last capture given up: only a refused page asked for waits for,
        // and judges, the document that replaced it, which is the page's. An
        // ordinary page ends as it would without `blockedPage`, at once.
        if (capture === 2 && !(request.blockedPage && isBlock(shown.verdict))) break
        // The Screenshot's step leaves a read the browser holds past a
        // command's limit to fail, rather than making it again.
        const reached = yield* awaitOwnNavigation(snapshot, loaderId, "networkQuiet", deadline, false, at)
        // A replacement takes over from a refusal only when it had loaded
        // before it was read, and the document read is that one.
        if (!reached.loaded && isBlock(shown.verdict)) {
          return yield* asBlocked("the document that replaced it did not load in time")
        }
        const replacement = yield* judged(request, opened, keep)
        if (
          isBlock(shown.verdict) &&
          (!replacement.navigation.loaded || replacement.navigation.loaderId !== reached.loaderId)
        ) {
          return yield* asBlocked("the document that replaced it did not load in time")
        }
        // The captures spent, a refusal stays the page's when what replaced it is no block, which was never drawn.
        if (capture === 2 && !isBlock(replacement.verdict)) {
          return yield* asBlocked("the document that replaced it came after the last capture")
        }
        shown = replacement
        yield* judgedNow(shown)
        if (yield* pastItsTime) return yield* asBlocked("it was judged after the time kept for drawing it")
        if (capture === 2) break
        // The document that replaced the page takes the rules' waits as the attempt's first document does, as
        // far as the attempt has not yet taken them: a page its scripts have yet to fill, and a check it shows.
        // Each document a wait judges is the page's at once, so that a failure during a later wait leaves the
        // page as last judged, a refusal among them.
        const waited = yield* retryWaits(shown, blockedFor, (judgedRead) =>
          Effect.suspend(() => {
            shown = judgedRead
            return judgedNow(shown)
          }))
        shown = waited.read
        yield* judgedNow(shown)
        if (yield* pastItsTime) return yield* asBlocked("it was judged after the time kept for drawing it")
        const taken = yield* readyToRead(request, opened, keep, shown, ready, deadline, waited.clearedBy, act)
        shown = taken.read
        yield* judgedNow(shown)
        if (yield* pastItsTime) return yield* asBlocked("it was judged after the time kept for drawing it")
        // The first document that cleared the block times its clearance; a later one would count the caller's wait.
        clearedAfterMs ??= taken.clearedAfterMs
      }
      if (isBlock(shown.verdict)) return yield* asBlocked("the document kept changing while it was drawn")
      return yield* screenshotRefused(request.url, asked?.area ?? "viewport")
    })
    if (asked === undefined || !request.blockedPage) return yield* Effect.raceFirst(captures, failed)
    // Once the time kept for drawing has ended, the page is left as it is
    // whenever its latest document judged is a block; while it is none, its
    // drawing goes on, bounded by the request's own time. That time can end
    // sooner once a block's capture begins, so it is read as it goes.
    const cutoff = Effect.gen(function*() {
      while (!(yield* pastItsTime)) yield* Effect.sleep("100 millis")
      return yield* asBlocked("it was not drawn by the end of the time kept for it")
    })
    // The captures race the page's failure here (`pageFailed`), the
    // Session's set-up or the browser's, so that it is caught as any other
    // failure while a refusal is drawn; a defect too. The
    // request's time ending the drawing of a refusal, which the Fetch has
    // settled on, is logged as the other reasons are.
    return yield* Effect.raceFirst(
      Effect.raceFirst(captures, failed).pipe(
        Effect.catch((error) =>
          isBlock(shown.verdict)
            ? asBlocked(`it failed while it was drawn: ${tagOf(error)}`)
            : Effect.fail(error)
        ),
        Effect.catchDefect((defect) =>
          isBlock(shown.verdict) ? asBlocked("it failed while it was drawn: an unexpected failure") : Effect.die(defect)
        )
      ),
      cutoff
    ).pipe(
      // As the Formats' render: the request's time, or a cancelled Fetch.
      Effect.onInterrupt(() =>
        isBlock(shown.verdict) ? Effect.asVoid(notDrawn("the Fetch was interrupted while it was drawn")) : Effect.void
      )
    )
  })

  /**
   * The HTML made of the text of the PDF a document loaded, from the body
   * `bodies` read as it arrived. Every PDF Chrome shows has a body read, as
   * its headers leave it to be one (`Content.mayBePdf`), so a PDF without one
   * is the Engine's failure.
   */
  const pdfHtmlOf = Effect.fn("Fetcher.pdfHtmlOf")(
    function*(
      document: { readonly url: string; readonly loaderId: Protocol.Network.LoaderId },
      bodies: Page.DocumentBodies
    ) {
      const response = bodies.of(document.loaderId)
      if (Option.isNone(response)) {
        return yield* new Internal({ message: `The body of the PDF ${UrlNaming.named(document.url)} was not read` })
      }
      return yield* content.readPdf(response.value.body)
    }
  )

  /**
   * Runs `request`'s attempts under its Retry Rules, with each page's turn
   * among its Site's requests, by what `load` does with them in each Mode of
   * `modes`, and returns how the last attempt ended, in which Session and
   * Mode, and how many attempts were made.
   *
   * The first attempt runs in a Fresh Session, in the first Mode of `modes`.
   * After an attempt whose Verdict is not `ok`, the rules' next action for it
   * that can run (see `NextAction.next`) begins another attempt, while the
   * page has time left: `new-session` and `new-exit` in a new Fresh Session,
   * and `escalate` in the next Mode of `modes`, in the same Session unless the
   * page was a block, when a new Session meets the site instead of the one it
   * refused, or the next Mode is `headed`, whose Sessions are the headed
   * browser's, or, in Xrio Browser, the browser did not confirm in time that
   * a held attempt's Session acts on Early Hints again. One that cannot
   * begin, with no turn or no time for its page, or with a Session that
   * cannot be prepared in that time, as when the browser fails to launch,
   * leaves the attempt before it as the last; an attempt whose request's
   * input has begun (`plan`'s `inputBegins`) is the last, whatever it ends
   * with. A last attempt that the site had not answered when its time ran
   * out (`siteAnswer` says `unanswered`, which its `NoAnswer` fixed then,
   * whatever `plan`'s `responseCame` tells after) gives way to the latest
   * attempt the site answered with a response (`answered`, as read at its
   * end), when that one read the page as a block: the request ends with that
   * block, since the time cut the retries after it off before they learned
   * anything of the page.
   * An attempt that tells nothing of the page (`unknown`, with no response),
   * as one the browser failed, comes between them without changing that.
   * What an attempt's end tells of the site's answer is read once, as the
   * end is known and before its page closes, so that a response the browser
   * reports while the page closes does not count. The attempts are then
   * counted to the last that began, as the `meta` of an error counts them.
   * After an attempt the browser failed (`browserFailureOfExit`), a new
   * Session takes the next, whatever the rules say. So it does after an
   * attempt whose browser closed its connection while the attempt's Session
   * was being prepared on it, as a browser that exits soon after its launch
   * does: the Session Pool replaces that browser, and the next attempt's
   * Session is prepared on the new one. A browser that could not be started
   * at all (`BrowserNotStarted`) is not tried again. When the browser's
   * connection closes, or no browser can be started, before an attempt's
   * page is asked for, right after the browser was lost before the page of
   * the attempt before, the request fails at once with `Internal`, since the
   * browser could not be kept running. `plan` tells `load` how
   * the rules shape the attempt: when its `wait` ends, how long its page
   * may take to answer, and where it arrives from (`arrivalOf`). Each Fresh
   * Session's Exit IP check gets at most `checkShare` of the request's time
   * left. Each attempt's page, its Session's preparation and its turn are
   * held to `deadline`, the page's. The first attempt, in `http` Mode, takes the Session `lent`, when
   * given, in place of a Fresh Session, and leaves it open for its lender
   * (`LentSessionOptions`). `progress` holds what each
   * Session uses from when it begins preparing, and each attempt as it
   * begins, so that the Fetch's cost and the `meta` of an error it ends with
   * can be read whatever it ends with, the end of its time included.
   *
   * Each attempt's page lives in a scope of its own inside its Session's,
   * forked once the Session is ready, and its turn in a scope beside them.
   * An attempt closes its page, then its Session unless an escalation keeps
   * it, then its turn, so that the turn keeps its place in flight until
   * neither sends anything more; the request's scope, closing, closes the
   * last attempt's in the same order.
   */
  const underRetryRules = Effect.fn("Fetcher.underRetryRules")(
    function*<A extends { readonly verdict: VerdictName }, E>(
      request: FetchRequest,
      startedAt: Monotonic.Moment,
      deadline: Monotonic.Moment,
      modes: ModeLadder,
      load: (
        mode: ResolvedMode
      ) => (session: Session, turn: Turn, plan: AttemptPlan) => Effect.Effect<A, E, Scope.Scope>,
      retryVerdict: (exit: Exit.Exit<A, NoInfer<E>>) => VerdictName | undefined,
      browserFailureOfExit: (exit: Exit.Exit<A, NoInfer<E>>) => string | undefined,
      siteAnswer: (exit: Exit.Exit<A, NoInfer<E>>) => SiteAnswer,
      limit: TimeLimit.TimeLimit,
      progress: Progress,
      lent?: LentSession
    ) {
      const scope = yield* Scope.Scope
      const rules = request.retryRules
      // The operation's own time limit, read on its monotonic stopwatch, for a stop's time: an attempt stopped
      // when that limit runs out is timed to the moment it ran out, not to when its cleanup after was done.
      const retried: Array<Retried> = []
      // The attempt whose page was last asked for, until its end is logged: one the request is stopped during,
      // at any point after it began, is logged as stopped as the request's scope closes, so that an attempt that
      // began always has an end.
      let live:
        | {
          readonly attempt: number
          readonly mode: ResolvedMode
          readonly took: Stopwatch.Elapsed
          ended: boolean
          stoppedAfterMs?: number
        }
        | undefined
      // The attempt being prepared, until its page is asked for: one the request is stopped during, before its
      // page, is logged as not begun.
      let pending: { readonly attempt: number; readonly mode: ResolvedMode } | undefined
      yield* Scope.addFinalizerExit(scope, (exit) =>
        !Exit.hasInterrupts(exit)
          ? Effect.void
          : pending !== undefined && (live === undefined || live.attempt !== pending.attempt)
          ? logRecord("The request's attempt did not begin", {
            attempt: pending.attempt,
            mode: pending.mode,
            reason: "stopped"
          })
          : live === undefined || live.ended
          ? Effect.void
          : Effect.gen(function*() {
            const stopped = live!
            // Its time when it was stopped, before its page and Session closed, as a finished attempt's is.
            const tookMs = stopped.stoppedAfterMs ?? Math.round(yield* stopped.took)
            yield* logRecord("The request's attempt was stopped", {
              attempt: stopped.attempt,
              mode: stopped.mode,
              tookMs
            })
          }))
      // An attempt's end logged and marked as one step, which a stop cannot split, so that an attempt is never
      // logged as both ended and stopped.
      // The retry line was logged before this measurement, and fails as it did with a logger that fails; the lines
      // this measurement adds are its records, which never do (`logRecord`).
      const logEnded = (message: string, annotations: Record<string, unknown>, existing = false) =>
        together(
          existing
            ? Effect.logInfo(message).pipe(Effect.annotateLogs(annotations))
            : logRecord(message, annotations),
          Effect.sync(() => {
            if (live !== undefined) live.ended = true
          })
        )
      // An attempt logged as not begun, and marked so, as one step, so that the request's finalizer never logs it
      // again.
      const logNotBegun = (annotations: Record<string, unknown>) =>
        together(
          logRecord("The request's attempt did not begin", annotations),
          Effect.sync(() => {
            pending = undefined
          })
        )
      let rung = 0
      // The actions that began the attempts so far in the current Mode.
      const takenInMode = new Set<RetryAction>()
      // The Session an escalation keeps for the next attempt.
      let kept: KeptSession | undefined
      // Whether a wait on a drawn CAPTCHA has expired in an attempt so far, after which no attempt waits on one
      // (`AttemptPlan.drawnWaitExpired`).
      let drawnWaitHasExpired = false
      let before: Omit<Ended<A, E>, "retried"> | undefined
      // The latest attempt the site answered with a response, of those that ended before the current one, and the
      // answer of the attempt before the current one.
      let lastAnswered: Omit<Ended<A, E>, "retried"> | undefined
      let beforeAnswer: SiteAnswer = "unknown"
      // How the request ends once `last` is its last attempt: as `last` ended, unless the site had not answered it
      // when its time ran out and the latest attempt it did answer read the page as a block, which is then the end,
      // with the attempts counted to the last that began (`live`), never one before the block's, which began. A
      // block is the page it is, so its outcome is a success here.
      const endingWith = (last: Omit<Ended<A, E>, "retried">, lastAnswer: SiteAnswer) => {
        const answered = lastAnswered
        if (
          answered === undefined || lastAnswer !== "unanswered" || !Exit.isSuccess(answered.outcome) ||
          !isBlock(answered.outcome.value.verdict)
        ) return Effect.succeed(last)
        const attempts = live?.attempt ?? answered.attempts
        return Effect.logInfo(
          "The last attempt had no answer when its time ran out, so the request ends with the latest attempt the site answered, a block"
        ).pipe(
          Effect.annotateLogs({ attempt: last.attempts, blockedAttempt: answered.attempts }),
          Effect.as({ ...answered, attempts })
        )
      }
      for (let attempts = 1;; attempts++) {
        const mode = modes[rung]!
        const attemptTook = yield* Stopwatch.start
        // When the attempt began, for a stop's time: a request stopped at its own time's end is timed to that
        // end, not to when its page's and Session's teardown after it was done.
        const attemptStartedAfterMs = yield* limit.since
        pending = { attempt: attempts, mode }
        // The attempt's Session once it is ready, for `progress` as its page is asked for.
        let attemptSession: Session | undefined
        // Whether this attempt's page arrived from Google's results, once its Session resolved its arrival.
        let arrivedFromResults = false
        const taken = new Set<RetryAction>()
        // The waits the attempt took: on its page as a block, and on it as empty.
        const waited = new Set<"block" | "empty">()
        const waitTaken: ReadonlySet<RetryAction> = new Set(["wait"])
        let inputBegun = false
        // Whether a response of the site's came for the attempt's page, whatever the attempt then ends with.
        let responseCame = false
        const situation = (pageCanWait: boolean): NextAction.Situation => ({
          pageCanWait,
          direct: pool.direct,
          attemptsLeft: rules.maxAttempts - attempts,
          modeCanEscalate: rung < modes.length - 1,
          mode,
          takenInMode
        })
        // The rules' next action for the page once it has ended as `verdict`.
        const nextAfter = (verdict: VerdictName) => NextAction.next(rules, verdict, taken, situation(false))
        const retryActionCanFollow = (verdict: VerdictName) => nextAfter(verdict) !== undefined
        const plan: AttemptPlan = {
          waitUntil: Effect.fn("Fetcher.waitUntil")(function*(verdict: BlockVerdict | "empty", drawn: boolean) {
            // A wait on the page as a block and one on it as empty are each the attempt's own, so that a blank
            // page that goes on to a check, or a check that goes on to a blank page, gets the wait of each.
            const kind = verdict === "empty" ? "empty" : "block"
            if (NextAction.next(rules, verdict, waited.has(kind) ? waitTaken : taken, situation(true)) !== "wait") {
              return undefined
            }
            waited.add(kind)
            const now = yield* Monotonic.now
            const waitEnds = verdict === "empty" || retryActionCanFollow(verdict)
              ? Monotonic.at(
                Math.min(
                  Monotonic.after(now, drawn ? rules.drawnCaptchaWaitMs ?? drawnCaptchaWaitMsByDefault : rules.waitMs),
                  deadline
                )
              )
              : deadline
            if (!drawn || !drawnWaitHasExpired) return waitEnds
            // Logged with the time the wait would have taken, so that what skipping it saves can be read: none, on a
            // page read once its time has run out.
            yield* logRecord(
              "The Retry Rules skipped their wait on a drawn CAPTCHA, as one had expired earlier in the Fetch",
              { verdict, drawn, skippedMs: Math.max(0, Math.round(waitEnds - now)) }
            )
            return undefined
          }),
          drawnWaitExpired: Effect.sync(() => {
            drawnWaitHasExpired = true
          }),
          skipsDrawnWaits: () => drawnWaitHasExpired,
          // As `waitUntil` would read it for a block, without taking the wait.
          waitsAfter: (verdict) =>
            NextAction.next(rules, verdict, waited.has("block") ? waitTaken : taken, situation(true)) === "wait",
          retryActionCanFollow,
          answerShare: retryActionCanFollow("timeout") ? answerShare : 1,
          inputBegins: Effect.sync(() => {
            inputBegun = true
          }),
          responseCame: Effect.sync(() => {
            responseCame = true
          }),
          // Once its turn has started, so that an attempt refused before its page is never logged as begun.
          // Logged and marked as one step, which a stop cannot split, so that an attempt logged as begun always
          // has an end.
          // With the attempt's time so far, its Session's preparation and its turn, so that a reader who sees no
          // end, as when the process ends, can time the attempt from where the Engine's own times run; and with
          // when the attempt started on its request's time limit, the stopwatch "The request's time ran out" reads,
          // so that such a reader can time an attempt the limit stopped to that moment.
          pageAskedFor: Effect.flatMap(attemptTook, (tookMs) =>
            together(
              logRecord("The request's attempt began", {
                attempt: attempts,
                mode,
                tookMs: Math.round(tookMs),
                startedAfterMs: Math.round(attemptStartedAfterMs)
              }),
              Effect.sync(() => {
                live = { attempt: attempts, mode, took: attemptTook, ended: false }
                if (attemptSession !== undefined) progress.began = { attempt: attempts, session: attemptSession, mode }
              })
            )),
          attempt: attempts,
          // The second attempt's `retried` holds the first's end alone.
          arrival: arrivalOf(request, attempts, retried[0]),
          arrived: (fromResults) =>
            Effect.sync(() => {
              arrivedFromResults = fromResults
            }),
          refused: () => Effect.void,
          refusedAtLimit: () => Effect.void,
          over: () => false
        }
        // The Session's scope and its turns', closed by one close alone
        // (`closeOnce`): its latest page's first, then the Session's, then
        // the turns'. The request's scope only calls it, as its finalizer,
        // unless the attempt has handed it off, to close without the Fetch
        // waiting (`handedOff`), as when its Session was not prepared.
        let handedOff = false
        const turns = kept?.turns ?? Scope.makeUnsafe()
        const sessionScope = kept?.scope ?? Scope.makeUnsafe()
        const sessionPage = kept?.page ?? { current: undefined }
        // A Fresh Session this attempt prepared for its lender, once it is
        // ready (`LentSession.adopt`): its one close then closes its page
        // and turns alone, and hands the Session, with its scope, to the
        // lender, which closes it from then on.
        let handing: { readonly session: Session; readonly adopt: LentSession["adopt"] } | undefined
        const sessionClosing = kept?.closing ?? closeOnce(Effect.suspend(() => {
          const page = sessionPage.current === undefined ? [] : [sessionPage.current]
          return handing === undefined
            ? closeInOrder([...page, sessionScope, turns])
            : closeAndHandOver(
              [...page, turns],
              sessionScope,
              handing.adopt({ session: handing.session, scope: sessionScope })
            )
        }))
        if (kept === undefined) {
          yield* Scope.addFinalizer(scope, Effect.suspend(() => handedOff ? Effect.void : sessionClosing.last))
        }
        const turnScope = yield* Scope.fork(turns)
        // What the lender of the first attempt's Session gives it, when that
        // attempt is in `http` Mode: the Session it holds, which the scopes
        // above never hold, so that the attempt's close closes its page and
        // turn alone; or else a Fresh Session the attempt prepares, as
        // without a lender, which its close hands to the lender.
        const borrowed = attempts === 1 && mode === "http" ? lent : undefined
        // The attempt's Session, whose use counts from when it begins
        // preparing, even when its page then gets no turn, kept once it is
        // ready, so that one never prepared is handed off rather than closed
        // in the Fetch's time; and its page's scope, forked once the Session
        // is ready, so that the page closes first.
        let prepared: Session | undefined = kept?.session
        let attemptScope: Scope.Closeable | undefined
        // Within the page's time, so that a Session whose preparation stalls,
        // as with a browser that never finishes launching or does not answer
        // the creation of a BrowserContext, leaves the attempt before it as
        // the last rather than the Fetch's own timeout. In a fiber of its
        // own, waited for only until then, so that nothing of it that is
        // slow to stop holds the attempt. One given up is interrupted and
        // left to end on its own; what the browser makes for it afterwards
        // is disposed of, or closed, as soon as it is made. A Session its
        // lender holds is readied the same way, in the same time, its use
        // counted as a Fresh Session's; one whose readying fails, as when
        // its browser has gone, leaves the attempt to prepare a Fresh
        // Session in the time left. What either uses is told to the lender
        // too (`LentSession.countUsage`).
        const countUsage = (usage: SessionUsage) =>
          Effect.andThen(
            Effect.sync(() => {
              progress.used.add(usage)
            }),
            borrowed?.countUsage?.(usage) ?? Effect.void
          )
        const withinPageTime = Effect.fn("Fetcher.withinPageTime")(
          function*<E2>(preparation: Effect.Effect<Session, E2>) {
            const preparing = yield* Effect.forkDetach(preparation)
            const giveUp = Effect.asVoid(Effect.forkDetach(Fiber.interrupt(preparing)))
            const ready = yield* Fiber.join(preparing).pipe(
              Effect.timeoutOption(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now)))),
              Effect.onInterrupt(() => giveUp)
            )
            if (Option.isNone(ready)) {
              yield* giveUp
              return yield* notPreparedInTime(request)
            }
            return ready.value
          }
        )
        const prepareFresh = Effect.fn("Fetcher.prepareFresh")(function*() {
          const preparation = pool.fresh({
            ...(request.country === undefined ? {} : { country: request.country }),
            ...(request.persona?.os === undefined ? {} : { os: request.persona.os }),
            checkMaxWait: Duration.millis((yield* timeLeft(request, startedAt)) * checkShare),
            headed: mode === "headed",
            countUsage,
            humanize: request.humanize
          }).pipe(Scope.provide(sessionScope))
          // One the attempt hands to its lender outlives the Fetch, and its
          // route's connections log in the context it was prepared in, for
          // every later request of the lender's: without this request's id,
          // which would name it on theirs.
          const fresh = yield* withinPageTime(borrowed === undefined ? preparation : withoutRequestId(preparation))
          prepared = fresh
          if (borrowed !== undefined) handing = { session: fresh, adopt: borrowed.adopt }
          return fresh
        })
        const held = borrowed?.held
        const prepare = kept !== undefined
          ? Effect.succeed(kept.session)
          : held === undefined
          ? prepareFresh()
          : withinPageTime(held.ready(countUsage)).pipe(
            Effect.tap((session) =>
              Effect.sync(() => {
                prepared = session
              })
            ),
            Effect.catchIf(
              (error): error is CdpError | PageLeftOpen => error._tag !== "NotPrepared",
              (error) =>
                Effect.logInfo("The lent Session could not be readied, so the attempt prepares a Fresh Session").pipe(
                  Effect.annotateLogs({ reason: error._tag }),
                  Effect.andThen(() => prepareFresh())
                )
            )
          )
        const begun = yield* Effect.exit(
          Effect.gen(function*() {
            const { prepared: session, turn } = yield* turnAfter(
              politeness,
              Site.of(request.url),
              deadline,
              prepare,
              "InFlight"
            ).pipe(Scope.provide(turnScope))
            attemptSession = session
            const pageScope = yield* Scope.fork(sessionScope)
            attemptScope = pageScope
            sessionPage.current = pageScope
            const outcome = yield* Effect.exit(
              load(mode)(session, turn, plan).pipe(
                Scope.provide(pageScope),
                // Timed as it is stopped, before its page and Session close.
                Effect.onInterrupt(() =>
                  Effect.gen(function*() {
                    if (live !== undefined && live.attempt === attempts) {
                      const took = yield* attemptTook
                      const ranOutAfterMs = limit.ranOutAfterMs()
                      live.stoppedAfterMs = Math.round(
                        ranOutAfterMs === undefined
                          ? took
                          : Math.min(took, Math.max(0, ranOutAfterMs - attemptStartedAfterMs))
                      )
                    }
                  })
                )
              )
            )
            // What the attempt's end tells of the site's answer, read once, as the end is known and before its page
            // closes: answered once a response came, unless it ended with a `NoAnswer` that says the site had not.
            // A response the browser reports while the page closes, past the page's time, is no answer of this
            // attempt's, and a response told before then is in its `NoAnswer`, which says whether the site had
            // answered when its time ran out, as the error's words do, so a response told between that moment and
            // this read changes neither.
            const ended = siteAnswer(outcome)
            const answer: SiteAnswer = responseCame && ended !== "unanswered" ? "answered" : ended
            return { session, outcome, answer }
          })
        )
        // Closes the attempt's page, then its Session unless `keepsSession`,
        // then its turn, by the deadline, as a page's freeze, close or
        // detach, or a BrowserContext's disposal, may be answered late: the
        // page and turn alone (`closeBy`) for a Session kept, or else the
        // Session's one close (`closeOnce`), which closes the page first.
        const close = Effect.fn("Fetcher.closeAttempt")(function*(keepsSession: boolean) {
          // Annotated, since the assignment inside the effect above is not
          // one TypeScript narrows by.
          const pageScope: Scope.Closeable | undefined = attemptScope
          if (!keepsSession) {
            yield* sessionClosing.by(deadline)
          } else {
            yield* closeKeptAttempt(pageScope, turnScope, deadline)
          }
        })
        const failure = Exit.isSuccess(begun)
          ? Option.getOrUndefined(Exit.findErrorOption(begun.value.outcome))
          : Option.getOrUndefined(Exit.findErrorOption(begun))
        // A failure of the attempt's start itself, not of its page: its turn,
        // or the Session prepared for it, which a retry may fail to get, as
        // when the browser fails to launch. Either way nothing was sent for
        // the page, so the attempt before it stays the Fetch's last.
        const startFailure = Exit.isFailure(begun) ? Option.getOrUndefined(Exit.findErrorOption(begun)) : undefined
        const whyNotBegun: Retried["notBegun"] = notBegun(failure)
          ? { _tag: "NoTurnOrTime" }
          : startFailure !== undefined && !notBegun(startFailure)
          ? { _tag: "NoSession", reason: preparationMessage(startFailure) }
          : undefined
        const preparedSession: Session | undefined = prepared
        // With no Session, nothing is read, and what its preparation made
        // closes without the Fetch waiting, since closing it waits on the
        // browser, as a BrowserContext's disposal does, which may not
        // answer. Handed off before anything here can close it, the
        // request's scope included.
        const handOff = Effect.suspend(() => {
          handedOff = true
          return Effect.asVoid(Effect.forkDetach(close(false)))
        })
        const noSession = kept === undefined && preparedSession === undefined
        // Whether the attempt before lost the browser before its page was
        // asked for, as when the browser exited soon after its start.
        const lostBefore = lostBeforeItsPage(retried.at(-1))
        // How the attempt's start failed in the browser, if it did: its
        // connection closed, not on the driver's own defect, as the attempt's
        // Session was prepared, after the browser had answered its launch; or
        // no browser could be started for it at all.
        const closedAtStart = startFailure instanceof CdpConnectionClosed && startFailure.defect !== true
          ? startFailure
          : undefined
        const notStarted = startFailure instanceof BrowserNotStarted ? startFailure : undefined
        // A closed connection is the browser's failure, not the Session's,
        // which the pool answers by launching another browser for the next
        // Session. A browser that could not be started at all is not tried
        // again.
        const retries = closedAtStart !== undefined && !lostBefore && situation(false).attemptsLeft > 0 &&
          (yield* Monotonic.now) < deadline
        // Right after the attempt before lost the browser too, the browser
        // could not be kept running, and the request ends at once rather than
        // launch browser after browser until its attempts run out.
        const endsHere = lostBefore && (closedAtStart !== undefined || notStarted !== undefined)
        if (retries || endsHere) {
          const tookMs = Math.round(yield* attemptTook)
          const reason = closedAtStart !== undefined ? connectionClosed : reasonOf(notStarted)
          if (retries) {
            yield* Effect.logWarning(
              "The browser failed while the attempt's Session was prepared, so the Fetch tries again in a new Session"
            ).pipe(Effect.annotateLogs({ attempt: attempts, mode, reason, action: "new-session", tookMs }))
          }
          yield* logNotBegun({ attempt: attempts, mode, reason, ...(retries ? { action: "new-session" } : {}), tookMs })
          if (noSession) yield* handOff
          else yield* close(false)
          if (endsHere) return yield* notKeptRunning((closedAtStart ?? notStarted)?.reason)
          retried.push({
            ended: { _tag: "BrowserFailure", reason: connectionClosed },
            arrivedFromResults: false,
            action: "new-session",
            tookMs,
            beforeItsPage: true
          })
          continue
        }
        if (whyNotBegun !== undefined && before !== undefined) {
          if (whyNotBegun._tag === "NoSession") {
            yield* Effect.logWarning(
              "The next attempt's Session could not be prepared, so the Fetch ends without it"
            ).pipe(Effect.annotateLogs({ attempt: attempts, reason: whyNotBegun.reason }))
          }
          // A Session kept for this attempt is the one before's, open until
          // the request's scope closes. Logged first, so that no closing can
          // keep the record from being made.
          yield* logNotBegun({ attempt: attempts, mode, reason: reasonOf(startFailure ?? failure) })
          if (noSession) yield* handOff
          else yield* close(kept !== undefined)
          const last = retried.at(-1)
          if (last !== undefined) retried[retried.length - 1] = { ...last, notBegun: whyNotBegun }
          const ended: Ended<A, E> = { ...(yield* endingWith(before, beforeAnswer)), retried }
          return ended
        }
        if (Exit.isFailure(begun)) {
          // An attempt whose Session or turn failed, the first or a later one, as when its browser fails to start
          // or its Site is held, did not begin: logged so, before the request fails with it.
          yield* logNotBegun({ attempt: attempts, mode, reason: reasonOf(failure) })
          if (noSession) yield* handOff
          return yield* Effect.failCause(begun.cause)
        }
        const { session, outcome, answer } = begun.value
        // How the attempt ended, for what follows it: the browser's failure,
        // or else its Verdict, if it has one.
        const browserFailed = browserFailureOfExit(outcome)
        // Whether the attempt's page was asked for, so that the attempt began.
        const asked = live !== undefined && live.attempt === attempts
        // The browser's connection closed again before this attempt's page was
        // asked for, as when the browser that replaced one that exited exits
        // too while the attempt's page is opened: as above, the browser could
        // not be kept running, and the request ends at once.
        if (!asked && lostBefore && browserFailed === connectionClosed) {
          yield* logNotBegun({ attempt: attempts, mode, reason: browserFailed, tookMs: Math.round(yield* attemptTook) })
          yield* close(false)
          const closed = Option.getOrUndefined(Exit.findErrorOption(outcome))
          return yield* notKeptRunning(closed instanceof CdpConnectionClosed ? closed.reason : undefined)
        }
        const verdict = browserFailed === undefined ? retryVerdict(outcome) : undefined
        const endedWith: Retried["ended"] | undefined = browserFailed !== undefined
          ? { _tag: "BrowserFailure", reason: browserFailed }
          : verdict === undefined
          ? undefined
          : { _tag: "Verdict", verdict }
        // The browser's failure takes a new Session whatever the rules say,
        // within the attempts, and, as an action of the rules does, only
        // while the request's input has not begun.
        const retryAction = endedWith === undefined || inputBegun
          ? undefined
          : endedWith._tag === "Verdict"
          ? nextAfter(endedWith.verdict)
          : situation(false).attemptsLeft > 0
          ? "new-session" as const
          : undefined
        // A headed Session runs in a browser of its own, the headed one, so
        // only an escalation to `headless` can keep the Session. In Xrio
        // Browser, a held attempt left its Session's BrowserContext ignoring
        // Early Hints, so such an escalation keeps it only once the browser
        // has cleared that in time; otherwise it takes a new Session. A clear
        // that used up the time left ends the request here, with the held
        // attempt's outcome. A lent Session is never kept: its lender keeps
        // it for pages held as `http` Mode holds them, which run nothing.
        const escalatesInSession = borrowed === undefined && verdict !== undefined && retryAction === "escalate" &&
          !isBlock(verdict) && modes[rung + 1] !== "headed"
        const cleared = escalatesInSession && mode === "http" ? yield* clearEarlyHints(session, deadline) : true
        if (endedWith === undefined || retryAction === undefined || (yield* Monotonic.now) >= deadline) {
          // The request's last attempt, beside the line for each attempt
          // the rules acted on, so that every attempt's Mode, Verdict and
          // time can be read from the log; one with no Verdict failed. Its
          // Verdict is the page's own, which the rules' may leave out, as for
          // a PDF with no text.
          // An attempt whose page was never asked for, failing before it, as on opening its page or at its turn,
          // did not begin, and is logged so.
          // One the browser failed has no Verdict, though a diagnosis's result
          // gives it one, `error`: its record gives the browser's failure.
          const pageVerdict = Exit.isSuccess(outcome) ? outcome.value.verdict : verdict
          const tookMs = Math.round(yield* attemptTook)
          if (live !== undefined && live.attempt === attempts) {
            yield* logEnded("The request's last attempt ended", {
              session: session.id,
              attempt: attempts,
              mode,
              ...(endedWith?._tag === "BrowserFailure"
                ? { reason: endedWith.reason }
                : pageVerdict === undefined
                ? {}
                : { verdict: pageVerdict }),
              tookMs
            })
          } else {
            yield* logNotBegun({
              attempt: attempts,
              mode,
              // The browser's failure as the retry reads it, a set-up past its
              // bound apart from one that failed, or else the error's tag.
              reason: endedWith?._tag === "BrowserFailure"
                ? endedWith.reason
                : reasonOf(Option.getOrUndefined(Exit.findErrorOption(outcome)))
            })
          }
          // A failure needs nothing more of its page or Session: they close
          // now, by the deadline, as a retried attempt's do, so that the
          // request's scope finds them closed, and no late answer of the
          // browser's to their closing turns the failure into the Fetch's
          // timeout. A page that loaded stays open, for the Fetch to read.
          if (Exit.isFailure(outcome)) yield* close(false)
          const last: Ended<A, E> = {
            ...(yield* endingWith({ outcome, session, mode, attempts }, answer)),
            retried
          }
          return last
        }
        const tookMs = Math.round(yield* attemptTook)
        if (endedWith._tag === "BrowserFailure") {
          // The attempt's end, as the retry line is for one the rules acted
          // on: its reason, the action the browser's failure takes, and its time.
          const browserLine = {
            session: session.id,
            attempt: attempts,
            mode,
            reason: endedWith.reason,
            action: retryAction,
            tookMs
          }
          const warned = Effect.logWarning(
            "The browser failed the attempt's page, so the Fetch tries again in a new Session"
          )
            .pipe(Effect.annotateLogs(browserLine))
          if (asked) {
            yield* together(
              warned,
              Effect.sync(() => {
                if (live !== undefined) live.ended = true
              })
            )
          } else {
            // One whose page was never asked for, as when its page could not be opened, did not begin.
            yield* warned
            yield* logNotBegun({ attempt: attempts, mode, reason: endedWith.reason, action: retryAction, tookMs })
          }
        } else {
          // The retry line, which `main` logs for every retry, and which fails as it did with a logger that fails.
          const retryLine = {
            session: session.id,
            attempt: attempts,
            mode,
            verdict: endedWith.verdict,
            action: retryAction,
            tookMs
          }
          if (asked) {
            yield* logEnded("The attempt's page was not ok, so the Retry Rules try again", retryLine, true)
          } else {
            // One whose page was never asked for, as when `http` Mode's interception did not come up before the
            // page's first answer was due, did not begin, though the rules go on as its Verdict says: the retry
            // line, as before, then this measurement's record of it.
            yield* Effect.logInfo("The attempt's page was not ok, so the Retry Rules try again").pipe(
              Effect.annotateLogs(retryLine)
            )
            yield* logNotBegun({ attempt: attempts, mode, reason: endedWith.verdict, action: retryAction, tookMs })
          }
        }
        // Read once logged, as before the line was, so that a diagnosis's notes give the time they always did.
        retried.push({
          ended: endedWith,
          arrivedFromResults,
          action: retryAction,
          tookMs: yield* attemptTook,
          ...(asked ? {} : { beforeItsPage: true as const })
        })
        const keepsSession = escalatesInSession && cleared
        yield* close(keepsSession)
        kept = keepsSession
          ? { session, scope: sessionScope, turns, closing: sessionClosing, page: sessionPage }
          : undefined
        if (retryAction === "escalate") {
          rung++
          takenInMode.clear()
        } else if (endedWith._tag === "Verdict") {
          // Not after the browser's failure, which took no action of the
          // rules', so that a rule still has each of its own to take.
          takenInMode.add(retryAction)
        }
        before = { outcome, session, mode, attempts }
        beforeAnswer = answer
        if (beforeAnswer === "answered") lastAnswered = before
      }
    }
  )

  /**
   * Fails, before its page is opened, when its Site's hold or its deadline
   * already keeps the page from its start: with the turn's `NoTurnInTime`
   * when its Site is held until the page's deadline or later, even once the
   * deadline has come, so that a caller that can wait learns until when; and
   * otherwise with `NotBegun` when the time for the page ran out while its
   * Session was prepared.
   */
  const checkTimeLeft = Effect.fn("Fetcher.checkTimeLeft")(function*(request: FetchRequest, turn: Turn) {
    return yield* turn.checkHold.pipe(
      // Only a hold says until when; the check's other failure is for no time left.
      Effect.mapError((error) => error.heldUntil === undefined ? noTimeLeft(request) : error)
    )
  })

  /** When the page must give its first answer by, under `plan`: undefined when by `deadline`. */
  const answerByOf = Effect.fn("Fetcher.answerByOf")(function*(plan: AttemptPlan, deadline: Monotonic.Moment) {
    if (plan.answerShare >= 1) return undefined
    const now = yield* Monotonic.now
    return Monotonic.after(now, (deadline - now) * plan.answerShare)
  })

  /**
   * The score by which a page of the request's, in an attempt of `auto` in
   * `mode`, may be returned as a complete read before the browser's read of
   * it (`FetcherOptions.completeReadsInAuto`), or none when it may not: only
   * in `headless`, the Mode `auto` starts in, and only on a direct Route, the
   * only one the score was measured on; never for a request with a wait
   * condition, actions or a Screenshot, which need the browser's page, nor
   * for one that asks for the whole page (`fullPage`), whose Markdown would
   * hide a main content that is a sliver of the page.
   */
  const readsCompleteAtBodyEnd = (request: FetchRequest, mode: ResolvedMode): CompleteReadScore | undefined =>
    completeReadsInAuto !== false && pool.direct && request.mode === "auto" && mode === "headless" &&
      request.waitFor === undefined && request.actions === undefined && request.screenshot === undefined &&
      !request.fullPage
      ? completeReadScore
      : undefined

  /**
   * Watches `page` for a complete read's decision, as long as the calling
   * scope lasts: its requests, into `requests`, as the page's own DevTools
   * session reports them, its frames' that run in its process and none of a
   * frame that runs in a process of its own, as a cross-site frame can, which
   * reports on a session of its own, each with when it was received, which
   * sets the browser's clock against the Engine's; for a second look, into
   * `lifecycle`, its lifecycle events, each with when it was received; and
   * the body of the main document it goes on to as it arrives
   * (`Page.streamDocument`), with the Network buffers that stream sets. All
   * in one scope, so that what ends the one ends the others. None when the
   * browser refuses to stream the document.
   */
  const watchForDecision = Effect.fn("Fetcher.watchForDecision")(
    function*(
      page: Page.Page,
      requests: CompleteReadInputs.RequestLog,
      lifecycle: CompleteReadSecondLook.LifecycleLog | undefined
    ) {
      const clock = yield* Clock.Clock
      yield* page.observe(requestEvents, (event) => requests.add(event, Monotonic.nowExactOf(clock)))
      if (lifecycle !== undefined) {
        yield* page.observe(["Page.lifecycleEvent"], (event) => lifecycle.add(event, Monotonic.nowExactOf(clock)))
      }
      return yield* Effect.option(Page.streamDocument(page, { maxBodyBytes }))
    }
  )

  /**
   * Reads the body of the main document `page` goes on to as it arrives
   * (`Page.streamDocument`), from now on, and decides by `score` whether the
   * page should return a read of it before the browser's: once the body has
   * ended, the document read as `http` Mode reads a body; and at the reads
   * of the page's DOM about 1,000 and 2,000 ms after that
   * (`CompleteReadSchedule`), the longer of that read and the DOM's, read the
   * same way (`scoredReadFrom`), unless the body's end alone is decided at
   * (`CompleteReadsAtBodyEnd`), when the schedule never starts, or the body's
   * end and a second look (`CompleteReadsWithSecondLook`), when the second
   * look's reads start in its stead (`CompleteReadSecondLook.startLook`),
   * and stop once the page is returned or left to the browser; each only
   * while the page still shows that
   * document at its address, with no navigation to another under way, as
   * `snapshot` says (`stillShown`). The page's requests are watched from now
   * on, for the score's inputs, until the decision is made or abandoned, as
   * the document's stream is. Gives the wait for that decision, which
   * never fails: the read to return, or none; `abandon`, which an attempt
   * that returns the browser's read of the page runs, as the calling scope's
   * close also does, and which stops the DOM's reads and disables a second
   * look's metrics, without waiting for the browser; and the attempt's
   * Content turn, which the decision takes its steps in, for the browser's
   * reads of the page to take theirs in (`makeContentTurn`). Its Content work is never cut short, which would end
   * the Content worker it runs in, and the parses that worker holds of other
   * pages: abandoned, it is let end, in the Fetcher's own scope, and takes no
   * next step, and the parses of its reads, held apart from the attempt's
   * other reads (`KeepRead.apart`), are let go, unless the read's `kept` has
   * made it the Fetch's latest first. None when the browser refuses to stream
   * the document, which leaves the page to its browser read. Its log line
   * says what was decided, and when the body's load ended and the read was
   * decided, from now.
   */
  const completeReadOf = Effect.fn("Fetcher.completeReadOf")(function*(
    page: Page.Page,
    snapshot: () => Effect.Effect<ShownDocument, unknown>,
    request: FetchRequest,
    keep: KeepRead,
    score: CompleteReadScore,
    loadStartedAt: Monotonic.Moment,
    deadline: Monotonic.Moment
  ) {
    const startedAt = yield* Monotonic.now
    const requests = new CompleteReadInputs.RequestLog()
    const lifecycle = secondLookLevel === undefined ? undefined : new CompleteReadSecondLook.LifecycleLog()
    // What watches the page for the decision, its requests and its main document's stream with the Network buffers
    // that stream sets, closed once the decision is made or abandoned, so that a page left to the browser is watched
    // no longer, as it loads on.
    const watching = yield* Scope.make()
    const stopWatching = Scope.close(watching, Exit.void)
    yield* Effect.addFinalizer(() => stopWatching)
    const streaming = yield* watchForDecision(page, requests, lifecycle).pipe(Scope.provide(watching))
    if (Option.isNone(streaming)) {
      yield* stopWatching
      yield* logRecord("The page's main document could not be streamed, so the browser reads the page", {})
      return undefined
    }
    const streamed = streaming.value
    const turn = yield* makeContentTurn()
    const decided = yield* Deferred.make<CompleteRead | undefined>()
    const abandoned = yield* Deferred.make<void>()
    // The main document as its read was scored, for its Site's Playbook to set against the browser's read.
    let scored: ScoredDocument | undefined
    const fetchEnd = yield* CurrentFetchEnd
    // The DOM's reads, closed once nothing can be returned early any more.
    const reads = yield* Scope.make()
    const stopReads = Scope.close(reads, Exit.void)
    // The parse of a complete read until it is kept or let go.
    let held: Effect.Effect<void> = Effect.void
    const wanted = () => !Deferred.isDoneUnsafe(abandoned)
    // The browser's read of the page and the second look's read of its HTML, one at a time.
    const domReads = yield* Semaphore.make(1)
    // Done once the browser's read of the page first asks for its DOM: from then on the second look's read gives way,
    // the one under way stopped and none begun, so that the browser's read, which the Fetch may need by its deadline,
    // never waits for a read that can only make it unneeded.
    const browserReadsDom = yield* Deferred.make<void>()
    // Whether a second look's reads have started, which enable the page's metrics.
    let looking = false
    let metricsDisabled = false
    let returned = false
    // A second look's metrics, disabled once the page is left to the browser: by the browser's read coming first,
    // which abandons the decision, or else by the decision; never for a page returned early. Sent in the Fetcher's
    // scope without waiting for the browser's answer, which a read already in hand is never held for.
    const disableMetrics = Effect.suspend(() => {
      if (!looking || metricsDisabled || returned || page.hasEnded()) return Effect.void
      metricsDisabled = true
      return Effect.asVoid(
        Effect.forkIn(
          Effect.ignore(page.send("Performance.disable").pipe(Effect.timeout(Duration.seconds(5)))),
          stoppedLoads
        )
      )
    })
    const abandon = Effect.suspend(() => {
      const release = held
      held = Effect.void
      return Effect.andThen(Deferred.succeed(abandoned, undefined), disableMetrics).pipe(
        Effect.andThen(stopReads),
        Effect.andThen(release),
        Effect.andThen(stopWatching)
      )
    })
    yield* Effect.addFinalizer(() => abandon)
    const decide = decidedUnlessAbandoned(streamed, Deferred.await(abandoned), (document) =>
      Effect.gen(function*() {
        const bodyEndedAt = yield* Monotonic.nowExact
        // With memory models, the Site's early reads as its Playbook holds them as the page's document has been read,
        // what its earlier pages taught by then included. A Playbook that cannot be read leaves the page to be decided
        // without memory.
        const memory = remembers && score.memory !== undefined
          ? memoryInputsOf(
            yield* playbooks.earlyReads(Site.of(request.url)).pipe(Effect.catch(() => Effect.succeed(undefined)))
          )
          : undefined
        // A second look at `strict` is the memory models' alone: a page of a Site with no memory is decided at the
        // body's end, as at `strict` there alone, and nothing of it is read for a second look.
        looking = lifecycle !== undefined && (secondLookLevel !== "strict" || memory !== undefined)
        // A second look's reads, from the body's end, as its inputs were measured, beside the body-end decision;
        // stopped with the DOM's reads once the page is returned or left to the browser.
        const look = !looking ? undefined : yield* CompleteReadSecondLook.startLook(
          {
            enable: page.send("Performance.enable", { timeDomain: "timeTicks" }),
            metrics: page.send("Performance.getMetrics"),
            layoutMetrics: page.send("Page.getLayoutMetrics"),
            // Bounded as the browser's read of the page's HTML is: a DOM longer than that gives no HTML. Never once
            // the browser's own read of the page has asked for its DOM, whose node ids its document's read would take
            // away: the read under way then stops, and the second look reads nothing.
            html: Effect.suspend(() =>
              Deferred.isDoneUnsafe(browserReadsDom)
                ? Effect.fail("the browser's read of the page reads its DOM")
                : domReads.withPermitsIfAvailable(1)(
                  Effect.raceFirst(
                    Page.contentWithin(page, maxHtmlAnswerBytes),
                    Effect.andThen(
                      Deferred.await(browserReadsDom),
                      Effect.fail("the browser's read of the page reads its DOM")
                    )
                  )
                ).pipe(
                  Effect.flatMap(Option.match({
                    onNone: () => Effect.fail("the browser's read of the page holds its DOM"),
                    onSome: Effect.succeed
                  }))
                )
            ),
            ended: Effect.ignore(page.ended("Fetcher.completeReadOf")),
            hasEnded: () => page.hasEnded()
          },
          bodyEndedAt
        ).pipe(Scope.provide(reads))
        // At the body's end, alone or before a second look, nothing of the page is read on the schedule.
        const schedule = bodyEndLevel !== undefined ? undefined : yield* CompleteReadSchedule.startSchedule({
          // Bounded as the browser's read of the page's HTML is: a DOM longer than that gives no HTML, as a read
          // that fails gives none.
          html: Page.contentWithin(page, maxHtmlAnswerBytes),
          snapshot: page.send("DOMSnapshot.captureSnapshot", CompleteReadSchedule.snapshotParameters, {
            maxBytes: maxSnapshotBytes
          }).pipe(
            Effect.map(CompleteReadSchedule.laidOutTextOf),
            Effect.catchTag(
              "CdpMessageTooLarge",
              (error) => Effect.fail(new CompleteReadSchedule.SnapshotTooLarge({ maxBytes: error.maxBytes }))
            )
          ),
          pending: () => requests.contentPending(),
          onRequestEnd: (listener) => requests.onEnd(listener),
          ended: Effect.ignore(page.ended("Fetcher.completeReadOf")),
          hasEnded: () => page.hasEnded()
        }, bodyEndedAt).pipe(Scope.provide(reads))
        const outcome = yield* scoredReadFrom(document, request, keep, score, {
          inTurn: (step) => turn.step(wanted, step),
          // Asked once a read is to be returned, so that a page that has gone on to another document since is not
          // stopped; and for a read at 1,000 or 2,000 ms, the gate read again as it is served, since the score was
          // measured with the gate read at the moment of serving: no request it counts pending as the requests then
          // stand, the gate read past every time they hold counting each one whose end has not come.
          serving: (gated) =>
            turn.serve(
              wanted,
              stillShown(snapshot, document.requestId, document.url),
              gated ? () => CompleteReadInputs.widestGateOpen(requests.records(), Number.POSITIVE_INFINITY) : undefined
            ),
          requests: () => requests.records(),
          ...(schedule === undefined ? {} : { scheduled: schedule.at }),
          ...(look === undefined || lifecycle === undefined ? {} : {
            secondLook: {
              look,
              inputsAt: (decidedMs: number) => {
                const probes = look.probes()
                // The browser's clock, set by the probes, times the main document's lifecycle events and the
                // requests' lead, as the second look's inputs were measured: without it, there are none.
                const bodyEndOnBrowserMs = CompleteReadSecondLook.browserClockOf(probes)
                const requestsAheadMs = CompleteReadInputs.lookRequestsAheadMs(requests, bodyEndOnBrowserMs)
                if (requestsAheadMs === undefined) return undefined
                return {
                  records: requests.records(),
                  requestsAheadMs,
                  probes,
                  lifecycle: lifecycle.firsts({
                    frameId: page.targetId,
                    loaderId: document.requestId,
                    bodyEndedAt,
                    bodyEndOnBrowserMs
                  }),
                  decidedMs
                }
              }
            }
          }),
          bodyAfterFetchMs: Math.round(bodyEndedAt - loadStartedAt),
          // The requests' times count from the body's end as the browser timed it, which the Engine may receive
          // hundreds of milliseconds later, and the schedule's from when the Engine had the body, later still by the
          // time it took to read a body the stream did not carry. Read with the records the gate reads, so that it
          // sets the two clocks by every event they hold.
          requestsAheadMs: () => CompleteReadInputs.requestsAheadMs(bodyEndedAt, requests, document.endedAt),
          ...(memory === undefined ? {} : { memory }),
          ...(remembers
            ? {
              scoredDocument: (markdown: string) =>
                Effect.sync(() => {
                  scored = scoredDocumentOf(
                    request,
                    deadline,
                    fetchEnd,
                    document.requestId,
                    markdown,
                    playbooks.markScored()
                  )
                })
            }
            : {})
        }).pipe(Effect.ensuring(Effect.andThen(stopReads, stopWatching)))
        // A page the decision leaves to the browser no longer has its metrics counted for a second look that is over;
        // one the browser's read came first for has them disabled as the decision is abandoned.
        if (outcome._tag === "Complete") returned = true
        else if (wanted()) yield* disableMetrics
        yield* logRecord("The page's main document was read at its body's end", {
          complete: outcome._tag === "Complete",
          ...(outcome._tag !== "Complete" ? { why: outcome.why } : { returnedAt: outcome.at }),
          bodyEndedAfterMs: Math.round(document.endedAt - startedAt),
          decidedAfterMs: Math.round((yield* Monotonic.now) - startedAt)
        })
        if (outcome._tag !== "Complete") return undefined
        const { kept, released, value } = outcome.read
        if (!wanted()) {
          yield* released
          return undefined
        }
        held = released
        return {
          ...value,
          startedAt,
          kept: Effect.andThen(
            Effect.sync(() => {
              held = Effect.void
            }),
            kept
          )
        }
      })).pipe(
        // The page has gone, as the browser's read of it then finds.
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.flatMap((read) => Deferred.succeed(decided, read))
      )
    yield* Effect.forkIn(decide, stoppedLoads)
    return {
      decided: Deferred.await(decided),
      abandon,
      /** The main document as its read was scored, once it was, when the Playbooks learn from it. */
      scored: (): ScoredDocument | undefined => scored,
      turn,
      domReads: <A, E, R>(read: Effect.Effect<A, E, R>) =>
        Effect.andThen(Deferred.succeed(browserReadsDom, undefined), domReads.withPermits(1)(read))
    }
  })

  /**
   * A read as `http` Mode reads `source`, a page's main document or its DOM,
   * with its Verdict, rendered once in the request's Formats and those the
   * score reads, and measured as `Content.measureRead` measures it: its
   * Formats with the left-out text, and the lengths the completeness check
   * holds a read to. Each Content step is taken `inTurn`; none, as
   * `abandoned`, for a read no longer wanted as its turn comes. Its parse is
   * held apart (`KeepRead.apart`), for it to be returned. `scriptsRan` says
   * whether `source` is a DOM the browser built, where the page's scripts
   * ran, rather than the document as it was served.
   */
  const measuredRead = Effect.fn("Fetcher.measuredRead")(function*(
    source: Content.Source,
    askedFor: string | undefined,
    response: Pick<Protocol.Network.Response, "status" | "headers" | "mimeType">,
    request: FetchRequest,
    keep: KeepRead,
    inTurn: <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>,
    scriptsRan: boolean
  ) {
    return yield* keep.apart(Effect.gen(function*() {
      const judgedRead = yield* inTurn(inspect(source, askedFor, response, "http", [], { scriptsRan }))
      if (Option.isNone(judgedRead)) return "abandoned" as const
      const { inspected, verdict } = judgedRead.value
      // With what the Formats the request asks for warn of, which a read returned early carries; those only the score
      // reads warn of nothing.
      const renderedRead = yield* inTurn(inspected.render({
        formats: Arr.union(request.formats, scoredFormats),
        fullPage: request.fullPage,
        ...(verdict === "ok" ? { warningsFor: request.formats } : {})
      }, readAsServed))
      if (Option.isNone(renderedRead)) return "abandoned" as const
      const { rendered, warnings } = renderedRead.value
      const { markdown, metadata } = rendered
      if (markdown === undefined || metadata === undefined) return "notRendered" as const
      const measured = yield* inTurn(content.measureRead(source, { ...rendered, markdown, metadata }))
      if (Option.isNone(measured)) return "abandoned" as const
      return { inspected, verdict, measured: measured.value, warnings }
    }))
  })

  /**
   * Whether a page should return a read before the browser's, by `score`,
   * and which. At the body's end of its main document, `document`, read as
   * `http` Mode reads a body (`measuredRead`), it is returned when it is
   * judged `ok` and the score at the body's end reaches its threshold, the
   * threshold of the level the body's end alone is decided at
   * (`CompleteReadsAtBodyEnd`) when that is set. Without `scheduled`, as at
   * such a level, nothing more is read, and a read not returned then is not
   * returned at all (`notConfident`), but with `secondLook`, a second look's
   * reads (`CompleteReadSecondLook.startLook`): once its read of the page's
   * HTML at 500 ms has ended and been read the same way, as a read whose
   * scripts did not run, and its probe at 500 ms has answered, the
   * document's read is returned when the second look's score
   * (`CompleteReadInputs.secondLookInputs`) reaches the level's threshold,
   * and otherwise at no moment; one whose document has no runs or no
   * characters, whose HTML read gave no HTML or could not be read, whose
   * page had gone by 500 ms, or whose probes give no timestamp to set the
   * browser's clock by, is not returned either. With `scheduled`, the DOM's reads about 1,000
   * and 2,000 ms after the body's end are taken next, as `scheduled` gives
   * them, each read the same way, and at each the
   * longer of the document's read and the DOM's, in 5-word runs, is returned
   * when the score there reaches its threshold, the DOM's read is judged
   * `ok`, and no document, script or fetch is pending but those to
   * analytics, advertising and monitoring hosts, of the requests the page's
   * own DevTools session reports, those of its frames that run in its
   * process: a frame in a process of its own is not seen
   * (`CompleteReadInputs.widestGateOpen`). The inputs count the page's
   * `requests` as they stood as each read ended. A read that would be
   * returned at 1,000 or 2,000 ms is not, and nothing is returned, when a
   * request that gate counts was pending at any moment of the DOM's read,
   * on the requests' clock, which counts from the body's end as the browser
   * timed it, `requestsAheadMs` before the schedule's, read with the requests
   * the gate reads, though it may have ended since
   * (`CompleteReadInputs.widestGateOpenThroughRead`): the gate, at its
   * moment as the score was measured, can leave out a request that started
   * after that moment and before the DOM was read when the body was read
   * only after its load ended, and whose answer the DOM read may not hold
   * (`pending`). A read to
   * be returned is then `serving`, told whether the gate holds it, as it
   * does at 1,000 and 2,000 ms, which says whether it is, or why not: a
   * request the gate counts pending as it is served holds it (`pending`).
   * `Complete` with the read and the moment it was returned at, its parse
   * held apart (`KeepRead.apart`); otherwise `Incomplete`, with why: the
   * document's load failed or its body could not be read, as one past
   * `maxBodyBytes`; it is no page; it was judged otherwise than `ok`, by that
   * Verdict; at the body's end alone, its Formats are longer than one result
   * holds, so that no moment could return it, and nothing of it is scored
   * (`tooLong`); the score did not return it at any moment (`notConfident`); a
   * request was pending (`pending`); the page no longer shows its document at
   * its address (`replaced`); Content could not read it, by its error; or it
   * was no longer wanted as a step's turn came (`abandoned`). Every parse not
   * returned is let go.
   */
  const scoredReadFrom = Effect.fn("Fetcher.scoredReadFrom")(function*(
    document: Page.StreamedDocument,
    request: FetchRequest,
    keep: KeepRead,
    score: CompleteReadScore,
    { bodyAfterFetchMs, inTurn, memory, requests, requestsAheadMs, scheduled, scoredDocument, secondLook, serving }: {
      readonly inTurn: <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>
      readonly serving: (gated: boolean) => Effect.Effect<"served" | "replaced" | "abandoned" | "pending">
      readonly requests: () => ReadonlyArray<CompleteReadInputs.RequestRecord>
      readonly scheduled?: (moment: CompleteReadSchedule.ScoredMoment) => Effect.Effect<
        CompleteReadSchedule.ScheduledRead | undefined
      >
      readonly secondLook?: {
        readonly look: CompleteReadSecondLook.Look
        readonly inputsAt: (decidedMs: number) =>
          | Pick<CompleteReadInputs.LookRead, "records" | "requestsAheadMs" | "probes" | "lifecycle" | "decidedMs">
          | undefined
      }
      readonly bodyAfterFetchMs: number
      readonly requestsAheadMs: () => number
      /** Told the Markdown of the main document's read once it is judged `ok`, before it is scored. */
      readonly scoredDocument?: (markdown: string) => Effect.Effect<void>
      /**
       * The memory inputs of the page's Site (`memoryInputsOf`), when the
       * score's memory models decide it in place of the levels' thresholds.
       */
      readonly memory?: Readonly<Record<string, number>>
    }
  ) {
    if (document._tag !== "Loaded") return incompleteRead(document._tag === "Failed" ? "loadFailed" : "bodyUnread")
    const { body, response, url } = document
    // As DevTools reports them, the values of a repeated header joined by line breaks.
    const headers = Object.entries(response.headers).flatMap(([name, value]) =>
      String(value).split("\n").map((line) => ({ name, value: line }))
    )
    // A body the browser gave as the text it decoded is that text, its UTF-8 bytes telling only its media type.
    const served = Content.readServed(
      body._tag === "Served"
        ? { body: body.bytes, headers }
        : { body: Buffer.from(body.text, "utf8"), headers, text: body.text }
    )
    if (served._tag !== "Page" || served.html === undefined) return incompleteRead("notAPage")
    const source = served.text !== served.html
      ? { html: served.html, url, rawHtml: served.text }
      : { html: served.html, url }
    const { status } = response
    const asked = askedForAPage(served.mediaType, request.url)
    // The response each read is judged with: the document's, its body read as its media type.
    const answered = { status, headers: response.headers, mimeType: served.mediaType }
    const read = yield* measuredRead(source, asked, answered, request, keep, inTurn, false).pipe(
      Effect.catch(unreadApart)
    )
    // Every parse held apart and not returned is let go once the decision is made.
    const releases: Array<Effect.Effect<void>> = [read.released]
    // The read `chosen`, to be returned at `at` once it is served, its parse `held` then kept from the releases: the
    // main document's, as `http` Mode reads it, or the DOM's, which the browser built.
    const complete = (
      at: "bodyEnd" | "secondLook" | CompleteReadSchedule.ScoredMoment,
      chosen: {
        readonly inspected: Content.Inspected
        readonly measured: Content.MeasuredRead
        readonly warnings: ReadonlyArray<Warning>
      },
      held: ReadApart<unknown>,
      of: "document" | "dom"
    ) =>
      Effect.gen(function*() {
        // The gate holds a DOM's read alone, as the score was measured.
        const whether = yield* serving(typeof at === "number")
        if (whether !== "served") return whether
        releases.splice(releases.indexOf(held.released), 1)
        const value: Omit<CompleteRead, "kept" | "startedAt"> = {
          url,
          status,
          inspected: chosen.inspected,
          rendered: { rendered: Struct.pick(chosen.measured.rendered, request.formats), warnings: chosen.warnings },
          ...(of === "document" ? { readAs: "http" as const } : {}),
          ...(served.shownAsText ? { shownAsText: true as const } : {}),
          ...(fillsItself({ mimeType: served.mediaType }) ? {} : { noFrame: true as const })
        }
        return { at, read: { value, kept: held.kept, released: held.released } }
      })
    // The inputs a Content step reads from a read's text, in the turn, as numbers alone, so that a large page's
    // holds no thread but a worker's: none, as `abandoned`, when it is no longer wanted as its turn comes, and
    // Content's error's tag when it could not read them.
    const textInputs = <A, E extends { readonly _tag: string }>(step: Effect.Effect<A, E>) =>
      inTurn(step).pipe(
        Effect.map((answer) => Option.isNone(answer) ? "abandoned" as const : answer.value),
        Effect.catch((error) => Effect.succeed(error._tag))
      )
    const decision = yield* Effect.gen(function*() {
      if (typeof read.value === "string") return read.value
      const { inspected, verdict, measured, warnings } = read.value
      if (verdict !== "ok") return verdict
      const { completeness, tooLong } = measured
      // A read whose Formats one result cannot hold is returned at no moment: at the body's end alone, nothing more of
      // it is read.
      if (tooLong && scheduled === undefined) return "tooLong" as const
      const documentMarkdown = measured.rendered.markdown ?? ""
      // The page's requests as they stand as the read has ended, before its text is read.
      const documentRequests = CompleteReadInputs.documentRequestInputs({
        body,
        headers: response.headers,
        // A read the check finds complete whose Formats one result cannot hold is not complete: it cannot be returned.
        completeness: completeness._tag === "Complete" && tooLong ? undefined : completeness,
        lengths: measured.length,
        records: requests(),
        bodyAfterFetchMs
      })
      const documentText = yield* textInputs(content.readDocumentInputs(body, documentMarkdown))
      if (typeof documentText === "string") return documentText
      const documentInputs = { ...documentText.inputs, ...documentRequests }
      // Scored from here on, with every input in hand: what the page's Site learns of, once its browser's read is in.
      if (scoredDocument !== undefined) yield* scoredDocument(documentMarkdown)
      // At a level, the body-end score is computed once, for the level and as a second look's input: the body-end model
      // with memory's, against its own threshold, where memory decides the page, as the second look with memory was
      // fitted on.
      const documentScore = bodyEndLevel === undefined
        ? undefined
        : memory === undefined
        ? bodyEndScoreOf(score, documentInputs)
        : memoryScoreOf(score, "bodyEnd", { ...documentInputs, ...memory })
      const bodyEndThreshold = bodyEndLevel === undefined
        ? undefined
        : memory === undefined
        ? score.levels?.[bodyEndLevel]
        : score.memory?.bodyEnd.levels[bodyEndLevel]
      if (
        !tooLong && (bodyEndLevel === undefined
          ? returnsAt(score, "bodyEnd", documentInputs)
          : documentScore !== undefined && bodyEndThreshold !== undefined && documentScore >= bodyEndThreshold)
      ) {
        return yield* complete("bodyEnd", { inspected, measured, warnings }, read, "document")
      }
      if (scheduled === undefined) {
        if (secondLook === undefined || secondLookLevel === undefined) return "notConfident" as const
        // A document with no runs, or no characters, sets no HTML read against it: the second look has no moment.
        if (documentScore === undefined || documentText.runs === 0 || documentText.characters === 0) {
          return "notConfident" as const
        }
        // The HTML read at 500 ms, taken whether this decision had ended by then or not, as the score was measured.
        const html = yield* secondLook.look.htmlRead
        if (html === undefined) return "notConfident" as const
        // The HTML read rendered as the document's read was, none of its scripts having run, as the score was measured.
        const lookRead = yield* measuredRead({ html, url }, asked, answered, request, keep, inTurn, false).pipe(
          Effect.catch(unreadApart)
        )
        releases.push(lookRead.released)
        if (lookRead.value === "abandoned") return lookRead.value
        // A read rendered with no Markdown has no runs; one Content could not read gives no moment.
        if (typeof lookRead.value === "string" && lookRead.value !== "notRendered") return "notConfident" as const
        if (!(yield* secondLook.look.lookProbed)) return "notConfident" as const
        // The moment the second look decides at, once its HTML read is rendered and its last probe answered.
        const decidedMs = secondLook.look.sinceBodyEnd()
        const lookText = yield* textInputs(content.readLookInputs({
          html,
          markdown: typeof lookRead.value === "string" ? "" : lookRead.value.measured.rendered.markdown ?? ""
        }))
        if (typeof lookText === "string") return lookText
        const looked = secondLook.inputsAt(decidedMs)
        if (looked === undefined) return "notConfident" as const
        const lookInputs = CompleteReadInputs.secondLookInputs({
          ...looked,
          documentBytes: documentText.inputs["s_doc_bytes"] ?? 0,
          documentScore,
          runs: { read: lookText.runs, document: documentText.runs },
          characters: { read: lookText.characters, document: documentText.characters }
        })
        const returns = memory !== undefined
          ? returnsWithMemoryAt(score, "secondLook", secondLookLevel, { ...lookInputs, ...memory })
          : secondLookLevel !== "strict" && returnsAtSecondLookAt(score, secondLookLevel, lookInputs)
        if (!returns) return "notConfident" as const
        return yield* complete("secondLook", { inspected, measured, warnings }, read, "document")
      }
      const inputs = { ...documentInputs }
      // The Markdown of the read the next DOM read sets itself against, none while that is the document's.
      let previousMarkdown: string | undefined
      for (const moment of CompleteReadSchedule.scoredMoments) {
        const dom = yield* scheduled(moment)
        if (dom === undefined) break
        if (dom.html === undefined) continue
        const domRead = yield* measuredRead(
          { html: dom.html, url },
          asked,
          answered,
          request,
          keep,
          inTurn,
          true
        ).pipe(Effect.catch(unreadApart))
        releases.push(domRead.released)
        if (typeof domRead.value === "string") {
          if (domRead.value === "abandoned") return domRead.value
          continue
        }
        const records = requests()
        const ahead = requestsAheadMs()
        const mark = moment === 1_000 ? "1000" : "2000"
        const markdown = domRead.value.measured.rendered.markdown ?? ""
        const markText = yield* textInputs(content.readMarkInputs(mark, {
          html: dom.html,
          markdown,
          ...(previousMarkdown === undefined ? {} : { previous: previousMarkdown }),
          document: { markdown: documentMarkdown, length: documentText.length }
        }))
        // Inputs it could not read would leave the next DOM read's set against another: no read is returned.
        if (typeof markText === "string") return markText
        previousMarkdown = markdown
        Object.assign(
          inputs,
          markText.inputs,
          CompleteReadInputs.markRequestInputs(mark, {
            t: dom.endedMs,
            started: dom.startedMs,
            lengths: domRead.value.measured.length,
            records
          })
        )
        if (
          !CompleteReadInputs.widestGateOpen(records, dom.endedMs) || domRead.value.verdict !== "ok" ||
          !returnsAt(score, mark, inputs)
        ) continue
        // The longer of the two reads, as the score was measured on.
        const domLonger = markText.runs >= documentText.runs
        const returned = domLonger ? domRead : read
        if (typeof returned.value === "string" || returned.value.measured.tooLong) continue
        // The gate read again over the whole of the DOM's read on the requests' clock, as the requests stood once
        // the read had ended: no request it counts may have been pending at any moment of it, whether it has ended
        // since or not. One still pending then had not ended by the read's end either. A request that starts and
        // ends while the inputs are read, after `records` was taken, is seen by neither this check nor the one as
        // the read is served; it started after the DOM's HTML was read.
        if (!CompleteReadInputs.widestGateOpenThroughRead(records, dom, ahead)) return "pending" as const
        return yield* complete(moment, returned.value, returned, domLonger ? "dom" : "document")
      }
      return "notConfident" as const
    })
    yield* Effect.forEach(releases, (release) => release, { discard: true })
    if (typeof decision === "string") return incompleteRead(decision)
    return { _tag: "Complete" as const, at: decision.at, read: decision.read }
  })

  /**
   * Opens the Session's page and navigates it to the request's URL, in its
   * turn among its Site's requests, by `deadline`, watching its documents
   * from before the navigation, so that those the page goes on to after it
   * settles are seen too, and reading the body of each that may be a PDF as
   * it arrives, up to `maxBodyBytes`, or holding it (`pdfReading`), each such
   * response the site's answer as its headers arrive. A navigation the
   * browser could not load at all is returned, for the attempt to fail with,
   * and so are a renderer that crashed while loading it and a page that gave
   * no answer by the time `plan` gives it. The request's wait condition and
   * actions, if any, are prepared from before the navigation, so that a
   * selector the browser cannot read fails before the page is asked for.
   *
   * For a request whose page may be a complete read of its main document at
   * its body's end in `mode` (`readsCompleteAtBodyEnd`), that document's body
   * is read from before the navigation too (`completeReadOf`): a complete
   * read that comes before the navigation's answer stops the page's load,
   * without waiting for the browser to say it has, and is given as `served`,
   * to return; otherwise the wait for it is given beside the navigation, as
   * `completeRead`, for the attempt to race the browser's read of the page
   * with (`firstRead`).
   */
  const navigateIn = Effect.fn("Fetcher.navigateIn")(
    function*(
      request: FetchRequest,
      session: Session,
      turn: Turn,
      deadline: Monotonic.Moment,
      plan: AttemptPlan,
      mode: ResolvedMode,
      keep: KeepRead,
      refused: (refusal: Refused) => void,
      loadStartedAt: Monotonic.Moment
    ) {
      yield* checkTimeLeft(request, turn)
      const page = yield* session.openPage
      const snapshot = yield* Page.observeDocument(page)
      const score = readsCompleteAtBodyEnd(request, mode)
      const completeRead = score === undefined
        ? undefined
        : yield* completeReadOf(page, snapshot, request, keep, score, loadStartedAt, deadline)
      // All that follows, raced with the browser's failure of the page.
      return yield* Effect.raceFirst(
        Effect.gen(function*() {
          // A response whose body is read is the site's answer as its headers
          // arrive, before its body, which may be slow; each response is told
          // once, whichever of `watchInTurn`'s readers reads it too.
          const answers = documentAnswers(turn)
          // Whether a redirect of the page's was refused, which was the Site's answer (`judgingInTurn`).
          let redirectRefused = false
          const judging = judgingTime()
          // A response held as Chrome would save it is read whole only when its
          // headers and first bytes make it a PDF, as they do for `http` Mode's
          // whole body: any other, such as a file sent as bytes of no stated kind,
          // fails from its first bytes. One read to be handed back is read whole.
          // One arrival for the navigation below and the body reader, which leaves the browser's own redirect from
          // the page that navigation is sent through, if any, to the browser.
          const arrival = yield* arrivalFor(plan, session)
          const navigatedThrough = arrival.through
          const bodies = yield* Page.readDocumentBodies(page, {
            decide: pdfReading,
            onRead: (response) => answers.fromBody(response.loaderId, response.sentBefore, respondedPaused(response)),
            keepHeld: ({ headers }, start) => Content.isPdf({ body: start, headers }),
            maxBodyBytes,
            ...(navigatedThrough === undefined ? {} : { through: { from: navigatedThrough.url, to: request.url } }),
            ...judgingInTurn(plan.mayFollow, judging, () => {
              redirectRefused = true
            })
          })
          // What the attempt ends with once a response stops it, set once (`AttemptEnd`).
          if (plan.stoppingAtLimit !== undefined) {
            yield* plan.stoppingAtLimit(() => {
              const stopping = Option.getOrUndefined(Option.orElse(bodies.stopping(), bodies.stopped))
              return stopping instanceof Page.BodyTooLarge || stopping instanceof Page.RedirectRefused
                ? stopping
                : undefined
            })
          }
          const end = attemptEnd(bodies, (response) => {
            if (response instanceof Page.BodyTooLarge || response instanceof Page.RedirectRefused) refused(response)
          })
          const ready = request.waitFor === undefined
            ? undefined
            : yield* WaitCondition.watch(page, request.waitFor, request.url, content, maxHtmlAnswerBytes)
          const actions = request.actions === undefined
            ? undefined
            : yield* Action.prepare(
              page,
              snapshot,
              request.actions,
              { os: session.os, humanize: request.humanize },
              request.url,
              content,
              fetchEndOf(request, deadline),
              maxHtmlAnswerBytes
            )
          yield* startTurn(turn, browserLost(session, snapshot))
          // The time left read now, once the page is open and the request has
          // started, so that the navigation ends by `deadline`.
          const watched = yield* watchInTurn(
            turn,
            page,
            request.url,
            {
              maxWait: Duration.millis(deadline - (yield* Monotonic.now)),
              ...arrival,
              onNavigating: plan.pageAskedFor
            },
            answers,
            () => redirectRefused,
            plan.responseCame
          )
          const answerBy = yield* answerByOf(plan, deadline)
          // The document given as the page drew a CAPTCHA, before it had loaded and its network gone quiet, looked
          // for only while the rules would wait on a `captcha` now (`drawnCaptchaFirst`); the navigation is that one
          // when it won the race.
          let drawn: Page.Navigation | undefined
          const captchaFirst = plan.waitsAfter?.("captcha") === true
            ? Effect.tap(drawnCaptchaFirst(page, snapshot), (seen) =>
              Effect.sync(() => {
                drawn = seen
              }))
            : Effect.never
          const answered = answeredBy(page, watched, request.url, answerBy, judging).pipe(
            Effect.catchTags({
              NavigationError: (error) => Effect.succeed(error),
              PageCrashed: (error) => Effect.succeed(error)
            }),
            // A response the page did not get ends the navigation at once, as it
            // ends the attempt, however long the browser then takes to answer
            // the navigation; and so does one still being failed when the
            // deadline comes, which counts as stopped by then (`endAttempt`).
            Effect.raceFirst(Effect.map(end.whenSet, stoppedWith)),
            Effect.raceFirst(
              Effect.gen(function*() {
                yield* Effect.sleep(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now))))
                Option.map(bodies.stopping(), end.set)
                const ended = end.get()
                return Option.isSome(ended) ? stoppedWith(ended.value) : yield* Effect.never
              })
            ),
            Effect.raceFirst(captchaFirst)
          )
          const raced = completeRead === undefined
            ? { navigation: yield* answered }
            : yield* Effect.raceFirst(
              Effect.map(answered, (navigation) => ({ navigation })),
              Effect.map(passed(completeRead.decided), (served) => ({ served }))
            )
          if ("served" in raced) {
            yield* stopLoadingNow(page)
            return raced
          }
          const { navigation } = raced
          const frameTarget = (frameId: string) =>
            Effect.map(
              session.targets,
              (targets) => targets.find((target) => target.type === "iframe" && target.targetId === frameId)
            )
          const drawnFirst = drawn !== undefined && navigation === drawn
          if (drawnFirst) {
            yield* logRecord(
              "The page drew a CAPTCHA while it was still loading or its network busy, so the attempt judges it now",
              {
                attempt: plan.attempt
              }
            )
          }
          return {
            page,
            snapshot,
            bodies,
            frameTarget,
            end,
            navigation,
            ready,
            actions,
            responded: watched.responded,
            drawnFirst,
            completeRead,
            contentTurn: completeRead?.turn,
            domReads: completeRead?.domReads
          }
        }),
        browserLost(session, snapshot)
      )
    }
  )

  /**
   * Judges the page a navigation reached; a navigation the browser could not
   * load, or whose renderer crashed, fails with its error, and one that got no
   * answer with `NoAnswer`. A block is returned as the page it is, for the
   * Retry Rules to act on and the Fetch to fail with as `Blocked`. When the
   * Retry Rules `wait` after a block (`plan`), the page is given until the
   * wait ends to replace itself, and each document it brings is judged; a
   * check of the page the browser holds is made again, as each read that
   * judges the page is, until the request's time ends it. A page that was
   * first a block and then replaced itself with one that is not, as a check
   * in the browser does once it passes, gives how long that took, from the
   * block's Verdict to the new page's. With Humanize and a first click,
   * typing or scroll, the first judgement waits for the person's pause before
   * that action, and for any document the page goes to meanwhile, so that it
   * reads the page that input then reaches. A page that is then no block runs
   * the request's actions, if any: as the first that sends input begins it, as
   * `Action.Prepared` says, after any pause before it, it tells `plan` that
   * input begins and gives `beforeInput` how the page had ended until then. It
   * then waits for the request's wait condition, if any (`ready`). All of it
   * ends by `deadline`, and the page is read and judged again; one whose
   * condition does not hold by then fails with `NotReady`, and an action fails
   * as `Action.Prepared` says. The page's Screenshot, when the request asks for
   * one, is taken last, of the document it returns, and of a block only when
   * the request asks for the page the site refused (`blockedPage`); a document
   * that replaces it meanwhile is waited for until `deadline` too, and runs the
   * actions if they have not run.
   */
  const attempt = Effect.fn("Fetcher.attempt")(function*(
    request: FetchRequest,
    openedPage: OpenedPage & {
      readonly navigation: Page.Navigation | Page.NavigationError | Page.PageCrashed | NoAnswer
      readonly ready: WaitCondition.Watched | undefined
      readonly actions: Action.Prepared | undefined
      readonly responded: () => boolean
      /**
       * Whether the navigation was given as the page drew a CAPTCHA, before it had loaded and its network
       * gone quiet (`drawnCaptchaFirst`).
       */
      readonly drawnFirst?: boolean
    },
    plan: AttemptPlan,
    deadline: Monotonic.Moment,
    keep: KeepRead,
    beforeInput: (page: Learned) => Effect.Effect<void>,
    pageFailed: PageFailed
  ) {
    const { url } = request
    const { actions, navigation, ready } = openedPage
    // The request's actions, at most once an attempt, on the first document
    // that is no block: the one the rules' wait left, or one that replaced a
    // block during its capture.
    let acted = false
    // Whether their input has begun, as `plan` is told it does: a document
    // judged from then on may have been led to by the caller's input
    // (`OpenedPage`'s `inputBegan`), where one the site led the page to
    // during a `wait` before it was not.
    let inputBegan = false
    const opened = {
      ...openedPage,
      inputBegan: () => inputBegan,
      actionsToRun: () => actions !== undefined && !acted,
      readBy: deadline
    }
    if (
      navigation instanceof Page.NavigationError || navigation instanceof Page.PageCrashed ||
      navigation instanceof NoAnswer
    ) return yield* navigation
    if (navigation.response === undefined) {
      // Chrome's own error page, with no response, stands in for a document the browser could not load, as when
      // the page's script sends it on, once it has loaded, to an address its route cannot reach.
      if (navigation.errorPage) {
        const { networkError, url: unreachable } = yield* openedPage.snapshot()
        if (networkError !== undefined) return yield* couldNotLoad(unreachable, networkError)
      }
      // A response whose headers came, and whose document the page did not show in time, was still the site's answer.
      return navigation.loaded
        ? yield* new Internal({
          message: `${UrlNaming.named(url)} went on to a document without an HTTP response, such as a blank page`
        })
        : yield* noAnswerOf(url, opened.responded())
    }

    // A page read before its scripts filled it is `empty`: while the rules
    // wait, it is read again until it has words, once an attempt. A document
    // that is no HTML page, as a PDF, whose text is in its body, or an image,
    // runs no script to fill it, and Chrome's own error page runs nothing of
    // the site's. A request with actions or a wait condition says itself what
    // the page needs before it is read, so its page goes on to them at once,
    // with all of its time left for them.
    const contentWait = Effect.fn("Fetcher.contentWait")(function*(read: Read, seen: Seen) {
      if (
        actions !== undefined || ready !== undefined || read.verdict !== "empty" || !fillsItself(read.response) ||
        read.navigation.errorPage
      ) return read
      const contentBy = yield* plan.waitUntil("empty", false)
      return contentBy === undefined ? read : yield* waitForContent(request, opened, keep, read, contentBy, seen)
    })
    // The rules' waits on a document the attempt judged, the first or one that replaced the page during its
    // Screenshot, each as far as the attempt has not yet taken it: on it as empty; then, should it be or become
    // a block, on that, as a check in a frame of another site can pass after the page's own network has gone
    // quiet, where the navigation ends, and the page then replaces itself (Chrome's own error page runs nothing
    // of the site's, so it never does); then on the page a check that passed leads to, as empty. Gives the
    // document they end on; the stopwatch of the block, `blockedFor` when the attempt met one before, or one
    // started on this document's; and the block's clearance, timed as the page that replaced it is first
    // judged, before any wait on that page's own content (`clearedAt`).
    // A block the rules wait on, which the wait judges as it goes (`waitForCheck`).
    const waitedOn = (judgedRead: Read) =>
      isBlock(judgedRead.verdict) && !judgedRead.navigation.errorPage && plan.waitsAfter?.(judgedRead.verdict) === true
    // When a page that is no block, still loading, stops being waited for (`settledUnlessBlock`): at once with a
    // wait condition of the request's and no actions, since the condition tells itself when the page is ready; with
    // actions, after `actionsSettleShare` of the time left, so that the rest is left to them and to any condition
    // after them, as when a slow picture the actions do not need holds the page's load; and otherwise at the page's
    // deadline, as its navigation would have waited, its last read within half the time kept for reading and
    // rendering, so that a read the browser holds leaves the other half to the rendering. Judged every
    // `settleLookMs` as it goes, a page that turns out a block ends it at once, leaving what time is left to the
    // rules' next action.
    const settleBounds = Effect.map(Monotonic.now, (now): SettleBounds =>
      actions !== undefined
        ? { settleBy: Monotonic.after(now, (deadline - now) * actionsSettleShare), readBy: deadline }
        : request.waitFor !== undefined
        ? { settleBy: now, readBy: now }
        : { settleBy: deadline, readBy: Monotonic.after(deadline, request.timeoutMs * renderShare / 2) })
    // When a read of the page that a wait on a block of `verdict` began, and the browser holds, is given up
    // (`waitForCheck`): while an action of the rules could follow, after `answerShare` of the time left after the
    // wait, as a page's first answer is, so that the rest is left to that action, and `settleLookMs` past the
    // wait's end at least, so that the read the wait ends on can end; never past the page's deadline and half the
    // time kept for reading and rendering after it, which is the bound when no action could follow.
    const holdByOf = (verdict: VerdictName, waitEnds: Monotonic.Moment) => {
      const latest = Monotonic.after(deadline, request.timeoutMs * renderShare / 2)
      return plan.retryActionCanFollow(verdict)
        ? Monotonic.at(Math.min(
          latest,
          Math.max(waitEnds + Math.max(0, deadline - waitEnds) * answerShare, waitEnds + settleLookMs)
        ))
        : latest
    }
    // The documents already waited on until their network went idle, each at most once an attempt (`idleRead`).
    const idledOn = new Set<string>()
    // Whether `idleRead` waits on `read` (`waitsForIdle`), `drawn` should the Retry Rules' wait for its content
    // have just read it with words: never with actions or a wait condition, which say themselves when the page is
    // ready.
    const waitsOnNetwork = (read: Read, drawn = false) =>
      actions === undefined && ready === undefined && waitsForIdle(read, idledOn, drawn)
    // A page `waitsOnNetwork` takes is waited on until its network is idle, with no navigation under way, or until
    // its wait's bounds (`awaitNetworkIdle`), and judged again: an app that draws its page from data it asks for
    // after its load can hold two such requests open, and is read before it has drawn the page. The wait ends at
    // `idleBy`, `idleWaitMs` or `idleShare` of the page's time left, whichever comes first, unless a request of the
    // page's that can bring the data the app draws, any but a beacon or a preflight, is under way then; then at
    // `dataBy`, `idleWaitMs` or `dataShare` of that time, so that the share cuts no such request while the page's
    // time allows it. A document the page went on to meanwhile, as a check page's script that loads the same address
    // again leads to, is given bounds of its own (`documentBounds`), its read's included, from the first look after
    // its commit: as the wait ends on it, or, should the page commit it during the read after the wait or while a
    // document settles, at the next read or step of settling, or within `idlePollMs` while one runs, though the
    // browser holds the read; never ending before the end the wait it replaced had, `idleBy`, or `dataBy` should
    // such a request have kept it past `idleBy`. No read of a document the page has left by the read's end is taken:
    // the one it is on is read in its place (`committedRead`). It is given its time to settle (`settledUnlessBlock`)
    // until its own `idleBy`, as is each document it goes on to meanwhile, the last read's included, and waited on in
    // turn, should it be judged `ok` too and not idle, by bounds set again once it has settled, so that a document
    // that answers late in its first one's wait is not read before it has loaded, nor read at once once it has, nor
    // left unread for the bounds of the one before it; one of another Verdict is left to the Retry Rules' waits, as
    // any page judged so is. The reads after the waits end by `readBy`: while an
    // action of the Retry Rules could follow a Verdict other than `ok`, which a read after the wait may give,
    // after half the time left after `idleBy`, or after the wait should it have gone past it, so that the rest is
    // left to the rules' waits and actions; otherwise by the page's deadline. A read that does not end by then
    // leaves the page as the last judgement that ended. A page the Retry Rules' wait for content went on to
    // (`replaced`), or has just read with words in the document it read blank (`drawn`), judged `ok` before it had
    // loaded and its network gone quiet (`settlesFirst`), as an app that asks for its data after its load, is first
    // given its time to settle (`settledUnlessBlock`), by the same end, `idleBy`, and then waited on so should it
    // not be idle, even blank, as an app that clears its frame at its load while it asks for its data
    // (`blanksOnSettling`). A page that
    // wait has just read with words that had settled when it was read is waited on though it reads as idle, and its
    // first wait takes no reading of it as idle for its end until `drawnQuietMs` after it began, so that a request
    // for the data it draws, sent a moment after its frame, keeps that wait until its data has come; the same
    // bounds end it.
    const idleRead = Effect.fn("Fetcher.idleRead")(
      function*(read: Read, seen: Seen, replaced: boolean = false, drawn: boolean = false) {
        const settles = actions === undefined && ready === undefined && settlesFirst(read, replaced, drawn)
        if (!settles && !waitsOnNetwork(read, drawn)) return read
        const now = yield* Monotonic.now
        // The bounds of the wait on the document the page is on, and of its reads and its time to settle, set again
        // for each document the page commits, as soon as its commit is seen.
        const bounds = documentBounds(
          now,
          deadline,
          opened.snapshot.revision,
          read.navigation.revision,
          retriedVerdicts.some(plan.retryActionCanFollow)
        )
        const judgedAgain = Effect.suspend(() => judged(request, opened, keep))
        let current = read
        if (settles) {
          current = yield* bounds.taken(
            yield* settledUnlessBlock(bounds.committedRead(judgedAgain), opened.snapshot, read, bounds.renewed)
          )
          yield* seen(current)
        }
        // Until when a page just drawn reading as idle does not end its first wait; none for a later one, nor for a
        // page given its time to settle, which has then been read once its network went quiet, as a first read is.
        let idleFrom = drawn && !settles ? Monotonic.after(now, drawnQuietMs) : undefined
        // A page given its time to settle that went blank at its load, its data still to come, is waited on once
        // all the same (`blanksOnSettling`).
        let blanked = settles && blanksOnSettling(read, current, idledOn)
        while (blanked || waitsOnNetwork(current, idleFrom !== undefined)) {
          blanked = false
          const shown = current.navigation
          idledOn.add(shown.loaderId)
          const took = yield* Stopwatch.start
          const awaitingData = () => opened.snapshot.awaitingData(shown.loaderId)
          const { document, endedBy: ended } = yield* awaitNetworkIdle(
            opened.snapshot,
            shown,
            bounds.wait.bounds,
            awaitingData,
            idleFrom
          )
          idleFrom = undefined
          const waitedMs = Math.round(yield* took)
          // What ended the wait, as the wait said, and the bound that governed it.
          const endedBy = yield* bounds.waitEnded(ended, document.revision, yield* Monotonic.now)
          yield* logRecord("The page's network went idle, or its wait ended, so the attempt judges it again", {
            idle: ended === "idle",
            waitedMs,
            endedBy
          })
          const again = yield* judgedAfterWait(judgedAgain, opened.snapshot, bounds, seen)
          if (Option.isNone(again)) return yield* bounds.taken(current)
          current = yield* bounds.taken(again.value)
          // Its own wait on its network, by bounds set again once it has settled.
          if (current.navigation.loaderId !== shown.loaderId && waitsOnNetwork(current)) {
            bounds.waitAgain(yield* Monotonic.now)
          }
        }
        return current
      }
    )
    // The waits on a document as the attempt judged it: on its network, should it be judged `ok` (`idleRead`); on
    // its content, should it, or a page it goes on to meanwhile, be judged `empty` (`contentWait`); and on its
    // network again, should that wait end on a page judged `ok`, though it reads as idle then, so that an app
    // first read blank, and then read once it has drawn its frame, is read once its data has come; a page that wait
    // ends on, whether it went on to it or the page drew itself in place, is first given its time to settle, should
    // it be read before it had (`settlesFirst`). Each document is waited on so
    // once an attempt at most. A block either wait goes on to is given as it is, for the Retry Rules' wait on it
    // (`retryWaits`).
    const pageWaits = Effect.fn("Fetcher.pageWaits")(function*(read: Read, seen: Seen) {
      const waited = yield* idleRead(read, seen)
      const filled = yield* contentWait(waited, seen)
      return yield* idleRead(
        filled,
        seen,
        filled.navigation.loaderId !== waited.navigation.loaderId,
        waited.verdict === "empty" && filled.verdict !== "empty"
      )
    })
    const retryWaits = Effect.fn("Fetcher.retryWaits")(
      function*(judgedRead: Read, blockedFor: Stopwatch.Elapsed | undefined, seen: Seen = seenByNone) {
        // A block met before that this document cleared is timed now, as it is first judged.
        const clearedFirst = blockedFor !== undefined && !isBlock(judgedRead.verdict)
          ? yield* clearedAt(blockedFor, judgedRead)
          : undefined
        let read = yield* pageWaits(judgedRead, seen)
        const timing = blockedFor ?? (isBlock(read.verdict) ? yield* Stopwatch.start : undefined)
        const waitEnds = isBlock(read.verdict) && !read.navigation.errorPage
          ? yield* plan.waitUntil(read.verdict, Verdict.drawsACaptcha(read.drawnSizes))
          : undefined
        if (waitEnds !== undefined) {
          const holdBy = holdByOf(read.verdict, waitEnds)
          read = yield* waitForCheck(
            request,
            opened,
            keep,
            read,
            waitEnds,
            settleBounds,
            holdBy,
            seen,
            plan.drawnWaitExpired
          )
        }
        // Timed as the page that replaced the block is first judged, before any wait on its network or its content.
        const clearedBy = clearedFirst ?? (yield* clearedAt(timing, read))
        read = yield* pageWaits(read, seen)
        return { read, timing, clearedBy }
      }
    )
    let scripts: ReadonlyArray<ScriptResult> = []
    // The document judged right after the pause before the first action, when it was taken then (`pauseFirst`) and
    // that judgement lets the actions run (`pauseCreditedTo`): the one document whose first action takes no pause of
    // its own. Any other takes its own, as does a document the Retry Rules' wait clears, even one restored under the
    // block's own loader.
    let pausedOn: Protocol.Network.LoaderId | undefined
    const act = Effect.fn("Fetcher.act")(function*(page: Read, clearedAfterMs: number | undefined) {
      if (actions === undefined || acted) return page
      acted = true
      if (page.pdf) return yield* actionsUnreached(page.navigation.url, actions, 0, "pdf")
      const verdict = page.verdict
      scripts = yield* actions.run(
        deadline,
        Effect.sync(() => {
          inputBegan = true
        }).pipe(
          Effect.andThen(plan.inputBegins),
          Effect.andThen(
            beforeInput({
              verdict,
              pdf: page.pdf,
              inspected: page.inspected,
              ...(clearedAfterMs === undefined ? {} : { clearedAfterMs })
            })
          )
        ),
        { paused: pausedOn !== undefined && page.navigation.loaderId === pausedOn }
      )
      // The document the actions left, which may be another, a PDF or a block among them.
      return yield* judged(request, opened, keep)
    })
    // Up to its Screenshot, the attempt fails as soon as one of the Session's
    // targets is not set up, or the browser fails the page (`pageFailed`); its
    // Screenshot races that failure itself, so that a refused page that is
    // drawn stays refused (`withScreenshot`).
    const { taken, blockedFor } = yield* Effect.raceFirst(
      Effect.gen(function*() {
        // With Humanize and a first click, typing or scroll, the person's pause before that action is taken before the
        // page is judged, so that what the Verdict reads, and the Retry Rules act on, is the page that input then
        // reaches. A document other than the one the navigation ended on, which the page went to after it or during
        // the pause, is waited for as a page's own navigation is, until its network goes quiet.
        const pauseFirst = actions?.pauseFirst
        // A page judged as it drew a CAPTCHA, before it had settled, is judged at once, before any pause for the
        // request's input: as a block the rules wait on, which no input reaches, it goes on to the wait from there,
        // which judges it again once it has settled (`waitForCheck`).
        const drawnRead = openedPage.drawnFirst === true ? yield* judged(request, opened, keep) : undefined
        const judgedFirst = drawnRead !== undefined && waitedOn(drawnRead)
        const paused = !judgedFirst && pauseFirst !== undefined &&
          (yield* pauseBeforeJudging(opened.snapshot, pauseFirst, navigation.loaderId, deadline))
        let first = judgedFirst ? drawnRead : yield* judged(request, opened, keep)
        // Read as anything else, as when its CAPTCHA went before the read, it is judged again once it has loaded
        // and its network gone quiet, as its navigation would have waited for, so that no page is taken as it is
        // before then: a page that is no block within `settleBounds`, and any other until the page's deadline.
        if (openedPage.drawnFirst === true && !waitedOn(first)) {
          if (isBlock(first.verdict)) {
            yield* awaitOwnNavigation(opened.snapshot, undefined, "networkQuiet", deadline, true)
            first = yield* judged(request, opened, keep)
          } else {
            first = yield* settledUnlessBlock(
              Effect.suspend(() => judged(request, opened, keep)),
              opened.snapshot,
              first,
              Effect.succeed(yield* settleBounds)
            )
          }
        }
        pausedOn = pauseCreditedTo(paused, first)
        const { clearedBy, read, timing } = yield* retryWaits(first, undefined)
        return {
          taken: yield* readyToRead(request, opened, keep, read, ready, deadline, clearedBy, act),
          blockedFor: timing
        }
      }),
      pageFailed
    )
    const { read: shown, screenshot, clearedAfterMs: clearedDuringCapture } = yield* withScreenshot(
      request,
      opened,
      keep,
      taken.read,
      ready,
      deadline,
      blockedFor,
      act,
      retryWaits,
      pageFailed,
      plan.refused,
      plan.refusedAtLimit,
      plan.over
    )
    const { response, verdict } = shown
    yield* Effect.annotateCurrentSpan({ "fetch.status": response.status, "fetch.verdict": verdict })
    return {
      ...shown,
      screenshot,
      scripts,
      // Or a block a document replaced during the capture cleared. A page
      // that ends a block has cleared none, as far as its Playbook learns.
      clearedAfterMs: isBlock(verdict) ? undefined : taken.clearedAfterMs ?? clearedDuringCapture
    }
  })

  /**
   * Teaches the Site's Playbook how an attempt in `mode` ended, if it tells
   * anything of which Mode works at the Site ({@link verdictOf}), and counts
   * it in the Engine's metrics. A Playbook that cannot learn is logged, and
   * the Fetch goes on: its page is no worse for it. Its recording starts
   * nothing after `keptForAnswerMs` before `deadline`, the page's deadline,
   * or, for one that comes later, after `lateRecordingMs` from then, and the
   * attempt does not wait for it (`recordWithin`). A page that got no answer
   * at all is learned only once the network service of `session`'s browser
   * has answered (`Session.checkNetworkService`), its recording's time
   * counted from that answer (`recordOnceAsked`): one that stopped serving
   * gives every Site's page that silence, which is the Engine's, and counts
   * against no Site.
   */
  const learn = Effect.fn("Fetcher.learn")(function*(
    request: FetchRequest,
    deadline: Monotonic.Moment,
    mode: ResolvedMode,
    session: Session,
    exit: Exit.Exit<Learned, { readonly _tag: string }>
  ) {
    const verdict = verdictOf(exit)
    if (verdict === undefined) return
    const site = Site.of(request.url)
    const clearedAfterMs = Exit.isSuccess(exit) ? exit.value.clearedAfterMs : undefined
    // Every Mode shows a PDF or a text alike, so how much it shows tells nothing of which Mode works.
    const shownCharacters = Exit.isSuccess(exit) && !exit.value.pdf && exit.value.shownAsText === undefined
      ? exit.value.inspected?.signals.characters
      : undefined
    const record = playbooks.record({
      site,
      mode,
      verdict,
      ...(clearedAfterMs === undefined ? {} : { clearedAfterMs }),
      ...(shownCharacters === undefined ? {} : { shownCharacters })
    })
    if (siteAnswerOf(exit) !== "unanswered") {
      yield* Telemetry.recordAttempt({ site, mode, verdict })
      yield* recordWithin(record, deadline, recordings)
      return
    }
    yield* recordOnceAsked(
      Effect.flatMap(session.checkNetworkService, (checked) =>
        checked._tag === "Answered"
          ? Effect.as(Telemetry.recordAttempt({ site, mode, verdict }), true)
          : Effect.succeed(false)),
      record,
      deadline,
      recordings
    )
  })

  /**
   * Teaches the Site of `request` how a page's early read held
   * (`FetcherOptions.earlyReadMemory`), the page's `early` Markdown scored
   * when `mark` was taken: with `browser`, the Markdown of the browser's read
   * returned in its place, how much of it `early` holds; with none, or a
   * browser's read with no Markdown, only that a page was scored. Recorded
   * as an attempt is, the Fetch waiting for neither the browser's Markdown,
   * Content's reading of the two nor the recording, which all begin only once
   * `settled`, the Fetch's result settled, and whose time counts from when
   * Content has read the two (`recordOnceAsked`), so that a slow reading
   * takes none of it; a read Content could not make or set against the other
   * teaches as none does. A reset of the Site since `mark` keeps it from
   * landing (`Playbooks.recordEarlyRead`).
   */
  const rememberEarlyRead = Effect.fn("Fetcher.rememberEarlyRead")(function*(
    request: FetchRequest,
    deadline: Monotonic.Moment,
    settled: Effect.Effect<void>,
    mark: EarlyReadMark,
    early: string,
    browser: Effect.Effect<string | undefined> | undefined
  ) {
    const site = Site.of(request.url)
    let held: Content.CoverageRead = {}
    const compared = (markdown: string | undefined) =>
      markdown === undefined
        ? Effect.void
        : Effect.map(content.readCoverage({ early, browser: markdown }), (coverage) => {
          held = coverage
        })
    // Made and read once the Fetch's result has settled, never before, and after one turn of the scheduler, which runs
    // the caller's resumption with the result, scheduled by then, first: Content without workers works on the
    // Engine's own thread.
    const reading = settled.pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(browser === undefined ? Effect.void : Effect.ignore(Effect.flatMap(browser, compared))),
      Effect.as(true)
    )
    yield* recordOnceAsked(
      reading,
      Effect.suspend(() => playbooks.recordEarlyRead({ site, ...held }, mark)),
      deadline,
      recordings
    )
  })

  /**
   * The main document of `request`'s page whose `early` read was scored when
   * `mark` was taken (`ScoredDocument`), which teaches its Site once, as
   * `end`, its Fetch's, comes, unless it has by then.
   */
  const scoredDocumentOf = (
    request: FetchRequest,
    deadline: Monotonic.Moment,
    end: FetchEnd,
    requestId: string,
    early: string,
    mark: EarlyReadMark
  ): ScoredDocument => {
    let learned = false
    const learnOnce = (browser: Effect.Effect<string | undefined> | undefined) =>
      Effect.suspend(() => {
        if (learned) return Effect.void
        learned = true
        return rememberEarlyRead(request, deadline, end.settled, mark, early, browser)
      })
    end.atEnd(learnOnce(undefined))
    return { requestId, learn: learnOnce }
  }

  /**
   * Tells the Session's browser, when it is Xrio Browser, whether the
   * navigations of the Session's pages ignore Early Hints, within the time
   * left until `deadline`, and returns whether it answered in that time. Any
   * other Chrome does not know the setting and is not told, which counts as
   * in time.
   */
  const setEarlyHintsIgnored = Effect.fn("Fetcher.setEarlyHintsIgnored")(
    function*(session: Session, ignored: boolean, deadline: Monotonic.Moment) {
      if (!session.xrioBrowser) return true
      const left = Math.max(0, deadline - (yield* Monotonic.now))
      const answered = yield* BrowserContext.setEarlyHintsIgnored(session.browserContext, ignored).pipe(
        Effect.timeoutOption(Duration.millis(left))
      )
      return Option.isSome(answered)
    }
  )

  /**
   * Tells Xrio Browser that the navigations of the Session's pages act on
   * Early Hints again, within the time left until `deadline`, and returns
   * whether it did so in that time. A failure of the command, whether a
   * refusal, a closed connection or the connection's own time limit, is
   * logged as a warning with its reason. Both such a failure and an answer
   * that has not come by `deadline` count as not in time.
   */
  const clearEarlyHints = Effect.fn("Fetcher.clearEarlyHints")(function*(session: Session, deadline: Monotonic.Moment) {
    return yield* setEarlyHintsIgnored(session, false, deadline).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Xrio Browser did not clear the Session's Early Hints setting").pipe(
          Effect.annotateLogs({ session: session.id, reason: internalMessage(error) }),
          Effect.as(false)
        )
      )
    )
  })

  /**
   * In a browser that is not Xrio Browser, warns when a held page's site
   * sends a 103 (Early Hints): the browser acts on what it names, outside
   * DevTools, where the hold cannot stop it, preloading a resource it names
   * with `rel=preload` or `rel=modulepreload` and opening a connection it
   * names with `rel=preconnect`. So `http` Mode can send more than the
   * document's request, or open a connection it did not ask for. It warns once for the page, the
   * first 103, and so once for its Session, whose only held navigation it is:
   * a retry in `http` takes a new Session, and an escalation that keeps one
   * goes to a Mode that holds nothing. It listens from before the navigation
   * until that first 103, or the end of the page's scope.
   */
  const warnOfEarlyHints = Effect.fn("Fetcher.warnOfEarlyHints")(
    function*(session: Session, page: Page.Page, url: string) {
      if (session.xrioBrowser) return
      // A scope of the listener's own, closed at the first 103, so that no
      // later one is kept for a reader that has gone.
      const listening = yield* Scope.fork(yield* Scope.Scope)
      const hints = yield* page.listen("Network.responseReceivedEarlyHints").pipe(Scope.provide(listening))
      yield* hints.pipe(
        Stream.take(1),
        Stream.runForEach(() =>
          Effect.logWarning(
            "The site sent Early Hints, which this browser acts on outside DevTools: use Xrio Browser for http Mode to ignore them"
          ).pipe(
            Effect.annotateLogs({
              session: session.id,
              url: UrlNaming.named(url),
              reason:
                "the browser can preload or preconnect what a 103 names before the response the hold stops, and only Xrio Browser can be told not to"
            })
          )
        ),
        Effect.ensuring(Scope.close(listening, Exit.void)),
        Effect.forkScoped
      )
    }
  )

  /**
   * Opens the Session's page and navigates it to the request's URL held at
   * its response, in its turn among its Site's requests, by `deadline`:
   * `None` when no response came in time, `NoAnswer` when none came by the
   * time `plan` gives it, and `NoAnswer` with `answered` when a response of
   * the site's came, a redirect's included, and the page did not by
   * `deadline`. It tells the Site's limits how the site answered, as
   * `watchInTurn` does for a loaded page: the response once, as the held
   * response as its headers arrive, before its body, or as an error from
   * its headers as the network received them (`errorAsReceived`), whichever
   * of the two comes first, so that a short text error whose body stalls
   * before the hold gets it is told too; and no answer when the navigation
   * failed on the network, unless it failed on the Session's exit, which no
   * site saw. A navigation the browser could not load at all is returned,
   * for the attempt to fail with, and so is one stopped on a body past the
   * bound or on a redirect the attempt's `mayFollow` refused.
   */
  const holdIn = Effect.fn("Fetcher.holdIn")(
    function*(
      request: FetchRequest,
      session: Session,
      turn: Turn,
      deadline: Monotonic.Moment,
      plan: AttemptPlan,
      refused: (refusal: Refused) => void
    ) {
      yield* checkTimeLeft(request, turn)
      const page = yield* session.openPage
      // A body past the bound, or a redirect refused, once the hold has met
      // one: the attempt's end, though the browser's connection closes as its
      // request is failed.
      let stoppedOn: Refused | undefined
      // All that follows, the turn included, raced with the connection's
      // closing, so that a Session whose browser is gone takes no turn and
      // waits for nothing more.
      return yield* heldOrLost(
        Effect.gen(function*() {
          // Chrome acts on a 103 (Early Hints) before the final response: it
          // preloads and preconnects what the 103 names, outside DevTools, so the
          // hold cannot stop those requests. Xrio Browser is told to ignore Early
          // Hints in the Session's BrowserContext for this navigation alone, so
          // that a `headless` attempt an escalation makes in the same Session acts
          // on them as Chrome does. Any other Chrome is not told, and acts on them.
          const toldInTime = yield* setEarlyHintsIgnored(session, true, deadline)
          if (!toldInTime) return yield* noTimeLeft(request)
          yield* warnOfEarlyHints(session, page, request.url)
          // Subscribed before the navigation, so that none of its reports is missed.
          const received = yield* errorAsReceived(page)
          const responses = yield* Page.observeDocumentResponses(page)
          yield* startTurn(turn, connectionLost(session))
          let answered = false
          // The site's responses as the browser reports them, whatever their status, a redirect's included: the hold
          // gets a text one only once 1,024 bytes of its body, or its end, have come, as `errorAsReceived` says.
          const heard = responsesHeard(plan.responseCame)
          yield* Stream.runForEach(responses, () => heard.hear).pipe(Effect.forkChild)
          // The Site's limits are told of the response once, from whichever reads it first.
          const answer = answeredOnce(turn)
          // An error is the site's answer as its headers arrive, though the hold
          // gets a text one only once 1,024 bytes of its body, or its end, have
          // come, which a short body that stalls never brings: read beside the
          // hold, which goes on for whatever body comes.
          yield* received.pipe(
            Effect.flatMap((error) => {
              answered = true
              return answer(error.answer)
            }),
            Effect.forkChild
          )
          const judging = judgingTime()
          // The time left read now, once the page is open and the request has
          // started, so that the navigation ends by `deadline`.
          const navigation = Page.navigateHeld(page, request.url, {
            maxWait: Duration.millis(deadline - (yield* Monotonic.now)),
            ...(yield* arrivalFor(plan, session)),
            // As its headers arrive, so that a `Retry-After` holds the Site while its body still comes.
            onHeld: (response) => {
              answered = true
              return Effect.andThen(plan.responseCame, answer(respondedPaused(response)))
            },
            // Once interception is enabled, as the browser's connection takes the navigation's command.
            onNavigating: plan.pageAskedFor,
            onRefused: (refusal) => {
              stoppedOn = refusal
              refused(refusal)
            },
            ...judgingInTurn(plan.mayFollow, judging, () => {
              answered = true
            }),
            maxBodyBytes,
            // A file to download is told from its headers and as many of its first bytes as they leave it to,
            // and the rest of it never read: the Fetch refuses it from them alone (`attemptHeld`). Asked with
            // none, for a body its length says is past the bound, only one its headers alone tell is a file to
            // download is not kept, and any other is refused by its length at once, rather than waiting for
            // bytes that would tell it apart from a page or a PDF.
            keepRest: {
              startBytes: (response) => Content.bytesToTell(response.headers),
              keep: (response, start) =>
                start.length === 0 && Content.bytesToTell(response.headers) > 0
                  ? true
                  : !Content.isDownload({ body: start, headers: response.headers })
            }
          }).pipe(Effect.catchTag(["NavigationError", "BodyTooLarge", "RedirectRefused"], Effect.succeed))
          const answerBy = yield* answerByOf(plan, deadline)
          // The setting stays on after the hold: an escalation that keeps the
          // Session clears it first (`underRetryRules`), and any other end of the
          // attempt closes the Session with it.
          const held = yield* answeredBy(
            page,
            { navigation, answered: () => answered, responded: () => answered || heard.came() },
            request.url,
            answerBy,
            judging
          )
          if (held instanceof Page.NavigationError && !failedOnItsExit(held)) {
            yield* turn.answered({ _tag: "NoResponse" })
          }
          // The site answered, and its page did not come in time.
          if (Option.isOption(held) && Option.isNone(held) && (answered || heard.came())) {
            return new NoAnswer({ url: request.url, answered: true })
          }
          return held
        }),
        connectionLost(session),
        () => stoppedOn
      )
    }
  )

  /**
   * Reads the response a held navigation reached as a page and judges it as
   * sent: nothing of it ran, so a refusal cannot replace itself. A PDF is
   * read as the HTML made of its text. A navigation the browser could not
   * load fails with its error, one that got no answer with `NoAnswer`, a body
   * longer than the Fetcher reads with `BodyTooLarge`, a redirect the
   * attempt's `mayFollow` refused with `Page.RedirectRefused`, a file to
   * download with `FileToDownload`, and text whose `<pre>` document, as a
   * browser shows it, would be longer than the HTML Content parses with
   * `TextTooLong`, before its Verdict is read; the Fetch's last step words
   * those two for its caller. A response that is no page fails with
   * `NotAPage` unless it is a refusal, judged as a page that shows nothing
   * and returned as one, as any block is. A refusal settles the Fetch
   * through `refused` as soon as it is judged, so that a time limit reached
   * as the Playbook learns of it, or as its Session closes, still says what
   * the site did. It is judged as led to from `askedFor`, the address the
   * Fetch asked for, or none once the caller's own input has begun
   * (`Verdict.Attempt`'s `askedFor`).
   */
  const attemptHeld = Effect.fn("Fetcher.attemptHeld")(
    function*(
      request: FetchRequest,
      askedFor: string | undefined,
      held:
        | Option.Option<Page.HeldResponse>
        | Page.NavigationError
        | Page.BodyTooLarge
        | Page.RedirectRefused
        | NoAnswer,
      keep: KeepRead,
      refused: AttemptPlan["refused"]
    ) {
      if (!Option.isOption(held)) return yield* held
      if (Option.isNone(held)) return yield* new NoAnswer({ url: request.url })
      const { url, status, body } = held.value
      const headers = joinedHeaders(held.value.headers)
      const served = Content.readServed({ body, headers: held.value.headers })
      // Named by the type its first bytes give, or, for an attachment its headers alone tell, none of whose
      // bytes were read, by the type it was sent as (`Content.bytesToTell`).
      if (served._tag === "Download") return yield* new FileToDownload({ url, mediaType: served.mediaType })
      // A response that is no page is judged as a page that shows nothing,
      // so that a refusal a site serves as an image, say, is a block as any
      // thin refusal is, which the Retry Rules meet with a new Session.
      const html = served._tag === "Pdf"
        ? yield* content.readPdf(body)
        : served._tag === "NotAPage"
        ? ""
        : served.html
      if (html === undefined) return yield* new TextTooLong({ url })
      // A page shown in a `<pre>` is counted for `rawHtml` as the text the
      // result holds, not as the document made of it.
      const source = served._tag === "Page" && served.text !== html
        ? { html, url, rawHtml: served.text }
        : { html, url }
      // `http` Mode lays nothing out, so nothing is drawn.
      const ledFrom = served._tag === "Page" ? askedForAPage(served.mediaType, askedFor) : undefined
      // A PDF is judged by the HTML made of its text, but is no HTML page.
      const mimeType = served._tag === "Pdf" ? "application/pdf" : served.mediaType
      const { verdict, inspected } = yield* keep(inspect(source, ledFrom, { status, headers, mimeType }, "http", []))
      yield* Effect.annotateCurrentSpan({ "fetch.status": status, "fetch.verdict": verdict })
      if (isBlock(verdict)) yield* refused({ url, status, verdict })
      if (served._tag === "NotAPage") {
        if (!isBlock(verdict)) return yield* new NotAPage({ url, mediaType: served.mediaType })
        const refusal: Fetched = { url, status, verdict, inspected, drawing: readAsServed, pdf: false, noPage: true }
        return refusal
      }
      const fetched: Fetched = {
        url,
        status,
        verdict,
        inspected,
        drawing: readAsServed,
        pdf: served._tag === "Pdf",
        ...(served._tag === "Page" && served.shownAsText ? { shownAsText: true as const } : {}),
        ...(served._tag === "Page" && !fillsItself({ mimeType: served.mediaType }) ? { noFrame: true as const } : {})
      }
      return fetched
    }
  )

  /**
   * An attempt in a browser Mode, `headless` or `headed`: the page its
   * Session loads, judged; or a response the page did not get, held at its
   * response as `http` Mode holds one, and read as one: as the first
   * document, a PDF Chrome would save as a file, or a file to download; and
   * wherever the page met it, on its first document or one it went on to, as
   * by a click, a body read that could not be handed back, whose result's
   * `meta.mode` is then `http`, since no script of it ran. That, a body
   * longer than the Fetcher reads, and a redirect the attempt's `mayFollow`
   * refused, wherever the page met it, end the attempt at once, its waits and
   * actions with it. Its Site's Playbook and the Engine's metrics learn how
   * the page ended before the request's input, when it sent any, as the Retry
   * Rules act on it: what the page did after is the caller's input's doing,
   * which may take it to a page of another Site, or to a refusal of its own.
   */
  const loadedPage = (
    request: FetchRequest,
    deadline: Monotonic.Moment,
    keep: KeepRead,
    mode: "headless" | "headed",
    refused: (refusal: Refused) => void,
    loadStartedAt: Monotonic.Moment
  ) =>
    Effect.fn("Fetcher.loadedPage")(function*(session: Session, turn: Turn, plan: AttemptPlan) {
      let beforeInput: Learned | undefined
      // How the attempt ended, learned once (`learnedOnce`), and while its two reads race, of the read returned.
      const learning = learnedOnce(
        (exit: Exit.Exit<Learned, { readonly _tag: string }>) => learn(request, deadline, mode, session, exit),
        () => beforeInput
      )
      const learnOnce = <A extends Learned, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
        learning.learn(exit)
      /**
       * A complete read of the page, returned as the attempt's page, read as
       * `http` Mode reads a body, in the Mode its read says (`readAs`): its
       * parse made the Fetch's latest read, and the Site's Playbook taught,
       * as the read the attempt returns, that the attempt's Mode got a page
       * judged `ok`, without how much it shows, since no browser drew what
       * was read. Its log line says when it was returned, from when its
       * document began to be read.
       */
      const servedComplete = Effect.fn("Fetcher.servedComplete")(function*(read: CompleteRead) {
        yield* read.kept
        yield* learning.picked(Exit.succeed<Learned>({ verdict: "ok", pdf: false }))
        yield* Effect.annotateCurrentSpan({ "fetch.status": read.status, "fetch.verdict": "ok" })
        yield* logRecord("The attempt returns the complete read of the page's main document", {
          returnedAfterMs: Math.round((yield* Monotonic.now) - read.startedAt)
        })
        const fetched: Fetched = {
          url: read.url,
          status: read.status,
          verdict: "ok",
          inspected: read.inspected,
          drawing: readAsServed,
          rendered: read.rendered,
          pdf: false,
          ...(read.readAs === undefined ? {} : { readAs: read.readAs }),
          ...(read.shownAsText === undefined ? {} : { shownAsText: read.shownAsText }),
          ...(read.noFrame === undefined ? {} : { noFrame: read.noFrame })
        }
        return fetched
      })
      const navigated = yield* whileSetUp(
        session,
        navigateIn(request, session, turn, deadline, plan, mode, keep, refused, loadStartedAt)
      )
      if ("served" in navigated) return yield* servedComplete(navigated.served)
      const loaded = navigated
      const { actions, bodies, ready } = loaded
      // Which of the actions has begun, whether it has sent its input, and whether all have ended.
      let running: number | undefined
      let sentInput = false
      let actionsEnded = false
      /**
       * The page of a response the page did not get, judged as sent. A
       * refusal is the page it is, which ends the attempt before any action,
       * as in a page Chrome shows. Otherwise the actions that did not lead to
       * it do not reach it: the one running when it came, unless that one sent
       * the input that led to it, and those after; the first of them fails. A
       * wait condition cannot be checked on it unless it is a PDF, which it
       * holds on as on a PDF shown. One read to be handed back was read as
       * `http` Mode reads a body, which its result says.
       */
      const notGot = Effect.fn("Fetcher.notGot")(function*(response: Page.Stop) {
        if (response instanceof Page.BodyTooLarge || response instanceof Page.RedirectRefused) {
          if (beforeInput !== undefined) yield* learnOnce(Exit.succeed<Learned>(beforeInput))
          return yield* response
        }
        const readAs = pdfReading(response) === "read" ? { readAs: "http" as const } : {}
        // The action running led here only if it had sent its input.
        const next = actions === undefined || actionsEnded
          ? undefined
          : running === undefined
          ? 0
          : sentInput
          ? running + 1
          : running
        return yield* whileSetUp(
          session,
          Effect.raceFirst(
            // Led to by the caller's input once it has begun, as `beforeInput` is set when it does.
            attemptHeld(
              request,
              beforeInput === undefined ? request.url : undefined,
              Option.some(response),
              keep,
              plan.refused
            ),
            browserLost(session, loaded.snapshot)
          )
        ).pipe(
          Effect.flatMap((page): Effect.Effect<Fetched, ActionFailed | InvalidRequest> => {
            // What the scripts returned, as they stand, which the result carries as any page's does, a refused
            // one's included.
            const scripts = actions?.scripts() ?? []
            if (isBlock(page.verdict)) return Effect.succeed({ ...page, ...readAs, scripts })
            const why: Unreached = page.pdf ? "pdf" : "notGiven"
            if (actions !== undefined && next !== undefined && next < actions.descriptions.length) {
              return actionsUnreached(response.url, actions, next, why)
            }
            if (!page.pdf && ready !== undefined) {
              return Effect.fail(
                new InvalidRequest({
                  message: `${UrlNaming.named(response.url)} ${
                    unreachedReason(why)
                  }: ${ready.description} cannot be checked`
                })
              )
            }
            return Effect.succeed({ ...page, ...readAs, scripts })
          }),
          Effect.onExit(learnOnce)
        )
      })
      // Holding the response fails the navigation, which then has nothing more to say, and so does refusing it.
      const firstNavigation = loaded.navigation
      if (isStoppedFirst(firstNavigation)) return yield* notGot(firstNavigation.response)
      // A body past the bound whose failing the browser refused is not this
      // navigation's, but one a newer navigation replaced: only one stopped,
      // or held for this navigation's own loader, is. One held for another
      // loader, as one whose hand-back and failing the browser both refused,
      // leaves the navigation's error as it is.
      if (firstNavigation instanceof Page.NavigationError) {
        const { loaderId } = firstNavigation
        const first = loaded.end.get().pipe(
          Option.orElse(() => loaderId === undefined ? Option.none() : bodies.heldOf(loaderId))
        )
        if (Option.isSome(first)) return yield* notGot(first.value)
      }
      // The actions, telling which has begun and when all have ended.
      const followed: Action.Prepared | undefined = actions === undefined ? undefined : {
        ...actions,
        run: (actionsDeadline, beforeInputRuns, options) =>
          actions.run(actionsDeadline, beforeInputRuns, {
            ...options,
            onStep: (index, reached) => {
              running = index
              sentInput = reached === "sent"
            }
          }).pipe(Effect.tap(() =>
            Effect.sync(() => {
              actionsEnded = true
            })
          ))
      }
      // The attempt, ended as soon as the page meets a response it does not
      // get, its body read. It races the Session's set-up failure, and the
      // browser's failure of the page, itself (`attempt`), so that a refused
      // page whose drawing either ends stays refused.
      const attempted = endAttempt(
        bodies,
        loaded.end,
        attempt(
          request,
          { ...loaded, navigation: firstNavigation, actions: followed },
          plan,
          deadline,
          keep,
          (page) =>
            Effect.sync(() => {
              beforeInput = page
            }),
          Effect.raceFirst(session.failed, browserLost(session, loaded.snapshot))
        ),
        deadline,
        learnOnce,
        notGot
      )
      // A complete read decided after the navigation's answer races the
      // browser's whole read of the page (`firstRead`). The Playbook learns the
      // read returned: the browser's end, kept as it came, once the race has
      // given the browser's read, as it ended, failed or not.
      const raced = loaded.completeRead === undefined
        ? yield* attempted
        : yield* learning.racing.pipe(
          Effect.andThen(firstRead(attempted, loaded.completeRead)),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value._tag === "Complete" ? Effect.void : learning.picked()
          ),
          Effect.map((first) => first._tag === "Browser" ? first.read : first)
        )
      if (raced._tag === "Complete") {
        yield* stopLoadingNow(loaded.page)
        return yield* servedComplete(raced.read)
      }
      const ended = raced
      if (ended._tag === "NotGot") return ended.value
      const { navigation, pdf, response, shownResponse, verdict, inspected, screenshot, scripts, frame, source } =
        ended.value
      // Only the browser's read of the scored document itself, judged `ok`, is set against its read, once the Fetch
      // has rendered it: the same document, whatever address it has given itself since, and not a frame's. Any other
      // end of a scored attempt is left to the Fetch's end to teach (`FetchEnd`).
      const scoredNow = loaded.completeRead?.scored()
      const scored = scoredNow !== undefined && verdict === "ok" && frame === undefined &&
          navigation.loaderId === scoredNow.requestId
        ? { learn: scoredNow.learn, source }
        : undefined
      const fetched: Fetched = {
        url: navigation.url,
        status: response.status,
        verdict,
        inspected,
        ...(scored === undefined ? {} : { scored }),
        // Asked of the page as it was read, at the render, while the attempt's page is open: of the frame that fills it
        // where that frame's document was read. A PDF, whose page is the viewer's, gives nothing.
        drawing: {
          _tag: "Browser",
          drawn: (drawnBy) =>
            pdf
              ? Effect.succeed(undefined)
              : frame === undefined
              ? DrawnPage.drawnOn(loaded.page, loaded.snapshot, navigation, drawnBytes, drawnBy)
              : DrawnPage.drawnOnFrame(
                loaded.page,
                loaded.snapshot,
                navigation,
                frame,
                loaded.frameTarget,
                drawnBytes,
                drawnBy
              )
        },
        pdf,
        screenshot,
        scripts,
        ...(fillsItself(response) ? {} : { notHtml: true as const }),
        // The document the result is made from, the frame's own where one fills the page.
        ...(fillsItself(shownResponse) ? {} : { noFrame: true as const })
      }
      return fetched
    })

  /** An attempt in `http` Mode: the page its Session's navigation held at its response gives, judged. */
  const heldPage = (
    request: FetchRequest,
    deadline: Monotonic.Moment,
    keep: KeepRead,
    refused: (refusal: Refused) => void
  ) =>
    Effect.fn("Fetcher.heldPage")(function*(session: Session, turn: Turn, plan: AttemptPlan) {
      const held = yield* whileSetUp(session, holdIn(request, session, turn, deadline, plan, refused))
      const fetched: Fetched = yield* whileSetUp(session, attemptHeld(request, request.url, held, keep, plan.refused))
        .pipe(
          Effect.onExit((exit) => learn(request, deadline, "http", session, exit))
        )
      return fetched
    })

  /** How an attempt of either Mode can fail. */
  type AttemptError =
    | Effect.Error<ReturnType<ReturnType<typeof loadedPage>>>
    | Effect.Error<ReturnType<ReturnType<typeof heldPage>>>

  /**
   * The Modes a Fetch's attempts may run in: the Mode the request names alone,
   * so that it is never escalated; or, in `auto`, from `headless`, or the
   * Site's pinned Mode, or, for a request that lets `auto` read the page in
   * `http` (`httpInAuto`), from the Mode its Site's Playbook starts it in
   * (`Playbooks.startingMode`), up through the Modes `auto` escalates through
   * ({@link autoModesFrom}). A request with a wait condition, actions or a
   * Screenshot that would start in `http` starts in `headless` instead, since
   * only a browser Mode renders the page it waits on, acts on or draws; a pin
   * to `headed` holds for it. A Playbook that cannot be read is logged, and the
   * Fetch starts in `headless`, as it would with no Playbook, but for a Site
   * pinned to `headed`, which starts there, as the refusal before the cache
   * reads its pin.
   */
  const modesOf = Effect.fn("Fetcher.modesOf")(function*(request: FetchRequest): Effect.fn.Return<ModeLadder> {
    if (request.mode !== "auto") return [request.mode]
    const site = Site.of(request.url)
    const pinned = playbooks.pinnedMode(site)
    // Without the caller's leave, the Site's attempts are not read and nothing
    // probes: only a pin, the Engine operator's own choice, starts in http.
    const read = request.httpInAuto ? yield* Effect.result(playbooks.startingMode(site)) : undefined
    // A pin comes from the settings, not the database, so it is known when the attempts cannot be read: a pin
    // to `headed` holds then, as the refusal before the cache reads it, and any other starts in `headless`.
    const expected = read === undefined
      ? pinned ?? "headless"
      : Result.isSuccess(read)
      ? read.success
      : pinned === "headed"
      ? "headed"
      : "headless"
    const rendered = request.waitFor !== undefined || request.actions !== undefined || request.screenshot !== undefined
    const start = expected === "http" && rendered ? "headless" : expected
    if (read !== undefined && Result.isFailure(read)) {
      yield* Effect.logWarning(`The Site's Playbook could not be read, so the Fetch starts in ${start}`).pipe(
        Effect.annotateLogs({ reason: read.failure.reason })
      )
    }
    return autoModesFrom(start, pool.headedOutOfSight)
  })

  /**
   * The `meta` that says how a Fetch whose attempts reached `progress` ran,
   * once one of them began, none before: what every Session it prepared has
   * used, read as the Fetch ends: each that has closed by then as it closed,
   * and each still open or closing, as one whose preparation was given up or
   * one of a Fetch whose own time ran out, which closes after the Fetch, as
   * it is then; and its time until then.
   */
  const metaAfter = Effect.fn("Fetcher.metaAfter")(
    function*(progress: Progress, elapsed: Effect.Effect<number>) {
      const began = progress.began
      if (began === undefined) return undefined
      // Read before the total, as a result's are.
      const used = yield* usedIn(progress)
      const meta: FailureMeta = {
        mode: began.mode,
        session: metaSessionOf(began.session),
        attempts: began.attempt,
        timingsMs: { total: yield* elapsed },
        cost: Cost.priced(used, rates, { direct: pool.direct })
      }
      return meta
    }
  )

  /**
   * Fails with `error`, which ends a Fetch whose attempts reached `progress`,
   * and, once one of them began, with the `meta` that says how the Fetch ran
   * (`metaAfter`).
   */
  const failedAfter = Effect.fn("Fetcher.failedAfter")(
    function*(error: ErrorAfterAttempts, progress: Progress, elapsed: Effect.Effect<number>) {
      const meta = yield* metaAfter(progress, elapsed)
      return yield* Effect.fail(meta === undefined ? error : yield* withMeta(error, meta))
    }
  )

  /**
   * Fails with `RedirectStopped` for `refused`, a redirect that `mayFollow`
   * refused, which ended a Fetch whose attempts reached `progress`, with the
   * `meta` that says how the Fetch ran (`metaAfter`), so that its caller
   * gives its judge's failure with it (`withRedirectJudge`).
   */
  const refusedAfter = Effect.fn("Fetcher.refusedAfter")(
    function*(refused: Page.RedirectRefused, progress: Progress, elapsed: Effect.Effect<number>) {
      const meta = yield* metaAfter(progress, elapsed)
      return yield* new RedirectStopped({ requestId: refused.requestId, ...(meta === undefined ? {} : { meta }) })
    }
  )

  // The Fetch, whose first attempt's lack of a turn in time fails as
  // `whenNoTurn` says: `fetch` and `fetchUnlessHeld` each give their own error.
  // A redirect `mayFollow` refuses that leads to an http or https URL ends it
  // with `RedirectStopped`, with the Fetch's `meta`, for its caller to give
  // its judge's error with it (`withRedirectJudge`); one that leads
  // elsewhere, which its judge is never asked of, with `NavigationFailed`.
  // A page it was served and refuses to read ends it with the error
  // `pageRefused` makes of it, and with `InvalidRequest` when none is given
  // (`RefusedPageOptions`).
  const run = Effect.fn("Fetcher.fetch")(function*<E, P>(
    request: FetchRequest,
    requestId: string,
    whenNoTurn: (error: NoTurnInTime) => Effect.Effect<never, E>,
    mayFollow: AttemptPlan["mayFollow"],
    pageRefused: RefusedPageOptions<P>["pageRefused"],
    lent: LentSession | undefined,
    endsBy: Monotonic.Moment | undefined
  ) {
    const elapsed = yield* Stopwatch.start
    const { timeoutMs, url } = request
    yield* Effect.annotateCurrentSpan({ "fetch.requestId": requestId, "fetch.host": new URL(url).hostname })

    yield* checkRequest(request, guard)
    yield* checkReferer(request, pool)
    // Before the cache, so that a request in headed, or one in auto for a
    // Site pinned to it, is refused alike whether a result is kept for it or
    // not, as the command line refuses the first.
    const headed = request.mode === "headed"
      || (request.mode === "auto" && playbooks.pinnedMode(Site.of(url)) === "headed")
    yield* pool.refuseHeaded(headed).pipe(Effect.mapError(headedRefused))

    // Kept outside the live load, which its time limit can stop anywhere, for the `meta` of an error it ends with.
    const progress = noProgress()
    const fetched = (
      settle: (blocked: Blocked | undefined) => Effect.Effect<void>,
      limit: TimeLimit.TimeLimit,
      refuseAtLimit: (refusal: () => InvalidRequest | undefined) => Effect.Effect<void>,
      refuse: (refusal: Refused) => void,
      stoppingAtLimit: (stopping: () => Refused | undefined) => Effect.Effect<void>
    ) =>
      Effect.scoped(Effect.gen(function*() {
        // A load that finds none of its time left as it starts, in the step
        // its first work runs in, as when the thread was held after the time
        // limit's own check, loads nothing: the timer, due, ends it.
        if (limit.isOver()) return yield* Effect.never
        // The page's time counts from the live load's start, after any look
        // into the cache, as `timeoutMs` does. `total` counts from the Fetch's
        // start to its result, but not the time the cache then takes to keep it.
        const loadStartedAt = yield* Monotonic.now
        // The page's, by `endsBy` too when given (`pageDeadlineBy`), which
        // every attempt's turn is checked against.
        const deadline = endsBy === undefined
          ? pageDeadline(request, loadStartedAt)
          : Monotonic.at(Math.min(pageDeadline(request, loadStartedAt), pageDeadlineBy(request, endsBy)))
        const keep = latestReadIn(yield* Scope.Scope)
        const load = (mode: ResolvedMode): (
          session: Session,
          turn: Turn,
          plan: AttemptPlan
        ) => Effect.Effect<Fetched, AttemptError, Scope.Scope> =>
        (session, turn, plan) => {
          // Each attempt that starts unsettles the Fetch; its page, once known
          // to be refused, settles the Fetch on that refusal at once.
          const each: (
            session: Session,
            turn: Turn,
            plan: AttemptPlan
          ) => Effect.Effect<Fetched, AttemptError, Scope.Scope> = mode === "http"
            ? heldPage(request, deadline, keep, refuse)
            : loadedPage(request, deadline, keep, mode, refuse, loadStartedAt)
          const refused = (refusal: Refusal | undefined) =>
            settle(
              refusal === undefined
                ? undefined
                : new Blocked({
                  message: refusalMessage(refusal),
                  verdict: refusal.verdict,
                  status: refusal.status,
                  attempts: plan.attempt
                })
            )
          // Unsettled once the attempt's turn has started, so that one that
          // never starts leaves the Fetch on the refusal before it; and so is
          // an earlier attempt's Screenshot refusal. An attempt whose turn
          // starts with none of the Fetch's time left goes no further, and
          // asks its Site for nothing: the timer, due, ends it.
          const started: Turn = {
            ...turn,
            start: Effect.andThen(
              turn.start,
              Effect.suspend(() =>
                limit.isOver()
                  ? Effect.never
                  : Effect.asVoid(Effect.all([settle(undefined), refuseAtLimit(() => undefined)]))
              )
            )
          }
          // An earlier attempt's refusal still being stopped on is forgotten as
          // this one is planned, before it names its own, which its turn's
          // start then leaves in place.
          return Effect.andThen(
            stoppingAtLimit(() => undefined),
            each(session, started, {
              ...plan,
              refused,
              refusedAtLimit: refuseAtLimit,
              stoppingAtLimit,
              over: limit.isOver,
              mayFollow
            })
          )
        }
        const { outcome, session, mode, attempts } = yield* underRetryRules(
          request,
          loadStartedAt,
          deadline,
          yield* modesOf(request),
          load,
          retryVerdictOf,
          failedAttemptInTheBrowser,
          siteAnswerOf,
          limit,
          progress,
          lent
        )
        const page = yield* outcome
        const { verdict } = page
        if (isBlock(verdict)) {
          // A block counts every attempt the Fetch made, not the last alone.
          const refusal = {
            message: refusalMessage(page),
            verdict,
            status: page.status,
            attempts
          }
          // Settled on before the page is rendered and the Sessions close, so
          // that a time limit reached meanwhile still says what the site did.
          const blocked = new Blocked(refusal)
          yield* settle(blocked)
          if (!request.blockedPage) return yield* blocked
          const refused = new Blocked({
            ...refusal,
            ...(yield* refusedPageOf(request, page, refusedPageDeadline(request, loadStartedAt), endsBy))
          })
          yield* settle(refused)
          return yield* refused
        }
        const { data, warnings: rendered } = yield* dataOf(
          request,
          page,
          drawnRegionDeadline(request, loadStartedAt, endsBy)
        )
        // The browser's read's Markdown, rendered apart from the result once the Fetch's result has settled, whatever
        // the Formats, and with no region around the page's heading, which only the open page's drawing gives: so that
        // it is read as the early read is, which no browser drew, and alike for every request. A render that fails, as
        // for a read too long for one result, leaves the coverage unknown. A result that fails to render teaches its
        // Site as the Fetch ends that the page was scored.
        if (page.scored !== undefined) {
          yield* page.scored.learn(
            content.render(page.scored.source, {
              formats: ["markdown"],
              fullPage: request.fullPage || page.pdf,
              mode: "headless"
            }).pipe(Effect.map((formats) => formats.markdown), Effect.orElseSucceed(() => undefined))
          )
        }
        const warnings = warningsOf(page, rendered)
        // Read before the total, so that Sessions one after another never count more time than the Fetch took.
        const used = yield* usedIn(progress)
        const meta: Meta = {
          requestId,
          status: page.status,
          verdict,
          // The Mode that read the page: `http` for one a browser Mode read as `http` Mode reads a body.
          mode: page.readAs ?? mode,
          session: metaSessionOf(session),
          cached: false,
          attempts,
          timingsMs: { total: yield* elapsed },
          cost: used,
          ...(warnings.length === 0 ? {} : { warnings })
        }
        const result: FetchResponse = { data, meta }
        return result
      }))

    // The time limit is the page's: a result loaded in time is returned
    // whether or not the cache then keeps it. A result from the cache loads
    // no page, so it takes no turn of its Site. It ends by `endsBy` too, when
    // that comes first.
    const live = withinTimeLimit(timeoutMs, stoppedLoads, fetched, endsBy)
    // What the Fetch's scored pages teach their Sites waits for its result to settle, however it ends (`FetchEnd`).
    const { end, ended } = makeFetchEnd()
    return yield* cache.through(request, { requestId, elapsed }, live).pipe(
      // Priced as returned, whether loaded or cached, and never as kept.
      Effect.map((response): FetchResponse => ({
        ...response,
        meta: { ...response.meta, cost: Cost.priced(response.meta.cost, rates, { direct: pool.direct }) }
      })),
      Effect.catchTag("NavigationError", (error) =>
        Effect.fail(
          error.download
            ? new FileToDownload({ url })
            : new NavigationFailed({
              message: `${UrlNaming.named(url)} could not be loaded: ${errorName(error.reason)}`,
              reason: errorName(error.reason)
            })
        )),
      Effect.catchTag(
        "PageCrashed",
        (error) => Effect.fail(rendererCrashed(error))
      ),
      Effect.catchTags({
        NoAnswer: (error) =>
          error.answered
            ? Effect.fail(
              new Timeout({
                // Whether the site answered, by the fact the Retry Rules read, and nothing of what came after a
                // redirect, which rests on the order of the browser's reports.
                message: `${UrlNaming.named(error.url)} answered, but its page did not come in time`,
                timeoutMs
              })
            )
            : siteSilentOrBrowserStalled(
              progress,
              new Timeout({ message: `${UrlNaming.named(error.url)} did not answer in time`, timeoutMs })
            ),
        // The first attempt had no time left for its page.
        NotBegun: (error) => Effect.fail(new Timeout({ message: error.message, timeoutMs })),
        // The first attempt's Session was not prepared in the page's time.
        NotPrepared: (error) => Effect.fail(new Timeout({ message: error.message, timeoutMs })),
        ActionOutOfTime: (error) =>
          Effect.fail(
            new Timeout({
              message: `${UrlNaming.named(url)}: ${error.action} did not end within the page's time`,
              timeoutMs
            })
          ),
        KeptTakingAway: (error) =>
          Effect.fail(
            new Timeout({
              message: `${UrlNaming.named(error.url)} went on replacing ${
                replacedOf(error.taken)
              } as it was read, for the whole of the page's time, so no read of it ended`,
              timeoutMs
            })
          ),
        NotRead: (error) =>
          Effect.fail(
            new Timeout({
              message: `${
                UrlNaming.named(error.url)
              } went on to another document, and no read of it ended within the page's time`,
              timeoutMs
            })
          ),
        NotReady: (error) =>
          Effect.fail(
            new Timeout({
              message: `${
                UrlNaming.named(error.url)
              } was not ready in time: the wait for ${error.condition} did not end within the page's time${
                error.taken === undefined
                  ? ""
                  : `, as the page went on replacing ${replacedOf(error.taken)} as it was checked`
              }`,
              timeoutMs
            })
          ),
        InvalidSelector: (error) => Effect.fail(new InvalidRequest({ message: selectorRefused(error) })),
        // The browser's reason can quote the code, which traces must not record: it goes apart from the message.
        InvalidScript: (error) =>
          Effect.fail(
            new InvalidRequest({
              message: `The browser cannot read the code of ${error.action}; scriptError says why`,
              scriptError: cutScriptError(error.reason)
            })
          )
      }),
      Effect.catchTag(
        "NotHeld",
        () => Effect.fail(new Internal({ message: `The browser loaded ${UrlNaming.named(url)} instead of holding it` }))
      ),
      Effect.catchTag("UnreadableContent", internal),
      Effect.catchTag(
        "RedirectRefused",
        (error): Effect.Effect<never, Page.RedirectRefused | NavigationFailed> =>
          webUrlOf(error.target) === undefined ? Effect.fail(redirectNotFollowed(error)) : Effect.fail(error)
      ),
      Effect.catchTag("ScreenshotTooLong", () => Effect.fail(screenshotTooLong(url))),
      Effect.catchTags(failures()),
      Effect.catch((error): Effect.Effect<never, FetchError | E | RedirectStopped | P> => {
        switch (error._tag) {
          // A page with no turn ends its Fetch only when no attempt began, so it has nothing to report.
          case "NoTurnInTime":
            return whenNoTurn(error)
          case "RedirectRefused":
            return refusedAfter(error, progress, elapsed)
          default: {
            if (!isPageRefusal(error)) return failedAfter(error, progress, elapsed)
            const { message, reason } = pageRefusalOf(error, url)
            const failed = failedAfter(new InvalidRequest({ message }), progress, elapsed)
            if (pageRefused === undefined) return failed
            // With the `meta` `failedAfter` gives it, which keeps it an `InvalidRequest`.
            return Effect.catch(
              failed,
              (refused) =>
                Effect.fail(refused._tag === "InvalidRequest" ? pageRefused({ error: refused, reason }) : refused)
            )
          }
        }
      }),
      Effect.provideService(CurrentFetchEnd, end),
      Effect.ensuring(ended)
    )
  })

  const runWithId = <E extends { readonly _tag: string }, P extends { readonly _tag: string } = never>(
    request: FetchRequest,
    options: FetchOptions & RefusedPageOptions<P> & LentSessionOptions,
    whenNoTurn: (error: NoTurnInTime) => Effect.Effect<never, E>,
    mayFollow: AttemptPlan["mayFollow"]
  ) =>
    Effect.suspend(() => {
      const requestId = options.requestId ?? randomUUID()
      const fetched = run(
        request,
        requestId,
        whenNoTurn,
        mayFollow,
        options.pageRefused,
        options.session,
        options.endsBy
      ).pipe(
        Telemetry.timeFetch(request.url),
        Effect.annotateLogs({ requestId })
      )
      if (options.urlHoldsCallerText !== true) return fetched
      // Not traced: a span that fails holds its error with every field, such
      // as a page's final URL or its media type, whatever its message says.
      // What the Fetch opens, its Session's connections among them, keeps it.
      // A caller that runs it under a naming that names nothing sites chose,
      // as a Crawl's page in its start's place, whose URL a site may have
      // written its caller's text into, keeps that naming's origin.
      return Effect.flatMap(UrlNaming.Current, (naming) =>
        fetched.pipe(
          Effect.withTracerEnabled(false),
          Effect.provideService(
            UrlNaming.Current,
            naming.namesSiteText ? UrlNaming.callerText(new URL(request.url).origin) : naming
          )
        ))
    })

  const fetch = <
    E = never,
    P extends { readonly _tag: string } = never,
    H extends { readonly _tag: string } = never
  >(
    request: FetchRequest,
    options:
      & FetchOptions
      & PageRedirectOptions<E>
      & RefusedPageOptions<P>
      & HeldPageOptions<H>
      & LentSessionOptions = {}
  ) =>
    withRedirectJudge(
      options.judgeRedirect,
      (mayFollow) =>
        runWithId(request, options, (error): Effect.Effect<never, Timeout | H> => {
          const timeout = noTurn(request)(error)
          return Effect.fail(
            options.pageHeld !== undefined && error.bySiteLimits ? options.pageHeld(timeout) : timeout
          )
        }, mayFollow)
    )

  const fetchUnlessHeld = <E = never>(
    request: FetchRequest,
    options: FetchOptions & PageRedirectOptions<E> & { readonly maxSiteWaitMs: number }
  ) =>
    withRedirectJudge(
      options.judgeRedirect,
      (mayFollow) => runWithId(request, options, heldOrNoTurn(request, options.maxSiteWaitMs), mayFollow)
    )

  /**
   * Reads a file as `Fetcher.fetchFile` says, within its time, whose end
   * answers the caller at once and leaves its Session to close in the
   * Fetcher's own scope, as a Fetch's does (`TimeLimit.within`). Its Session
   * closes before its turn ends (`turnAfter`), as a page's does. A redirect
   * `mayFollow` refuses ends the read with the id the browser paused it by,
   * as a result rather than a failure, so that this span holds neither its
   * URL nor where it led; `fetchFile` gives the judge's failure for it.
   */
  const readFile = Effect.fn("Fetcher.readFile")(function*(
    url: HttpUrl,
    options: FileOptions,
    mayFollow: AttemptPlan["mayFollow"]
  ) {
    const { hostname } = new URL(url)
    yield* Effect.annotateCurrentSpan({ "fetch.host": hostname })
    const notRead = (reason: string) => new FileNotRead({ url: UrlNaming.named(url), reason })
    yield* guard.checkHost(hostname).pipe(
      Effect.mapError((error) => notRead(`the Guard refuses its host: ${error.reason}`))
    )
    // What the file's Session uses, given as it begins preparing.
    let usage: SessionUsage | undefined
    const read = Effect.scoped(Effect.gen(function*() {
      const deadline = Monotonic.after(yield* Monotonic.now, options.timeoutMs)
      const prepare = pool.fresh({
        checkMaxWait: Duration.millis(options.timeoutMs * checkShare),
        countUsage: (used) =>
          Effect.sync(() => {
            usage = used
          })
      })
      const { prepared: session, turn } = yield* turnAfter(
        politeness,
        Site.of(url),
        deadline,
        prepare,
        options.place ?? "Beside"
      )
      const page = yield* session.openPage
      // Early Hints ignored, as for any held navigation (`holdIn`).
      if (!(yield* setEarlyHintsIgnored(session, true, deadline))) {
        return yield* notRead("no time was left once its Session was ready")
      }
      yield* warnOfEarlyHints(session, page, url)
      // Subscribed before the navigation, so that none of its reports is missed.
      const received = yield* errorAsReceived(page)
      yield* startTurn(turn, connectionLost(session))
      // The Site's limits are told of the answer once, from whichever reads it first.
      const answer = answeredOnce(turn)
      // A redirect refused, once the hold has met one: the read's end, though the browser's connection closes as
      // its request is failed.
      let refused: Page.RedirectRefused | undefined
      const held = yield* Effect.raceFirst(
        heldOrLost(
          Page.navigateHeld(page, url, {
            maxWait: Duration.millis(deadline - (yield* Monotonic.now)),
            // As its headers arrive, so that a `Retry-After` holds the Site while its body still comes.
            onHeld: (response) => answer(respondedPaused(response)),
            onRefused: (refusal) => {
              if (refusal instanceof Page.RedirectRefused) refused = refusal
            },
            ...(mayFollow === undefined ? {} : { mayFollow }),
            maxBodyBytes: options.maxBytes,
            // A 2xx's first bytes alone, never refused by its length, and no other's.
            keepRest: {
              startBytes: (response) => response.status >= 200 && response.status <= 299 ? options.maxBytes : 0,
              keep: () => false
            },
            maxRedirects: options.maxRedirects
          }).pipe(Effect.catchTag(["NavigationError", "BodyTooLarge", "RedirectRefused"], Effect.succeed)),
          connectionLost(session),
          () => refused
        ),
        received.pipe(
          Effect.tap((error) => answer(error.answer)),
          Effect.map((error) => ({ _tag: "ErrorFromHeaders" as const, ...error }))
        )
      )
      // A refused redirect is told to the Site's limits as an unjudged one is, which is not at all; the site
      // answered, so no answer at all is not told either.
      if (held instanceof Page.RedirectRefused) return { _tag: "Refused" as const, requestId: held.requestId }
      if (held instanceof Page.NavigationError) {
        if (!failedOnItsExit(held)) yield* answer({ _tag: "NoResponse" })
        return yield* notRead(`the browser could not load it: ${held.reason}`)
      }
      // Never met, as `keepRest` keeps nothing past `maxBytes`; the hold's type has it.
      if (held instanceof Page.BodyTooLarge) return yield* notRead(`its body was past ${options.maxBytes} bytes`)
      // An error read from its headers: the hold, which the race stopped, has nothing more to say.
      if (held._tag === "ErrorFromHeaders") {
        const early: FetchedFile = { url: held.url, status: held.status, body: new Uint8Array(0), whole: false }
        return { _tag: "Read" as const, file: early }
      }
      if (Option.isNone(held)) return yield* notRead("no response came in its time")
      const { status, headers, body } = held.value
      const file: FetchedFile = {
        url: held.value.url,
        status,
        body,
        whole: status >= 200 && status <= 299 && knownWhole(headers, body, options.maxBytes)
      }
      return { _tag: "Read" as const, file }
    }))
    return yield* TimeLimit.within(
      options.timeoutMs,
      stoppedLoads,
      () => read,
      () => Effect.fail(notRead(`no response came within ${options.timeoutMs} ms`))
    ).pipe(
      Effect.catch((error) =>
        Effect.fail(
          error instanceof FileNotRead
            ? error
            : error instanceof NoTurnInTime
            ? notRead(`it had no turn among ${error.site}'s requests in time: ${error.reason}`)
            : notRead(`it failed: ${tagOf(error)}`)
        )
      ),
      // What its Session used, once the read has ended: closed, or, past its time, as it is then.
      Effect.onExit(() => {
        const { countCost } = options
        if (countCost === undefined || usage === undefined) return Effect.void
        return Effect.map(
          usedBy(usage, noUsage),
          (used) => countCost(Cost.priced(used, rates, { direct: pool.direct }))
        )
      })
    )
  })

  const fetchFile = Effect.fn("Fetcher.fetchFile")(
    function*<E = never>(url: HttpUrl, options: FileOptions & RedirectOptions<E>) {
      const judging = redirectJudging(options.judgeRedirect)
      const read = yield* readFile(url, options, judging.mayFollow)
      if (read._tag === "Read") return read.file
      const refused = judging.refusalOf(read)
      return yield* refused === undefined
        ? new FileNotRead({
          url: UrlNaming.named(url),
          reason: "it redirected to no http or https URL without a user name or password"
        })
        : Effect.fail(refused.error)
    }
  )

  const fetchUrls = Effect.fn("Fetcher.fetchUrls")(
    function*(request: FetchUrlsRequest, fetchOptions: FetchOptions = {}) {
      const { urls, ...options } = request
      const meta = { requestId: fetchOptions.requestId ?? randomUUID() }
      yield* Effect.annotateCurrentSpan({ "fetch.pages": urls.length })
      // At most 10 pages, each of which its Site's limits pace, so all start at once.
      const pages = yield* Effect.forEach(urls, (url) => {
        const pageRequestId = randomUUID()
        return fetch(new FetchRequest({ ...options, url }), { requestId: pageRequestId }).pipe(
          Effect.result,
          Effect.map((outcome): PageOutcome => ({ url, requestId: pageRequestId, outcome }))
        )
      }, { concurrency: "unbounded" })
      return withinScreenshotsLength(pages, maxScreenshotsLength, meta)
    }
  )

  const diagnose = Effect.fn("Fetcher.diagnose")(function*(request: FetchRequest, options: DiagnosticOptions) {
    // The monotonic clock's time for the deadlines, so that a step of the
    // wall clock moves none, and the stopwatch for the timings.
    const startedAt = yield* Monotonic.now
    const elapsed = yield* Stopwatch.start
    if (request.mode !== "auto" && request.mode !== "headless") {
      return yield* new InvalidRequest({
        message: `A diagnostic attempt loads its page in headless Mode, not ${request.mode}: use auto or headless`
      })
    }
    if (request.waitFor !== undefined) {
      return yield* new InvalidRequest({
        message: "A diagnostic attempt waits by its options' budgets and assertion, not by a wait condition"
      })
    }
    if (request.actions !== undefined) {
      return yield* new InvalidRequest({ message: "A diagnostic attempt reads its page as it loads, without actions" })
    }
    if (request.screenshot !== undefined) {
      return yield* new InvalidRequest({
        message: "A diagnostic attempt takes its own image of the viewport, not a Screenshot"
      })
    }
    yield* checkRequest(request, guard)
    yield* checkReferer(request, pool)
    // Reserve time for partial-page capture rather than destroying the
    // Session when a wait consumes the request's entire budget.
    const remaining = Effect.fn("Fetcher.diagnosticBudget")(function*() {
      return Math.max(0, pageDeadline(request, startedAt) - (yield* Monotonic.now))
    })

    /** One diagnostic attempt in `session`: its page, its evidence and its Verdict. */
    const diagnoseIn = Effect.fn("Fetcher.diagnoseIn")(function*(session: Session, turn: Turn, plan: AttemptPlan) {
      const notes: Array<string> = []
      // How the browser failed the attempt, if it did, which the rules leave to a new Session.
      let browserFailure: string | undefined
      // Notes the attempt's first failure that is the browser's, if `error` is one.
      const noteBrowserFailure = (error: unknown) => {
        browserFailure ??= browserFailureIn(error)
      }
      // An error the attempt records, noting whether it is the browser's failure.
      const recordFailure = (error: DiagnosisFailure) => {
        noteBrowserFailure(error)
        return diagnosticError(error)
      }
      // The page opened and navigated while every target of the Session is set
      // up, as a Fetch's; a target that fails later leaves the page to be
      // read, with the error below.
      const { page, snapshot, waitForNetwork, pageStartedAfterMs, navigated } = yield* whileSetUp(
        session,
        Effect.gen(function*() {
          const opened = yield* session.openPage
          const openedSnapshot = yield* Page.observeDocument(opened)
          // Its set-up reads the page, which a crashed renderer would leave unanswered.
          const openedNetwork = yield* Effect.raceFirst(
            Page.observeNetwork(opened),
            browserLost(session, openedSnapshot)
          )
          // Raced with the browser's failure, so that a Session whose browser is gone takes no turn.
          yield* startTurn(turn, browserLost(session, openedSnapshot))
          const openedAfterMs = yield* elapsed
          const loadBudget = Math.min(options.loadTimeoutMs, yield* remaining())
          const watched = yield* watchInTurn(turn, opened, request.url, {
            maxWait: Duration.millis(loadBudget),
            until: "load",
            ...(yield* arrivalFor(plan, session)),
            onNavigating: plan.pageAskedFor
          })
          // As a Fetch's attempt does, so that a page that gives no answer leaves time for a new exit.
          const answerBy = yield* answerByOf(plan, pageDeadline(request, startedAt))
          const reached = yield* Effect.raceFirst(
            answeredBy(opened, watched, request.url, answerBy),
            browserLost(session, openedSnapshot)
          ).pipe(
            // No answer by the rules' bound, or by the load budget, which stops the page as it ends.
            Effect.map((navigation) =>
              navigation instanceof NoAnswer
                ? { navigation: undefined, error: undefined, unanswered: true }
                : { navigation, error: undefined, unanswered: navigation.response === undefined && !navigation.loaded }
            ),
            Effect.catchTags({
              NavigationError: (failure) =>
                Effect.succeed({
                  navigation: undefined,
                  error: {
                    type: failure.download ? "InvalidRequest" as const : "NavigationFailed" as const,
                    message: errorName(failure.reason)
                  },
                  unanswered: false
                }),
              PageCrashed: (crashed) =>
                Effect.succeed({
                  navigation: undefined,
                  error: recordFailure(crashed),
                  unanswered: false
                })
            })
          )
          return {
            page: opened,
            snapshot: openedSnapshot,
            waitForNetwork: openedNetwork,
            pageStartedAfterMs: openedAfterMs,
            navigated: reached
          }
        })
      )
      let operationError: DiagnosticResult["error"] = navigated.error
      let retained: {
        navigation: Page.Navigation & {
          networkError: string | undefined
          loaderId: Protocol.Network.LoaderId | undefined
        }
        html: string
        drawnSizes: ReadonlyArray<Page.DrawnSize>
      } = {
        navigation: {
          ...(navigated.navigation ?? { url: request.url, loaded: false, networkQuiet: false, errorPage: false }),
          networkError: undefined,
          loaderId: undefined
        },
        html: "",
        drawnSizes: []
      }
      // Retain an initial document before optional waits. Later failures can
      // then return that evidence with an error and an explicit stale note.
      const capture = Effect.fn("Fetcher.captureDiagnostic")(function*() {
        return yield* readJudged(page, snapshot, maxHtmlAnswerBytes).pipe(
          Effect.map((read) => {
            retained = read
            return true
          }),
          Effect.catch((error) => {
            operationError ??= recordFailure(error)
            // The browser's note follows only a browser failure the diagnosis
            // has recorded by now. After an earlier failure that is not the
            // browser's, the `??=` above records nothing, and the capture keeps
            // its own note.
            notes.push(captureNote(error, browserFailure !== undefined))
            return Effect.succeed(false)
          })
        )
      })
      // Whether the page commits and loads a document other than `from` by
      // `deadline`, a navigation it starts itself.
      const navigatedItself = Effect.fn("Fetcher.navigatedItself")(function*(
        from: Protocol.Network.LoaderId | undefined,
        deadline: Monotonic.Moment
      ) {
        return yield* awaitOwnNavigation(snapshot, from, "load", deadline, false).pipe(
          Effect.map((reached) => reached.loaderId !== from && reached.loaded),
          Effect.catch((error) => {
            operationError = recordFailure(error)
            return Effect.succeed(false)
          })
        )
      })
      // The block the Verdict reads the retained document as, if it is one,
      // which may still run a check: a page served in place of the site's,
      // whatever its status. A failed inspection waits for nothing; the final
      // inspection, of the document the attempt then reads, records its error.
      const retainedBlock = Effect.fn("Fetcher.retainedBlock")(function*() {
        const { drawnSizes, html, navigation } = retained
        if (navigation.response === undefined) return undefined
        const askedFor = askedForAPage(navigation.response.mimeType, request.url)
        return yield* judge({ html, url: navigation.url }, askedFor, navigation.response, "headless", drawnSizes)
          .pipe(
            Effect.map((verdict) => isBlock(verdict) ? verdict : undefined),
            Effect.orElseSucceed(() => undefined)
          )
      })
      // Every wait on the page from here to the last capture, as one, raced
      // with the browser's failure of the page, so that the failure ends
      // whichever is under way while time is left for another Session; it is
      // recorded, and the document retained by then is the attempt's.
      yield* Effect.raceFirst(
        Effect.gen(function*() {
          yield* capture()
          if (navigated.navigation !== undefined && !navigated.navigation.loaded) notes.push("load event timed out")
          // A page that gave no answer has nothing to wait for.
          if (navigated.unanswered) notes.push("the page gave no answer in time")
          const waits = operationError === undefined && !navigated.unanswered
          // A site may refuse a page with one that runs a check in the browser
          // and, once the check passes, replaces itself with the page asked for.
          // After a document the Verdict reads as a block, the Retry Rules'
          // `wait`, as a Fetch's, waits for that navigation, and the network-idle
          // budget then for the network of the page it brings, until a document
          // is no block or the wait ends. Chrome's own error page runs nothing of
          // the site's, so it never replaces itself. The first document's block
          // and the rules' wait for it are read before any wait, so that every
          // wait on a page that stays a block can leave its time to the action
          // that follows.
          let block = waits && !retained.navigation.errorPage ? yield* retainedBlock() : undefined
          const drawn = block !== undefined && Verdict.drawsACaptcha(retained.drawnSizes)
          const waitEnds = block === undefined ? undefined : yield* plan.waitUntil(block, drawn)
          // `budget`, cut to the page's time left and, while the page is a block
          // that an action of the rules could follow, or a drawn CAPTCHA the
          // rules no longer wait on (`skipsDrawnWaits`), to the end of their
          // wait, or to nothing when they took none.
          const withinRules = Effect.fn("Fetcher.withinRules")(function*(budget: number) {
            const now = yield* Monotonic.now
            const ruled = block !== undefined && (plan.retryActionCanFollow(block) || (drawn && plan.skipsDrawnWaits()))
            const actionEnds = ruled ? waitEnds ?? now : Infinity
            return Math.max(0, Math.min(budget, yield* remaining(), actionEnds - now))
          })
          // Set by `awaitNetwork`. TypeScript does not follow that assignment, so
          // it reads `quiet` as always true at the check below, which it is not.
          let quiet = true
          // Whether the document retained is the page as it stands at its last wait's end, read there, so that the
          // last capture need not read it again: on a busy page one read can be the time a new Session needs.
          let readAtEnd = false
          // Waits for the page's network to go quiet, within the budget and the rules.
          const awaitNetwork = Effect.fn("Fetcher.awaitNetwork")(function*() {
            if (options.networkIdleTimeoutMs === 0) return
            const budget = yield* withinRules(options.networkIdleTimeoutMs)
            if (budget > 0) quiet = yield* waitForNetwork(Duration.millis(budget))
          })
          if (waits) yield* awaitNetwork()
          if (waitEnds !== undefined) {
            // A failure to watch or read the page records its error and ends the wait.
            while (block !== undefined && (yield* Monotonic.now) < waitEnds) {
              const status = retained.navigation.response?.status
              if (!(yield* navigatedItself(retained.navigation.loaderId, waitEnds))) break
              notes.push(`the page navigated itself after its ${status}`)
              yield* awaitNetwork()
              if (!(yield* capture())) break
              block = retained.navigation.errorPage ? undefined : yield* retainedBlock()
            }
            // A wait on a drawn CAPTCHA has expired, as a Fetch's does, when the page is still a block as it ends:
            // read again, since a CAPTCHA that goes in place brings no navigation for the loop to see. That read
            // decides the expiry alone; what waits after it keeps to the rules' wait on `block`, as it did before,
            // so that a page the rules leave for a new Session leaves it its time. With no assertion after it, it is
            // the attempt's last capture too (`readAtEnd`).
            if (drawn && block !== undefined) {
              readAtEnd = yield* capture()
              if (readAtEnd && !retained.navigation.errorPage && (yield* retainedBlock()) !== undefined) {
                yield* plan.drawnWaitExpired
              }
            }
          }
          if (!quiet) notes.push("network idle timed out")
          if (
            waits && operationError === undefined && options.assertionTimeoutMs > 0 &&
            (options.selector || options.text)
          ) {
            const assertion = Effect.gen(function*() {
              while (true) {
                const attached = options.selector
                  ? yield* Page.hasSelector(page, options.selector)
                  : (yield* content.render({
                    html: yield* Page.contentWithin(page, maxHtmlAnswerBytes),
                    url: request.url
                  }, {
                    formats: ["text"],
                    fullPage: true,
                    mode: "headless"
                  })).text?.toLowerCase().includes(options.text?.toLowerCase() ?? "") === true
                if (attached) return
                yield* Effect.sleep("100 millis")
              }
            })
            // An assertion the rules give no time, as after a wait that left the page a block, looks at nothing, so
            // the read at that wait's end stays the attempt's last capture.
            const budget = yield* withinRules(options.assertionTimeoutMs)
            const seen = budget === 0 ? Option.none() : yield* assertion.pipe(
              Effect.timeoutOption(Duration.millis(budget)),
              Effect.catch((error) => {
                operationError = recordFailure(error)
                return Effect.succeed(Option.some(undefined))
              })
            )
            if (budget > 0) readAtEnd = false
            if (Option.isNone(seen)) notes.push("assertion did not appear within the wait")
          }
          if (!readAtEnd) yield* capture()
        }),
        browserLost(session, snapshot)
      ).pipe(Effect.catch((error) => {
        const failure = recordFailure(error)
        operationError ??= failure
        // As the retry reads it: a connection that closed on a defect of its
        // own is the Engine's failure, not the browser's.
        notes.push(
          browserFailureIn(error) === undefined
            ? "the page could not be read any more; retained the last observed document"
            : "the browser failed the attempt; retained the last observed document"
        )
        return Effect.void
      }))
      const capturedAfterMs = yield* elapsed
      const { drawnSizes, html, navigation } = retained
      const url = navigation.url === "about:blank" ? request.url : navigation.url
      if (navigation.networkError !== undefined) {
        operationError = { type: "NavigationFailed", message: errorName(navigation.networkError) }
      }
      // A page closed because one of its targets was not set up says so,
      // rather than what reading the closed page answered. `failed` has
      // failed already, or does not by the time no time has passed.
      const notSetUpTarget = yield* Effect.flip(session.failed).pipe(Effect.timeoutOption(Duration.zero))
      if (Option.isSome(notSetUpTarget)) {
        operationError = { type: "NavigationFailed", message: targetNotSetUp }
        // The set-up failure is what failed the reads after it, which its
        // page's closing left unanswered, a page gone included: it decides
        // whether the browser failed the attempt.
        browserFailure = browserFailureIn(notSetUpTarget.value)
      }
      const verdict = operationError !== undefined ? "error" : navigation.response === undefined
        ? "timeout"
        : yield* judge(
          { html, url },
          askedForAPage(navigation.response.mimeType, request.url),
          navigation.response,
          "headless",
          drawnSizes
        ).pipe(
          Effect.catch((error) => {
            operationError = recordFailure(error)
            return Effect.succeed("error" as const)
          })
        )
      // An `error` with no failure beside it is a page that loaded and says it failed, which a reader of the
      // result would otherwise take for a navigation that failed.
      if (verdict === "error" && operationError === undefined) {
        notes.push("the page loaded and says only that it failed, so its Verdict is error")
      }
      // None of a page the browser failed, as one whose renderer crashed,
      // which can leave the capture unanswered for its whole limit, taking
      // the time another Session has to try the page again.
      let screenshotBase64: string | undefined
      if (browserFailure === undefined) {
        // Raced with the browser's failure too, the last wait on the page.
        screenshotBase64 = yield* Effect.raceFirst(
          Page.screenshot(page, { format: "jpeg" }),
          browserLost(session, snapshot)
        ).pipe(Effect.catch((error) => {
          notes.push(`screenshot failed: ${error._tag}`)
          return Effect.succeed(undefined)
        }))
      } else notes.push(`screenshot skipped: the browser failed the attempt, as ${browserFailure}`)
      return {
        url,
        ...(navigation.response === undefined ? {} : { status: navigation.response.status }),
        verdict,
        html,
        ...(screenshotBase64 === undefined ? {} : { screenshotBase64 }),
        pageStartedAfterMs,
        capturedAfterMs,
        notes,
        ...(operationError === undefined ? {} : { error: operationError }),
        browserFailure,
        ...(navigation.response === undefined || fillsItself(navigation.response) ? {} : { notHtml: true as const })
      }
    })

    return yield* TimeLimit.within(
      request.timeoutMs + diagnosisGraceMs,
      stoppedLoads,
      (limit) =>
        Effect.scoped(Effect.gen(function*() {
          // Always in `headless`, whatever the Site's Playbook says, and never
          // escalated: a diagnosis loads its page to capture it.
          const { outcome, session, retried } = yield* underRetryRules(
            request,
            startedAt,
            pageDeadline(request, startedAt),
            ["headless"],
            () => diagnoseIn,
            diagnosticRetryVerdictOf,
            (exit) => Exit.isSuccess(exit) ? exit.value.browserFailure : failedAttemptInTheBrowser(exit),
            // A diagnosis reports what its last attempt captured, so no attempt of it gives way to an earlier one.
            () => "unknown",
            limit,
            noProgress()
          )
          const { pageStartedAfterMs, capturedAfterMs, notes, browserFailure: _noted, notHtml: _shown, ...attempted } =
            yield* outcome
          const result: DiagnosticResult = {
            ...attempted,
            notes: [
              ...retried.map(({ ended, action, tookMs, notBegun: unbegun }, index) =>
                `attempt ${index + 1} ${
                  ended._tag === "Verdict"
                    ? `ended ${ended.verdict} after ${tookMs} ms; the Retry Rules took ${action}`
                    : `failed in the browser, as ${ended.reason}, after ${tookMs} ms; it took a new Session`
                }${
                  unbegun === undefined
                    ? ""
                    : unbegun._tag === "NoTurnOrTime"
                    ? ", which got no turn or no time for its page"
                    : `, whose Session could not be prepared: ${unbegun.reason}`
                }`
              ),
              ...notes
            ],
            session: {
              id: session.id,
              os: session.os,
              ...(session.exitCountry === undefined ? {} : { exitCountry: session.exitCountry }),
              ...(session.personaId === undefined ? {} : { personaId: session.personaId })
            },
            timingsMs: {
              session: pageStartedAfterMs,
              page: capturedAfterMs - pageStartedAfterMs,
              total: yield* elapsed
            }
          }
          return result
        })),
      () =>
        Effect.fail(
          new Timeout({ message: "Diagnostic capture exceeded its time budget", timeoutMs: request.timeoutMs })
        )
    ).pipe(
      Effect.catchTag("NoTurnInTime", (error) => Effect.fail(noTurn(request)(error))),
      // The last attempt's renderer crashed as it started, before it read anything.
      Effect.catchTag("PageCrashed", (error) => Effect.fail(rendererCrashed(error))),
      // The first attempt's Session was not prepared in the page's time.
      Effect.catchTag(
        "NotPrepared",
        (error) => Effect.fail(new Timeout({ message: error.message, timeoutMs: request.timeoutMs }))
      ),
      Effect.catchTags(failures())
    )
  }, (diagnosis) =>
    // A request id of its own on every line, as a Fetch has, so that concurrent diagnoses' attempts and waits
    // can be told apart in the log.
    Effect.suspend(() => diagnosis.pipe(Effect.annotateLogs({ requestId: randomUUID() }))))

  const refuseShared = Effect.fn("Fetcher.refuseShared")(function*(request: FetchUrlsRequest) {
    yield* checkPageOptions(request)
    yield* pool.refuseCountry(request.country).pipe(Effect.mapError(countryRefused))
    // macOS on Linux was refused above by `checkPageOptions`, as `xrio fetch` refuses it first. On Linux, `xrio
    // fetch` refuses headed Mode before any other OS, so a request that fails both gets headed Mode's refusal here too.
    yield* pool.refuseHeaded(request.mode === "headed").pipe(Effect.mapError(headedRefused))
    yield* pool.refuseOs(request.persona?.os).pipe(Effect.mapError(osRefused))
    yield* checkReferer(request, pool)
  })

  return Fetcher.of({ fetch, fetchUnlessHeld, fetchFile, fetchUrls, refuseShared, diagnose })
})

/** The Fetcher as a Layer, for the Engine to provide. */
export const layer = (options: FetcherOptions = {}) => Layer.effect(Fetcher, make(options))
