// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import type { BrowserContext } from "./BrowserContext.ts"
import type { Target, Targets } from "./Targets.ts"

// JSON-RPC's code for invalid parameters: the browser's answer to a timezone its ICU does not know.
const invalidParams = -32602

/**
 * Shows `timezone`, an IANA name such as `Europe/Berlin`, to the scripts of
 * every page and frame that `browserContext` starts from now until the scope
 * closes, and to the workers that run in their processes, through `targets`,
 * which follows `browserContext` for it: give it before opening the
 * BrowserContext's first page. Pages that the site opens itself, such as
 * pop-ups, get it too. It is for a browser that sets no timezone for a whole
 * BrowserContext: any Chrome, and Xrio Browser for a BrowserContext without a
 * Session's settings.
 *
 * The browser takes a name only as its ICU writes it and knows it, so it
 * refuses `europe/berlin` and `+01:00`, and may refuse a name newer than its
 * ICU. `refused` then runs, once, with the browser's reason, and the
 * BrowserContext keeps the browser's own timezone.
 *
 * DevTools sets a timezone in one renderer process at a time, through a
 * target in it. A timezone set on a page alone reaches whatever runs in the
 * page's process, but not the page's frames from other sites or its pop-ups
 * of other sites, which run in processes of their own: a script that compares
 * them sees two timezones. So every page of the BrowserContext, and every
 * frame in a process apart from its parent frame's, as such a frame from
 * another site is, is given it while the browser holds it, before any of its
 * scripts run.
 *
 * Workers are not given it. A dedicated worker runs in its creator's process,
 * and ends with it. A shared worker runs in its creator's process too, but
 * can outlive its creator while another page connects to it. A service worker
 * runs in some process of its site: its page's in the runs measured. A shared
 * or service worker has the timezone while a page or frame given it remains in
 * its process, and reads the machine's in a process that none holds any longer,
 * until one is set up there again.
 *
 * In each process, the first target given the timezone holds it for all the
 * others. When that target closes, or its frame moves to another process, the
 * process goes back to the machine's timezone, so the timezone is given again
 * to the BrowserContext's pages and frames whenever one of them closes or
 * changes its URL. A script in another frame of that process may read the
 * machine's timezone in between, and one that moves without changing its URL,
 * as a reload into a new process does, is not given it again.
 */
export const give = Effect.fn("Timezones.give")(function*(
  targets: Targets,
  browserContext: BrowserContext,
  timezone: string,
  refused: (reason: string) => Effect.Effect<void>
) {
  // The pages and frames given the timezone, until they go.
  const given = new Set<Target>()
  let refusedOnce = false

  const setTimezone = (target: Target) => target.send("Emulation.setTimezoneOverride", { timezoneId: timezone })

  // Gives the timezone again to every page and frame given it: to any
  // process whose holder has gone, it is new.
  const giveAgain = Effect.fn("Timezones.giveAgain")(function*() {
    yield* Effect.forEach(given, (target) => Effect.ignore(setTimezone(target)), {
      concurrency: "unbounded",
      discard: true
    })
  })

  /**
   * Gives a page or frame that the browser holds the timezone. Any failure
   * but the browser's refusal of the name fails the set-up, so that the
   * target never runs without it.
   */
  const setUp = Effect.fn("Timezones.setUp")(function*(target: Target) {
    if (target.type === "worker" || refusedOnce) return
    yield* setTimezone(target).pipe(
      Effect.andThen(Effect.sync(() => given.add(target))),
      Effect.catchIf(
        (error) => error._tag === "CdpProtocolError" && error.code === invalidParams,
        (error) => {
          if (refusedOnce) return Effect.void
          refusedOnce = true
          return refused(error.message)
        }
      )
    )
  })

  yield* targets.follow(browserContext, {
    setUp,
    navigated: giveAgain,
    detached: (target) => given.delete(target) ? giveAgain() : Effect.void
  })
})
