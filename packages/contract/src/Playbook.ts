// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { requestMetaAlone, ResolvedMode } from "./Common.ts"
import { described } from "./Field.ts"

/**
 * A Site as a request names one: a registrable domain, such as
 * `amazon.com`, which holds `shop.amazon.com` too, or a host with none, such
 * as an IP address or `localhost`, which is a Site of its own. It is held to
 * a DNS name's 253 bytes, the most any host that can be fetched has. Which
 * text is a Site, and which is a host inside one, the Engine reads by the
 * Public Suffix List.
 */
export const SiteName = Schema.String.check(
  Schema.makeFilter((name: string) =>
    name === ""
      ? "Expected a Site, such as example.com, not empty text"
      : new TextEncoder().encode(name).length > 253
      ? "Expected a Site of at most 253 bytes, as long as a DNS name may be"
      : undefined
  )
)

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How a Site's latest attempts in one Mode ended, as its Playbook keeps them. */
export const PlaybookModeRecord = Schema.Struct({
  /** How many attempts the Playbook keeps in the Mode: its latest, up to as many as the Engine keeps of one Mode. */
  attempts: described(Count, "How many attempts the Playbook keeps in the Mode: its latest"),
  /**
   * How many of them succeeded: their Verdict `ok`, and in `http`, a page
   * that showed enough of its text to be read as the page a browser shows.
   * An `http` attempt of a page the Engine reads without such a count, as a
   * PDF, plain text or JSON, or one kept before the Engine counted, counts
   * by its Verdict alone.
   */
  succeeded: described(
    Count,
    "How many of them succeeded: their Verdict ok, and in http a page that showed enough of its text, or one the " +
      "Engine reads without such a count, as a PDF, plain text or JSON, by its Verdict alone"
  ),
  /** `succeeded` as a share of `attempts`, from 0 to 1. */
  successRate: described(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    "succeeded as a share of attempts, from 0 to 1"
  )
})

/** How long a Site's checks took to clear, over the attempts its Playbook keeps that met one. */
export const PlaybookChecks = Schema.Struct({
  /** How many of the attempts met a check that then cleared, as one in the browser does once it passes. */
  cleared: described(Count, "How many of the attempts met a check that then cleared"),
  /** The middle of their times, from the check's Verdict to the page that replaced it, or the mean of the two middle ones. */
  medianMs: described(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    "The middle of their times, in milliseconds from the check's Verdict to the page that replaced it, or the mean " +
      "of the two middle ones"
  ),
  /** The longest of their times. */
  longestMs: described(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)), "The longest of their times")
})

/**
 * What the Engine has learned works for a Site, from its own attempts
 * there, which `auto` reads to choose where an attempt starts: how its
 * attempts in each Mode ended, and how long its checks took to clear. It is
 * kept on the machine that learned it and sent nowhere but to the Engine's
 * own clients, and a Site with no attempt for a while is forgotten. A Site
 * the Engine has no attempts at has a Playbook all the same, with no Modes.
 */
export const Playbook = Schema.Struct({
  site: described(SiteName, "The Site, as the Engine writes one"),
  /** The Mode the Engine's settings pin the Site's attempts to start in, if they pin one; a reset keeps it. */
  pinnedMode: Schema.optionalKey(
    described(ResolvedMode, "The Mode the Engine's settings pin the Site's attempts to start in; a reset keeps it")
  ),
  /** How its attempts in each Mode ended; a Mode it has no attempts in is left out. */
  modes: described(
    Schema.Struct({
      http: Schema.optionalKey(described(PlaybookModeRecord, "How its attempts in http ended")),
      headless: Schema.optionalKey(described(PlaybookModeRecord, "How its attempts in headless ended")),
      headed: Schema.optionalKey(described(PlaybookModeRecord, "How its attempts in headed ended"))
    }),
    "How its attempts in each Mode ended; a Mode it has no attempts in is left out"
  ),
  /** How long its checks took to clear, when one did. */
  checks: Schema.optionalKey(described(PlaybookChecks, "How long its checks took to clear, when one did"))
})
export type Playbook = typeof Playbook.Type

/** The answer to a read of a Site's Playbook: it in `data`, and the request's id alone in `meta`, which obtained nothing. */
export const PlaybookResponse = Schema.Struct({
  data: described(Playbook, "The Site's Playbook"),
  meta: requestMetaAlone
})
export type PlaybookResponse = typeof PlaybookResponse.Type

/**
 * What a reset of a Site's Playbook did: the Site, and how many of its
 * attempts the Engine forgot, so that its Playbook is learned again from
 * scratch. 0 when there was nothing to forget, which is no error: the Site
 * ends with no attempts either way. Beside another Engine that holds the
 * database's write lock at that moment, an attempt recorded just before the
 * reset can land after it, so the Site may then hold that one attempt.
 */
export const PlaybookReset = Schema.Struct({
  site: described(SiteName, "The Site, as the Engine writes one"),
  forgotten: described(Count, "How many of its attempts the Engine forgot: 0 when there were none")
})
export type PlaybookReset = typeof PlaybookReset.Type

/** The answer to a reset of a Site's Playbook: what it did in `data`, and the request's id alone in `meta`. */
export const PlaybookResetResponse = Schema.Struct({
  data: described(PlaybookReset, "What the reset did"),
  meta: requestMetaAlone
})
export type PlaybookResetResponse = typeof PlaybookResetResponse.Type
