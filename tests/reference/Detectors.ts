// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import { readFileSync } from "node:fs"

/**
 * Open-source fingerprinting libraries the harness runs in both browsers, so
 * that each one reads Xrio Browser as it reads Chrome for Testing of the
 * reference's version.
 * They are pinned and served by the fixture, without a network; see
 * `detectors/manifest.json` for their sources, licenses and the one change.
 */
export const detectorNames = ["creepjs", "botd", "fpscanner"] as const
export type DetectorName = typeof detectorNames[number]

/** Where each library's page is served. CreepJS checks that its page and workers run under `/docs/`. */
export const detectorPaths: Readonly<Record<DetectorName, string>> = {
  creepjs: "/docs/",
  botd: "/botd/",
  fpscanner: "/fpscanner/"
}

const read = (path: string) => readFileSync(new URL(`detectors/${path}`, import.meta.url), "utf8")

/** The libraries' files, by the path the fixture serves each at, with its content type. */
export const detectorFiles: Readonly<Record<string, readonly [type: string, body: string]>> = {
  "/docs/": ["text/html", read("creepjs/index.html")],
  "/docs/creep.js": ["text/javascript", read("creepjs/creep.js")],
  "/docs/style.min.css": ["text/css", read("creepjs/style.min.css")],
  "/docs/capture.js": ["text/javascript", read("creepjs/capture.js")],
  "/botd/": ["text/html", read("botd/index.html")],
  "/botd/botd.esm.js": ["text/javascript", read("botd/botd.esm.js")],
  "/botd/capture.js": ["text/javascript", read("botd/capture.js")],
  "/fpscanner/": ["text/html", read("fpscanner/index.html")],
  "/fpscanner/fpScanner.es.js": ["text/javascript", read("fpscanner/fpScanner.es.js")],
  "/fpscanner/capture.js": ["text/javascript", read("fpscanner/capture.js")]
}

const Flags = Schema.Record(Schema.String, Schema.Boolean)
const Failed = Schema.Struct({ error: Schema.String })

const CreepJs = Schema.Struct({
  headless: Schema.Struct({ likeHeadless: Flags, headless: Flags, stealth: Flags }),
  lies: Schema.Struct({ totalLies: Schema.Number, data: Schema.Record(Schema.String, Schema.Unknown) })
})

const BotD = Schema.Struct({
  result: Schema.Struct({ bot: Schema.Boolean, botKind: Schema.optionalKey(Schema.String) }),
  detections: Schema.Record(Schema.String, Schema.Struct({ bot: Schema.Boolean }))
})

const FpScanner = Schema.Struct({
  fastBotDetection: Schema.Boolean,
  fastBotDetectionDetails: Schema.Record(Schema.String, Schema.Struct({ detected: Schema.Boolean }))
})

/** `detail` as `{ name: value }` in name order, for a stable comparison. */
const sorted = <A>(record: Readonly<Record<string, A>>) =>
  Object.fromEntries(Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)))

/** Each library's summary of what its page posted, or undefined for a post that is not its output. */
const summaries: Readonly<Record<DetectorName, (posted: unknown) => unknown>> = {
  creepjs: (posted) => {
    const decoded = Schema.decodeUnknownOption(CreepJs)(posted)
    if (decoded._tag === "None") return undefined
    const { headless, lies } = decoded.value
    return {
      likeHeadless: sorted(headless.likeHeadless),
      headless: sorted(headless.headless),
      stealth: sorted(headless.stealth),
      totalLies: lies.totalLies,
      lies: Object.keys(lies.data).toSorted()
    }
  },
  botd: (posted) => {
    const decoded = Schema.decodeUnknownOption(BotD)(posted)
    if (decoded._tag === "None") return undefined
    // Not BotD's verdict and its kind, which follow from the detections: they
    // are compared one by one, as fpscanner's checks are.
    const { detections } = decoded.value
    return {
      detections: sorted(Object.fromEntries(Object.entries(detections).map(([check, { bot }]) => [check, bot])))
    }
  },
  fpscanner: (posted) => {
    const decoded = Schema.decodeUnknownOption(FpScanner)(posted)
    if (decoded._tag === "None") return undefined
    // Not fpscanner's aggregate verdict, which is whether any check found
    // something: the checks are compared one by one, and an allowed one would
    // otherwise also turn the aggregate.
    const { fastBotDetectionDetails } = decoded.value
    return {
      checks: sorted(
        Object.fromEntries(Object.entries(fastBotDetectionDetails).map(([check, { detected }]) => [check, detected]))
      )
    }
  }
}

const libraryNames: Readonly<Record<DetectorName, string>> = {
  creepjs: "CreepJS",
  botd: "BotD",
  fpscanner: "fpscanner"
}

/**
 * What a library concluded, from what its page posted: its verdict, and each
 * flag behind it, so that a difference names the check. A post that is not
 * the library's output, or reports the library's own failure, is kept as an
 * error, which then differs from the other browser's verdict.
 */
export const summarize = (name: DetectorName, posted: unknown): unknown => {
  const failed = Schema.decodeUnknownOption(Failed)(posted)
  if (failed._tag === "Some") return { error: failed.value.error }
  return summaries[name](posted) ?? { error: `not ${libraryNames[name]}'s output` }
}
