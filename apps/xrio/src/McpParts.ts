// SPDX-License-Identifier: AGPL-3.0-only
import type { TelemetryExport } from "@xrio-ai/engine"
import { Clock, Context, Effect, Layer, Result, Schedule, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { constants } from "node:buffer"
import { randomUUID } from "node:crypto"
import { BatchCursor, InvalidRequest, JobId, NotFound } from "xrio-contract"

/**
 * The most characters of a result one call of a tool gives, about 20,000 as
 * agent-facing interfaces split long pages: a longer result is held by the
 * Engine and given a part at a time (`HeldResults`).
 */
export const maxPartLength = 20_000

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

/**
 * Where the part of `text` that starts at `start` ends, so that each part
 * holds `maxPartLength` characters at most and its last paragraph whole
 * where it can: everything left, when it fits; otherwise just after the last
 * blank line within the part, which ends a paragraph in Markdown; otherwise
 * just after its last line break; otherwise at the most it holds, one fewer
 * where that would split a character in two, and one fewer again where that
 * would part a backslash from the character it escapes (`escapes`). A blank
 * line or a line break counts only in the part's second half, so that no
 * part is cut short to less than half of what it holds. The parts from 0,
 * each starting where the one before ends, are the text whole, once and in
 * order.
 */
export const partEnd = (text: string, start: number): number => {
  const limit = start + maxPartLength
  if (text.length <= limit) return text.length
  const part = text.slice(start, limit)
  const half = maxPartLength / 2
  const paragraph = part.lastIndexOf("\n\n") + 2
  if (paragraph > half) return start + paragraph
  const line = part.lastIndexOf("\n") + 1
  if (line > half) return start + line
  const whole = isHighSurrogate(text.charCodeAt(limit - 1)) && isLowSurrogate(text.charCodeAt(limit))
    ? limit - 1
    : limit
  return escapes(text, start, whole) ? whole - 1 : whole
}

/**
 * Whether the character before `end` is a backslash that escapes the one at
 * `end`, in the part that starts at `start` read alone, as a client reads
 * it: the last of a run of backslashes of odd length within the part, since
 * each pair writes one backslash. Parted from it, the character would start
 * the next part bare, where Markdown reads it as written: a backtick there
 * would open a code span, or close one, that the text never had. The run is
 * counted within the part alone, so that a run of any length is read once
 * across its parts; a part that ended within it ended after a run of even
 * length, so the parts' runs pair as the whole run does.
 */
const escapes = (text: string, start: number, end: number) => {
  let run = 0
  while (end - 1 - run >= start && text[end - 1 - run] === "\\") run += 1
  return run % 2 === 1
}

/**
 * The MCP server's tools, each of which takes back only a cursor of its own
 * tool, read from the place it names: named once, where the Engine's
 * telemetry keeps them (`mcpToolNames`).
 */
export type ToolName = (typeof TelemetryExport.mcpToolNames)[number]

/**
 * Where a tool goes on, as a cursor it gave names it: within a result the
 * Engine holds (`held`), at the character `at`; or at the part of a job's
 * pages, a Batch's or a Crawl's, that the contract's cursor `cursor` names,
 * which the `job` tool reads anew.
 */
export type CursorTarget =
  | { readonly _tag: "Held"; readonly id: string; readonly at: number }
  | { readonly _tag: "JobPart"; readonly job: JobId; readonly cursor: BatchCursor }

/**
 * The most characters a tool takes of a cursor: 256. One a tool gives is far
 * shorter: base64url of a held result's place and its UUID takes 59 to 64,
 * and of a job's part, the contract's cursor and a job's id, a UUID too,
 * 120 to 126. A longer one is refused before anything reads it, with a
 * message that quotes nothing of it, so that no error's cut reads it.
 */
export const maxCursorLength = 256

/**
 * A cursor as a tool takes it back: the text a part gave, which a client
 * sends back unchanged and treats as opaque, holding it to no pattern, this
 * one included, which is the form the Engine writes today and may change. It
 * is base64url, with no padding, of what it names (`cursorOf`).
 */
export const ToolCursor = Schema.String.check(
  Schema.isMaxLength(maxCursorLength, { message: `Expected a cursor of at most ${maxCursorLength} characters` }),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/u, { message: "Expected a cursor, as a part of a tool's result gives one" })
).annotate({
  description: "Where to go on, as the part before gave it, sent back unchanged. A client treats a cursor as "
    + "opaque text: it holds it to no pattern, the one given here included, which is the form the Engine writes "
    + "today and may change"
})

