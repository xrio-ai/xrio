// SPDX-License-Identifier: AGPL-3.0-only
import { ResolvedMode, Verdict } from "@xrio/contract"
import { Context, Effect, Layer, Schema } from "effect"
import * as Site from "./Site.ts"
import { reasonOf, Storage } from "./Storage.ts"

/**
 * How many of a Site's latest attempts in each Mode its Playbook keeps and
 * learns from: older ones are forgotten, so a Site that changes what it
 * serves is learned again within this many attempts.
 */
export const attemptsKept = 20

const Milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** One attempt at a page, as its Site's Playbook learns from it. */
export const Attempt = Schema.Struct({
  site: Site.Site,
  /** The Mode the attempt ran in. */
  mode: ResolvedMode,
  /** How the attempt ended. */
  verdict: Verdict,
  /**
   * When the attempt's page was first a block and then replaced itself with
   * a page that was not, as a check in the browser does once it passes: how
   * long that took, from the block's Verdict to the new page's.
   */
  clearedAfterMs: Schema.optionalKey(Milliseconds)
})
export type Attempt = typeof Attempt.Type

/** How a Site's attempts in one Mode ended, over the latest `attemptsKept` of them. */
export interface ModeRecord {
  /** How many attempts there were, up to `attemptsKept`. */
  readonly attempts: number
  /** How many of them succeeded, their Verdict `ok`. */
  readonly succeeded: number
  /** `succeeded` as a share of `attempts`, from 0 to 1. */
  readonly successRate: number
}

/** How long a Site's checks took to clear, over the attempts its Playbook keeps. */
export interface CheckClearance {
  /** How many of the attempts met a check that cleared. */
  readonly cleared: number
  /** The middle of their times, or the mean of the two middle ones, which may have a fraction. */
  readonly medianMs: number
  /** The longest of their times. */
  readonly longestMs: number
}

/** What the Engine has learned works for a Site, from its own attempts there. */
export interface Playbook {
  readonly site: Site.Site
  /** The Mode its settings pin the Site's attempts to start in, if they pin one. */
  readonly pinnedMode: ResolvedMode | undefined
  /** How its attempts in each Mode ended; a Mode it has no attempts in is left out. */
  readonly modes: Partial<Record<ResolvedMode, ModeRecord>>
  /** How long its checks took to clear, when one did. */
  readonly checks: CheckClearance | undefined
}

/**
 * A Playbook could not be read or changed: its storage failed, or an attempt
 * was not one it can keep, such as one cleared after a negative time.
 */
export class PlaybookFailed extends Schema.TaggedError<PlaybookFailed>()("PlaybookFailed", {
  reason: Schema.String
}) {}

/**
 * The Mode each pinned Site's attempts are to start in, by Site, such as
 * `{ "example.com": "headless" }`. A Site's Playbook shows it; for now every
 * attempt starts in `headless`, and nothing acts on a pin.
 */
export const PinnedModes = Schema.Record(Site.Site, ResolvedMode)
export type PinnedModes = typeof PinnedModes.Type

/** The pinned Modes as settings give them, checked as the Playbooks start. */
export type PinnedModesSettings = typeof PinnedModes.Encoded

/** The pinned Modes in the settings cannot be used. */
export class InvalidPinnedModes extends Schema.TaggedError<InvalidPinnedModes>()("InvalidPinnedModes", {
  reason: Schema.String
}) {}

/**
 * The Playbooks: what the Engine learns, Site by Site, from its own
 * attempts, which Modes succeed there and how long its checks take to clear,
 * for `auto` to choose where an attempt starts. They are kept in the Engine's
 * Storage, on the machine that learned them, and not sent anywhere: people
 * who collect web data are rightly sensitive about anything that could
 * reveal which sites they visit.
 */
export class Playbooks extends Context.Service<Playbooks, {
  /** Learns from one attempt, forgetting its Site's attempts in its Mode beyond the latest `attemptsKept`. */
  readonly record: (attempt: Attempt) => Effect.Effect<void, PlaybookFailed>
  /** A Site's Playbook; one that has no attempts yet has no Modes. */
  readonly show: (site: Site.Site) => Effect.Effect<Playbook, PlaybookFailed>
  /**
   * Forgets every attempt at a Site, so that its Playbook is learned again
   * from scratch. A pinned Mode stays, since the settings give it. Gives how
   * many attempts were forgotten.
   */
  readonly reset: (site: Site.Site) => Effect.Effect<number, PlaybookFailed>
}>()("xrio/engine/Playbooks") {}

