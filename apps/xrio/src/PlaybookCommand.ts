// SPDX-License-Identifier: AGPL-3.0-only
import { InvalidRequest, ResolvedMode, SiteName } from "@xrio/contract"
import { ReadPlaybookResetResponse, ReadPlaybookResponse } from "@xrio/sdk/effect"
import { Effect, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { jsonText, printableLine, writeOutput } from "./Output.ts"
import { engineFlags, type Refuse, withClient } from "./ThroughEngine.ts"

const isSiteName = Schema.is(SiteName)

/**
 * A Site as the command line gives it, `site`, refused (`Refuse`) as the
 * Engine's client refuses one before sending it, before any Engine is
 * reached: empty text, text longer than a DNS name, and `.` or `..`, which a
 * URL reads as a step through the path. A command line's text is always
 * well formed, as the runtime decodes it, so the client's check of that has
 * nothing to refuse here. Which text is a Site, and which a host inside one,
 * is the Engine's to read, by the Public Suffix List, and it answers with
 * `invalid_request` for one that is none.
 */
const checkSite = (site: string) => (refuse: Refuse) =>
  !isSiteName(site)
    ? refuse(new InvalidRequest({ message: "A Site is a host name, such as example.com, of at most 253 bytes" }))
    : site === "." || site === ".."
    ? refuse(new InvalidRequest({ message: `${site} is no Site: no path can name it` }))
    : Effect.void

/** The Modes a Playbook keeps a record of, in the order of their cost, the cheapest first, as the contract has them. */
const modes = ResolvedMode.literals

/** `count` of `what`, a noun that takes an `s` for any number but one. */
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`

/**
 * Writes a Site's Playbook as the Engine answered with it: with `--json` as
 * the envelope, read as a client reads it, so that a Mode a newer Engine pins
 * a Site to is written as it gave it; otherwise its Site and how many
 * attempts it keeps, the Mode its Site is pinned to, if any, a line for each
 * Mode it has attempts in, how many of them succeeded, and how long its
 * checks took to clear, when one did.
 */
const writePlaybook = Effect.fn("xrio.playbook.write")(function*(response: ReadPlaybookResponse, json: boolean) {
  if (json) {
    const encoded = yield* Schema.encodeEffect(ReadPlaybookResponse)(response).pipe(Effect.orDie)
    yield* writeOutput(jsonText(JSON.stringify(encoded)))
    return
  }
  const { checks, pinnedMode, site } = response.data
  const kept = modes.flatMap((mode) => {
    const record = response.data.modes[mode]
    return record === undefined ? [] : [{ mode, record }]
  })
  const attempts = kept.reduce((sum, { record }) => sum + record.attempts, 0)
  yield* writeOutput(
    `${printableLine(site)}: ${attempts === 0 ? "no attempts" : counted(attempts, "attempt")} kept`
  )
  if (pinnedMode !== undefined) yield* writeOutput(`Pinned to start in ${printableLine(pinnedMode)}`)
  for (const { mode, record } of kept) {
    yield* writeOutput(`${mode}: ${record.succeeded} of ${counted(record.attempts, "attempt")} succeeded`)
  }
  if (checks !== undefined) {
    yield* writeOutput(
      `Checks: ${counted(checks.cleared, "attempt")} met one that cleared, in ${checks.medianMs} ms at the median `
        + `and ${checks.longestMs} ms at the longest`
    )
  }
})

/**
 * Writes what a reset of a Site's Playbook did: with `--json` as the
 * envelope, otherwise its Site and how many of its attempts the Engine
 * forgot, none when there were none, which is no error.
 */
const writeReset = Effect.fn("xrio.playbook.writeReset")(function*(response: ReadPlaybookResetResponse, json: boolean) {
  if (json) {
    const encoded = yield* Schema.encodeEffect(ReadPlaybookResetResponse)(response).pipe(Effect.orDie)
    yield* writeOutput(jsonText(JSON.stringify(encoded)))
    return
  }
  const { forgotten, site } = response.data
  yield* writeOutput(
    `${printableLine(site)}: ${
      forgotten === 0 ? "no attempts to forget" : `forgot ${counted(forgotten, "attempt")}`
    }; its Playbook is learned again from its next attempts`
  )
})

const site = Argument.String("site").pipe(
  Argument.withDescription(
    "The Site, a registrable domain such as example.com, or a host that has none, such as an IP address or "
      + "localhost, in lowercase and punycode, with no port"
  )
)

/** `xrio playbook show <site>`: writes a Site's Playbook (`writePlaybook`). */
const show = Command.make("show", { site, ...engineFlags }, (input) =>
  withClient(
    "xrio.playbook.show",
    input,
    checkSite(input.site),
    (client) => Effect.flatMap(client.playbooks.show(input.site), (playbook) => writePlaybook(playbook, input.json))
  )).pipe(
    Command.withDescription(
      "Show a Site's Playbook: how the Engine's attempts there ended in each Mode, and how long its checks took to "
        + "clear"
    )
  )

/** `xrio playbook reset <site>`: forgets a Site's attempts, and writes how many there were (`writeReset`). */
const reset = Command.make("reset", { site, ...engineFlags }, (input) =>
  withClient(
    "xrio.playbook.reset",
    input,
    checkSite(input.site),
    (client) => Effect.flatMap(client.playbooks.reset(input.site), (done) => writeReset(done, input.json))
  )).pipe(
    Command.withDescription(
      "Forget a Site's attempts, so that its Playbook is learned again from scratch; a Mode the settings pin it to "
        + "stays pinned"
    )
  )

/** `xrio playbook ...`: what the Engine has learned works for each Site, read and forgotten through the Engine. */
export const playbookCommand = Command.make("playbook").pipe(
  Command.withDescription("Show or reset what the Engine has learned works for a Site"),
  Command.withSubcommands([show, reset])
)