/**
 * The cursor of `target`: base64url of `h.<at>.<id>` for a held result, and
 * of `b.<cursor>.<job>` for a part of a job's pages, the contract's cursor
 * holding no `.`. The `b` is from when a Batch was the one kind of job, kept
 * so that a cursor an Engine gave then still reads on.
 */
export const cursorOf = (target: CursorTarget): string =>
  Base64Url.encode(target._tag === "Held" ? `h.${target.at}.${target.id}` : `b.${target.cursor}.${target.job}`)

const isBatchCursor = Schema.is(BatchCursor)

/**
 * A cursor's text, as `cursorOf` writes it: a held result's by its id, which
 * is a version 4 UUID in lowercase, as `randomUUID` writes it, or a job's
 * part.
 */
const cursorText =
  /^(?:h\.(?<at>[0-9]+)\.(?<id>[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})|b\.(?<cursor>[^.]+)\.(?<job>.+))$/su

/**
 * Whether `at` is a place a held result's cursor can name: a whole number
 * past a result's start and before the longest text the JavaScript engine
 * holds (`MAX_STRING_LENGTH`), where no result ends. A cursor at such a place
 * of a result its tool holds, where no part ended, is read from there: a
 * stated limit, since what it reads is the result its holder may read whole.
 */
export const isPlace = (at: number): boolean => Number.isSafeInteger(at) && at > 0 && at < constants.MAX_STRING_LENGTH

/**
 * What a client's `cursor` names, for one in the one form `cursorOf` writes:
 * any other, one that does not read as a cursor, names no id a held result
 * could have or a place that is no result's (`isPlace`), at or before a
 * result's start or at or past the longest text there can be, or is written
 * otherwise, is refused with `invalid_request`. Whether what it names is
 * still there, of the tool that reads it, and the place within it, is for the
 * held results, or the job, to say.
 */
export const readCursor = Effect.fn("McpParts.readCursor")(function*(cursor: string) {
  const decoded = Result.getOrUndefined(Base64Url.decodeString(cursor))
  const read = decoded === undefined ? undefined : cursorText.exec(decoded)?.groups
  const target: CursorTarget | undefined = read?.["id"] !== undefined && isPlace(Number(read["at"]))
    ? { _tag: "Held", id: read["id"], at: Number(read["at"]) }
    : read?.["job"] !== undefined && isBatchCursor(read["cursor"])
    ? { _tag: "JobPart", job: JobId.make(read["job"]), cursor: read["cursor"] }
    : undefined
  // Written again from what it reads, so that each cursor has one form: base64url can write the same bytes in more
  // than one, a decoder takes bytes that are not UTF-8, and a position can be written with leading zeros.
  if (target !== undefined && cursorOf(target) === cursor) return target
  return yield* new InvalidRequest({ message: "The cursor is not one a part of a tool's result gives" })
})

/**
 * A part of a tool's result: its text, where it starts and ends among the
 * result's `length` characters, whether the result is an error's, and, while
 * more follows, the cursor that reads on: the rest of the result, or, after a
 * held read of a job's pages, the job's next part.
 */
export interface Part {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly length: number
  readonly isError: boolean
  readonly next?: string | undefined
  /** What a later part says before its text, of what that text is part of (`HeldOptions.leadAt`). */
  readonly lead?: string | undefined
}

/**
 * The most characters of results the Engine holds at once for their parts to
 * be read: 64 Mi, about 128 MiB as JavaScript keeps text. Past it, the result
 * read least recently is let go, until the rest fit, but the one just held,
 * which is kept alone when it is longer, whatever makes it so: a Fetch of
 * several large pages, a part of a job's pages, or one page whose rendering,
 * its heading, header and content, is that long.
 */
export const maxHeldLength = 64 * 2 ** 20

/** How long the Engine holds a result after it was last read: 30 minutes. */
export const heldForMs = 30 * 60_000

/**
 * How often the held results let go of those not read for `heldForMs`,
 * whether or not a call comes: once a minute, so that a result is let go
 * within a minute of its time, however long the Engine then runs idle.
 */
export const sweepEveryMs = 60_000

/** A result held, as `HeldResults` keeps it. */
interface Held {
  readonly tool: ToolName
  readonly text: string
  readonly after: string | undefined
  readonly isError: boolean
  readonly leadAt: ((start: number) => string | undefined) | undefined
  readAt: number
}

/**
 * What a result is held with: the cursor to give at its end, whether it is
 * an error's, and what a later part that starts at a place of the text says
 * before it (`leadAt`), as that it is within a page the site refused, whose
 * mark the first part gave.
 */
export interface HeldOptions {
  readonly after?: string | undefined
  readonly isError?: boolean | undefined
  readonly leadAt?: ((start: number) => string | undefined) | undefined
}