const Rows = Schema.Array(Schema.Struct({
  mode: ResolvedMode,
  verdict: Verdict,
  cleared_after_ms: Schema.NullOr(Milliseconds)
}))

const failed = (error: { readonly message: string }) => new PlaybookFailed({ reason: reasonOf(error) })

const median = (sorted: ReadonlyArray<number>): number => {
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** A Site's Playbook from the attempts kept for it. */
const playbookOf = (site: Site.Site, pinnedMode: ResolvedMode | undefined, rows: typeof Rows.Type): Playbook => {
  const modes: Partial<Record<ResolvedMode, ModeRecord>> = {}
  for (const mode of ResolvedMode.literals) {
    const inMode = rows.filter((row) => row.mode === mode)
    if (inMode.length === 0) continue
    const succeeded = inMode.filter((row) => row.verdict === "ok").length
    modes[mode] = { attempts: inMode.length, succeeded, successRate: succeeded / inMode.length }
  }
  const cleared = rows.flatMap((row) => row.cleared_after_ms === null ? [] : [row.cleared_after_ms])
    .toSorted((a, b) => a - b)
  return {
    site,
    pinnedMode,
    modes,
    checks: cleared.length === 0
      ? undefined
      : { cleared: cleared.length, medianMs: median(cleared), longestMs: cleared[cleared.length - 1]! }
  }
}

/**
 * Checks that each pinned key is a Site, as `Site.ofHost` reads it: a host
 * such as `shop.example.com` is refused with its Site, which the pin must name
 * instead, so that no pin covers more than it says. A check on the record's
 * key schema would not do: a record drops a key its key schema refuses,
 * which would ignore such a pin without a word.
 */
const checkPinnedModes = Effect.fn("Playbooks.checkPinnedModes")(function*(settings: PinnedModesSettings) {
  const pinned = yield* Schema.decodeEffect(PinnedModes)(settings).pipe(
    Effect.mapError((error) => new InvalidPinnedModes({ reason: error.message }))
  )
  for (const key of Object.keys(pinned)) {
    const site = Site.ofHost(key)
    if (site === undefined) return yield* new InvalidPinnedModes({ reason: `${key} is not a host name` })
    if (site !== key) return yield* new InvalidPinnedModes({ reason: `${key} is not a Site; its Site is ${site}` })
  }
  return pinned
})

/** Builds the Playbooks on the Engine's Storage, with the Modes pinned by Site. */
export const make = Effect.fn("Playbooks.make")(function*(pinnedModes: PinnedModesSettings = {}) {
  const pinned = yield* checkPinnedModes(pinnedModes)
  const { sql } = yield* Storage

  const record = Effect.fn("Playbooks.record")(function*(attempt: Attempt) {
    const { clearedAfterMs, mode, site, verdict } = yield* Schema.decodeEffect(Attempt)(attempt)
    yield* sql.withTransaction(Effect.gen(function*() {
      yield* sql`INSERT INTO playbook_attempts (site, mode, verdict, cleared_after_ms)
        VALUES (${site}, ${mode}, ${verdict}, ${clearedAfterMs ?? null})`
      yield* sql`DELETE FROM playbook_attempts WHERE site = ${site} AND mode = ${mode} AND sequence NOT IN (
        SELECT sequence FROM playbook_attempts WHERE site = ${site} AND mode = ${mode}
        ORDER BY sequence DESC LIMIT ${attemptsKept}
      )`
    }))
  }, Effect.mapError(failed))

  const show = Effect.fn("Playbooks.show")(function*(site: Site.Site) {
    const rows = yield* sql`SELECT mode, verdict, cleared_after_ms FROM playbook_attempts
      WHERE site = ${site} ORDER BY sequence`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Rows)),
      Effect.mapError(failed)
    )
    return playbookOf(site, Object.hasOwn(pinned, site) ? pinned[site] : undefined, rows)
  })

  const reset = Effect.fn("Playbooks.reset")(function*(site: Site.Site) {
    const forgotten = yield* sql`DELETE FROM playbook_attempts WHERE site = ${site} RETURNING sequence`.pipe(
      Effect.mapError(failed)
    )
    return forgotten.length
  })

  return Playbooks.of({ record, show, reset })
})

/** The Playbooks as a Layer, with the Modes the settings pin by Site, for the Engine to provide. */
export const layer = (pinnedModes: PinnedModesSettings = {}) => Layer.effect(Playbooks, make(pinnedModes))
