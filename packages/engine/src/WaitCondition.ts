// SPDX-License-Identifier: AGPL-3.0-only
import type { Content } from "@xrio-ai/content"
import { CallerText, type CdpError, Page } from "@xrio-ai/driver"
import { Duration, Effect, Option } from "effect"
import type { WaitCondition } from "xrio-contract"
import * as HeldRead from "./HeldRead.ts"
import * as Monotonic from "./Monotonic.ts"
import * as Stopwatch from "./Stopwatch.ts"

/**
 * The least time between two checks of a condition read from the page's
 * document. When the last two checks each took longer, the next waits as long
 * as the quicker of them took, so that a page slow to read, whose every check
 * reads and parses all of it, is read less often.
 */
const checkInterval = 100

/** How checking a condition can fail. */
export type CheckError = CdpError | Page.InvalidSelector | Page.HtmlTooLarge | Content.ReadFailure

/** A condition watched on a page, from before its navigation on. */
export interface Watched {
  /** What waiting for it waits for, as a message says it, such as `the element #price to be visible`. */
  readonly description: string
  /**
   * Waits until the condition holds, or until `deadline`, in milliseconds on
   * the monotonic clock (`Monotonic`): whether it held by then. A selector, or
   * text, is checked against the page's document as it is at each check, each
   * check within the time left; the network is watched from the start of the
   * watch on; a time counts from the call, and does not hold, at once, if it
   * would end after `deadline`.
   */
  readonly until: (deadline: Monotonic.Moment) => Effect.Effect<boolean, CheckError>
  /**
   * What the page took away from the check still being made as the last wait
   * ended, between two of the check's commands, so that it was made again
   * (`Page.onCurrentDocument`); none when no check was then being made, as
   * when the last one ended before the wait did, whatever it met.
   */
  readonly taken: () => Page.TakenAway["what"] | undefined
}

const describe = (condition: WaitCondition): string => {
  switch (condition.type) {
    // A selector or a text, as the request gives it, can name a URL, which a message must not hold with its
    // query, fragment or user info, so it is cut as a caller's text is, before it is written; a text, which is
    // no selector, from any `#`.
    case "selector":
      return `the element ${CallerText.withoutSecrets(condition.selector)}${condition.visible ? " to be visible" : ""}`
    case "text":
      return `the text ${JSON.stringify(CallerText.withoutPlainTextSecrets(condition.text))}`
    case "networkQuiet":
      return "the network to go quiet"
    case "time":
      return `${condition.ms} ms`
    default:
      return condition satisfies never
  }
}

/**
 * A condition that holds once `check` is true, checked until it is, each
 * check within the time left, `checkInterval` apart or, when the last two
 * checks each took longer, as long apart as the quicker of them took. A check
 * still waiting for the browser at the deadline is given up, and one that
 * ends after it does not count.
 *
 * The browser holds a check's read of the page while the page runs a long
 * task, or while a navigation is under way, possibly past a command's usual
 * 30 seconds: a check it holds that long is made again at once, so that only
 * the deadline ends the wait. A check it holds for less is answered as the
 * task ends, its time counting the hold. When the check before it was quick,
 * or it is the first, the hold does not set the pause after it, and the next
 * check comes soon after the task, not as long after as the hold. Two checks
 * in a row that each took long, held or slow to read, are read as a page slow
 * to read, and the pause after the second is the shorter of their times.
 */
const polled = (
  description: string,
  check: (readAgain: (taken: Page.TakenAway) => Effect.Effect<void>) => Effect.Effect<boolean, CheckError>
): Watched => {
  // What the page took away from the check being made, the last time it was made again; none before a check begins
  // and once it ends, so that only a check the wait's end cut short gives its reason.
  let taken: Page.TakenAway["what"] | undefined
  const readAgain = (again: Page.TakenAway) =>
    Effect.sync(() => {
      taken = again.what
    })
  return {
    description,
    taken: () => taken,
    until: Effect.fn("WaitCondition.until")(function*(deadline: Monotonic.Moment) {
      // A check, with how long its answered try took.
      const timed = Effect.gen(function*() {
        taken = undefined
        const took = yield* Stopwatch.start
        const held = yield* check(readAgain)
        taken = undefined
        return { held, tookMs: yield* took }
      })
      // The first check has none before it, so the pause after it is the least.
      let previousTookMs = checkInterval
      while (true) {
        const checked = yield* HeldRead.by(timed, deadline)
        if (Option.isNone(checked)) return false
        const now = yield* Monotonic.now
        // Read on the Engine's thread, as with no Content workers, the page's
        // text is read by work no timeout can cut short, so a check may still
        // end past the deadline: it counts only by then.
        if (checked.value.held) return now <= deadline
        const pause = Math.min(Math.max(checkInterval, Math.min(checked.value.tookMs, previousTookMs)), deadline - now)
        previousTookMs = checked.value.tookMs
        if (pause <= 0) return false
        yield* Effect.sleep(Duration.millis(pause))
      }
    })
  }
}

/**
 * Starts watching `page` for `condition`, until the calling scope closes.
 * Start before navigating the page, so that the network is watched from its
 * first request on; a selector the browser cannot read then fails at once,
 * with `InvalidSelector`, before the page is asked for. `content` reads the
 * page's text, as at `url`, from its HTML read up to `maxHtmlBytes`, past
 * which a check fails with `HtmlTooLarge`, on whichever document the page
 * holds as it is read: the page's own document, never a frame's, so not the
 * document of a frame that fills the page, which the Fetch's Formats are
 * then made of (`Page.readFillingFrame`). No script runs in the page: its document is read
 * through the DOM domain, and its requests through the Network domain.
 */
export const watch = Effect.fn("WaitCondition.watch")(function*(
  page: Page.Page,
  condition: WaitCondition,
  url: string,
  content: Content.Content["Service"],
  maxHtmlBytes: Page.BodyBytes
) {
  const description = describe(condition)
  switch (condition.type) {
    case "selector": {
      const check = (readAgain?: (taken: Page.TakenAway) => Effect.Effect<void>) =>
        condition.visible
          ? Page.isVisible(page, condition.selector, readAgain === undefined ? {} : { readAgain })
          : Page.hasSelector(page, condition.selector, readAgain === undefined ? {} : { readAgain })
      // On the page's blank document, so that a selector the browser cannot read asks for nothing.
      yield* check()
      return polled(description, check)
    }
    case "text":
      return polled(
        description,
        (readAgain) =>
          Effect.gen(function*() {
            const { text } = yield* content.render({
              html: yield* Page.contentWithin(page, maxHtmlBytes, { readAgain }),
              url
            }, {
              formats: ["text"],
              fullPage: true,
              mode: "headless"
            })
            return text?.includes(condition.text) === true
          })
      )
    case "networkQuiet": {
      const quiet = yield* Page.observeNetwork(page)
      const watched: Watched = {
        description,
        taken: () => undefined,
        until: Effect.fn("WaitCondition.until")(function*(deadline: Monotonic.Moment) {
          return yield* quiet(Duration.millis(Math.max(0, deadline - (yield* Monotonic.now))))
        })
      }
      return watched
    }
    case "time": {
      const watched: Watched = {
        description,
        taken: () => undefined,
        until: Effect.fn("WaitCondition.until")(function*(deadline: Monotonic.Moment) {
          // A time that would end after the deadline cannot hold: no need to wait it out.
          if ((yield* Monotonic.now) + condition.ms > deadline) return false
          yield* Effect.sleep(Duration.millis(condition.ms))
          return true
        })
      }
      return watched
    }
    default:
      return condition satisfies never
  }
})