/**
 * The results of tools' calls longer than a part (`maxPartLength`), which the
 * Engine holds so that a client reads them a part at a time by the cursor
 * each part gives, in the Engine's memory and nowhere else: so a result is
 * read as it was when it was made, and is gone when the Engine stops. Each is
 * let go within `sweepEveryMs` of `heldForMs` after its last read, at once
 * once its time has passed when a call comes, and sooner when the results
 * would pass `maxHeldLength`, the one just held aside.
 */
export class HeldResults extends Context.Service<HeldResults, {
  /**
   * The first part of `text`, the result of a call of `tool`, holding the
   * rest, when there is more, for the cursor the part gives; with
   * `options.after`, the cursor to give once the result has been read to its
   * end, when it has one, as a read of a job's pages has for the job's next
   * part; and `options.isError`, whether every part is an error's.
   */
  readonly first: (tool: ToolName, text: string, options?: HeldOptions) => Effect.Effect<Part>
  /**
   * The part of the result held as `id` that starts at `at`, for a cursor
   * `tool` gave: `not_found` once the result has been let go, and
   * `invalid_request` for a cursor of another tool's, or for a place at or
   * past the result's end.
   */
  readonly next: (tool: ToolName, id: string, at: number) => Effect.Effect<Part, NotFound | InvalidRequest>
  /** How many characters of results are held now. */
  readonly length: Effect.Effect<number>
}>()("xrio/xrio/McpParts/HeldResults") {}

/** The part of `held`, the result held as `id`, that starts at `start`. */
const partOf = (held: Held, id: string, start: number): Part => {
  const end = partEnd(held.text, start)
  const next = end < held.text.length ? cursorOf({ _tag: "Held", id, at: end }) : held.after
  const lead = start === 0 ? undefined : held.leadAt?.(start)
  return {
    text: held.text.slice(start, end),
    start,
    end,
    length: held.text.length,
    isError: held.isError,
    next,
    ...(lead === undefined ? {} : { lead })
  }
}

/**
 * Makes the held results of one Engine, none at first, with a sweep that lets
 * go of those whose time has passed every `sweepEveryMs`, until the scope
 * closes.
 */
export const make = Effect.gen(function*() {
  // In the order they were last read, least recently first, as a `Map` keeps what it was given.
  const results = new Map<string, Held>()
  let length = 0
  const letGo = (id: string, held: Held) => {
    results.delete(id)
    length -= held.text.length
  }
  // Each result not read for `heldForMs`, which are the first in the map.
  const letGoExpired = (now: number) => {
    for (const [id, held] of results) {
      if (now - held.readAt < heldForMs) return
      letGo(id, held)
    }
  }
  yield* Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => Effect.sync(() => letGoExpired(now))),
    Effect.repeat(Schedule.spaced(sweepEveryMs)),
    Effect.forkScoped
  )
  return HeldResults.of({
    first: Effect.fn("HeldResults.first")(function*(tool: ToolName, text: string, options: HeldOptions = {}) {
      const now = yield* Clock.currentTimeMillis
      letGoExpired(now)
      const isError = options.isError === true
      if (text.length <= maxPartLength) {
        return { text, start: 0, end: text.length, length: text.length, isError, next: options.after }
      }
      const held: Held = { tool, text, after: options.after, isError, leadAt: options.leadAt, readAt: now }
      const id = randomUUID()
      for (const [oldest, kept] of results) {
        if (length + text.length <= maxHeldLength) break
        letGo(oldest, kept)
      }
      results.set(id, held)
      length += text.length
      return partOf(held, id, 0)
    }),
    next: Effect.fn("HeldResults.next")(function*(tool, id, at) {
      const now = yield* Clock.currentTimeMillis
      letGoExpired(now)
      const held = results.get(id)
      if (held === undefined) {
        return yield* new NotFound({
          message: `The result the cursor reads is no longer held: the Engine lets one go ${
            heldForMs / 60_000
          } minutes after its last read, sooner when it holds too many, and when it stops. Call ${tool} again`
        })
      }
      if (held.tool !== tool) {
        return yield* new InvalidRequest({ message: `The cursor is one the ${held.tool} tool gave: call it with it` })
      }
      // Within the result: a place at or past its end names nothing of it.
      if (at >= held.text.length) {
        return yield* new InvalidRequest({ message: "The cursor is not one a part of a tool's result gives" })
      }
      // Read now, so it moves to the end, among those read last.
      results.delete(id)
      held.readAt = now
      results.set(id, held)
      return partOf(held, id, at)
    }),
    length: Effect.sync(() => length)
  })
})

/** The held results of an Engine, none at first, for the MCP server it serves, swept until the Layer closes. */
export const layer = Layer.effect(HeldResults, make)
