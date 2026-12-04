// SPDX-License-Identifier: AGPL-3.0-only
import { type CdpError, CdpProtocolError, type Page } from "@xrio-dev/driver"
import { Effect, Option, Ref, Schema } from "effect"
import { browserEventBound } from "./Launch.ts"

/** A poll that ended without finding its element as its caller needs it; the message says what the last read found. */
class ReportTimeout extends Schema.TaggedError<ReportTimeout>()("ReportTimeout", {
  message: Schema.String
}) {}

/** What one read of an element found: the value its caller needs, or why the poll goes on. */
type Found<A> = { readonly value: A } | { readonly notYet: string }

/** A read that found what its caller needs. */
export const found = <A>(value: A): Found<A> => ({ value })

/** A read that did not, and why, which the poll's timeout names should it be the last. */
export const notYet = <A>(why: string): Found<A> => ({ notYet: why })

/**
 * Whether the browser answered that a node id it gave has been dropped.
 * Blink drops a main frame's node ids when its document finishes parsing
 * (`InspectorDOMAgent::DomContentLoadedEventFired`), so a read that starts
 * before then can lose the ids it was just given. A predicate, not a type
 * guard: every other `CdpProtocolError` still fails the poll.
 */
const isDroppedNode = (error: unknown): boolean =>
  error instanceof CdpProtocolError && error.code === -32000 && error.message === "Could not find node with given id"

/**
 * Polls `page` until its document has an element `selector` and `read` finds
 * in it what the caller needs, and returns that. A page read before it has
 * loaded may not have the element yet, may have it without what the caller
 * waits for, or may drop the node ids just read: each of these, and nothing
 * else, means not yet. Fails with `ReportTimeout`, naming what the last read
 * found, after the suite's `browserEventBound`.
 */
export const pollElement = Effect.fn("Report.pollElement")(function*<A, E>(
  page: Page.Page,
  selector: string,
  read: (nodeId: number) => Effect.Effect<Found<A>, E | CdpError>
) {
  const lastRead = yield* Ref.make("nothing, since no read finished")
  // Records what this read found, and yields none, which the loop takes as not yet.
  const goOn = (why: string) => Ref.set(lastRead, why).pipe(Effect.as(Option.none<A>()))
  const once = Effect.gen(function*() {
    const { root } = yield* page.send("DOM.getDocument", {})
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    if (nodeId === 0) return yield* goOn(`no ${selector}`)
    const result = yield* read(nodeId)
    return "value" in result ? Option.some(result.value) : yield* goOn(result.notYet)
  }).pipe(Effect.catchIf(isDroppedNode, () => goOn("dropped node ids")))
  return yield* Effect.gen(function*() {
    while (true) {
      const result = yield* once
      if (Option.isSome(result)) return result.value
      yield* Effect.sleep("20 millis")
    }
  }).pipe(Effect.timeoutOrElse({
    duration: browserEventBound,
    orElse: () =>
      Effect.flatMap(Ref.get(lastRead), (last) =>
        Effect.fail(
          new ReportTimeout({
            message: `No ${selector} as needed within ${browserEventBound}; the last read found ${last}`
          })
        ))
  }))
})

/** Where an element's attribute is, and which of its values the caller takes. */
interface AttributeOptions<A> {
  /** The element, `#report` unless given. */
  readonly selector?: string
  /** The attribute the page writes its value to. */
  readonly attribute: string
  /** Whether the poll can end with this value; any value, unless given. */
  readonly accept?: (value: NoInfer<A>) => boolean
}

/** Polls for the element's attribute, read with `decode`, until `accept` takes what it read. */
const pollAttribute = <A, E>(
  page: Page.Page,
  options: AttributeOptions<A>,
  decode: (value: string) => Effect.Effect<A, E>
) =>
  pollElement(page, options.selector ?? "#report", (nodeId) =>
    Effect.gen(function*() {
      const { attributes } = yield* page.send("DOM.getAttributes", { nodeId })
      const index = attributes.indexOf(options.attribute)
      const value = index === -1 ? undefined : attributes[index + 1]
      if (value === undefined) return notYet<A>(`no ${options.attribute}`)
      const read = yield* decode(value)
      return options.accept === undefined || options.accept(read)
        ? found(read)
        : notYet<A>(`a ${options.attribute} not yet as needed`)
    }))

/** Polls, as `pollElement` does, until the element's attribute is set to a value `accept` takes, and returns it. */
export const attributeOf = Effect.fn("Report.attributeOf")(function*(
  page: Page.Page,
  options: AttributeOptions<string>
) {
  return yield* pollAttribute(page, options, Effect.succeed)
})

/**
 * Polls, as `pollElement` does, until the element's attribute is set to JSON
 * that `schema` decodes and `accept` takes, and returns what `schema`
 * decoded. A value `schema` cannot decode fails the poll.
 */
export const reportOf = Effect.fn("Report.reportOf")(function*<A>(
  page: Page.Page,
  schema: Schema.Codec<A>,
  options: AttributeOptions<A>
) {
  return yield* pollAttribute(page, options, Schema.decodeUnknownEffect(Schema.fromJsonString(schema)))
})
