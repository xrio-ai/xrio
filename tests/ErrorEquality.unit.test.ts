// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { runInNewContext } from "node:vm"

class Gone extends Schema.TaggedError<Gone>()("Gone", { method: Schema.String }) {}
class Failed extends Schema.TaggedError<Failed>()("Failed", { message: Schema.String, cause: Schema.Unknown }) {}

const getDocument = new Gone({ method: "DOM.getDocument" })
const navigate = new Gone({ method: "Page.navigate" })

/** An Error of another realm, made by `node:vm`, with `method`. */
const made = (method: string): unknown => runInNewContext(`Object.assign(new Error("a"), { method: "${method}" })`)

/** An Error with `errors` set to `value`, not enumerable, as an `AggregateError` holds it. */
const hidden = (value: unknown) => Object.defineProperty(new Error("a"), "errors", { value })

/** A DOMException that inherits an enumerable `id` from its prototype. */
const inheriting = (id: number): unknown =>
  Object.setPrototypeOf(new DOMException("closed"), Object.assign(Object.create(DOMException.prototype), { id }))

/** An Error with an own enumerable type tag of `tag`. */
const taggedWith = (tag: unknown): unknown =>
  Object.defineProperty(new Error("closed"), Symbol.toStringTag, { value: tag, enumerable: true })

/** An Error of `id` whose type tag is a getter that gives `"Error"`. */
const withGetterTag = (id: number): unknown =>
  Object.defineProperty(Object.assign(new Error("closed"), { id }), Symbol.toStringTag, { get: () => "Error" })

/** A DOMException with a `cause` it does not enumerate, as a constructor gives one. */
const domExceptionCausedBy = (cause: unknown): unknown =>
  Object.defineProperty(new DOMException("closed"), "cause", { value: cause })

/** An Error with `field` set to `value`. */
const withField = (field: PropertyKey, value: unknown) => {
  const error = new Error("a")
  Object.defineProperty(error, field, { value, enumerable: true, writable: true, configurable: true })
  return error
}

// Each case fails without tests/ErrorEquality.ts, which every project runs first, but the one of a
// value equal to itself, which shows the module keeps chai's own answer there.
describe("deep equality with tests/ErrorEquality.ts", () => {
  it("tells two errors of a kind apart by their fields", () => {
    assert.notDeepEqual(getDocument, navigate)
    assert.deepStrictEqual(getDocument, new Gone({ method: "DOM.getDocument" }))
  })

  it("tells them apart in every deep assertion, and inside arrays and objects, and as a Map's keys", () => {
    assert.notDeepEqual([{ error: getDocument }], [{ error: navigate }])
    assert.notDeepInclude([getDocument], navigate)
    assert.notDeepPropertyVal({ error: getDocument }, "error", navigate)
    assert.notSameDeepMembers([getDocument], [navigate])
    assert.doesNotHaveAnyDeepKeys(new Map([[getDocument, 1]]), [navigate])
  })

  it("compares an error's cause, an AggregateError's errors, and symbol and __proto__ fields", () => {
    assert.notDeepEqual(new Error("a", { cause: 1 }), new Error("a", { cause: 2 }))
    assert.notDeepEqual(new AggregateError([1], "a"), new AggregateError([2], "a"))
    // A `cause` or `errors` that no constructor gave, on any Error, is compared as well.
    assert.notDeepEqual(hidden(1), hidden(2))
    assert.notDeepEqual(new SuppressedError(1, 0, "a"), new SuppressedError(2, 0, "a"))
    assert.notDeepEqual(new SuppressedError(1, 0, "a"), new SuppressedError(1, 2, "a"))
    const field = Symbol("field")
    assert.notDeepEqual(withField(field, 1), withField(field, 2))
    assert.notDeepEqual(withField("__proto__", 1), withField("__proto__", 2))
    // A name of its own is a field the other error does not have.
    assert.notDeepEqual(withField("name", "Error"), new Error("a"))
  })

  it("compares errors of another realm, and only Errors as Errors", () => {
    assert.notDeepEqual(made("DOM.getDocument"), made("Page.navigate"))
    assert.deepStrictEqual(made("DOM.getDocument"), made("DOM.getDocument"))
    assert.notDeepEqual(new Error(""), Object.create(Error.prototype))
    // Errors of two kinds that chai tells apart by their type tag, whatever fields they share.
    const aborted = new DOMException("closed", "AbortError")
    const posingAsAborted = Object.defineProperties(new Error("closed"), {
      name: { value: aborted.name },
      code: { value: aborted.code }
    })
    assert.notDeepEqual(aborted, posingAsAborted)
    // Inherited enumerable fields count, as chai counts them for a DOMException.
    assert.notDeepEqual(inheriting(1), inheriting(2))
    // An own enumerable type tag on one of two DOMExceptions is a key the other lacks.
    assert.notDeepEqual(
      new DOMException("closed"),
      Object.defineProperty(new DOMException("closed"), Symbol.toStringTag, { value: "DOMException", enumerable: true })
    )
    // Own enumerable type tags of one type, `Error`, are compared as fields.
    assert.notDeepEqual(taggedWith(1), taggedWith(2))
    // A tag getter that gives "Error", and a DOMException, are compared by their fields too.
    assert.notDeepEqual(withGetterTag(1), withGetterTag(2))
    assert.notDeepEqual(domExceptionCausedBy(1), domExceptionCausedBy(2))
    // The type is read as chai reads it: a tag that is no string at first is read again.
    let typeReads = 0
    const retagged = Object.defineProperty(new Error("closed"), Symbol.toStringTag, {
      get: () => (++typeReads === 1 ? undefined : "OtherError")
    })
    assert.notDeepEqual(retagged, new Error("closed"))
    const posing = Object.assign(Object.create(Error.prototype), { [Symbol.toStringTag]: "Error", message: "a" })
    assert.notDeepEqual(new Error("a"), posing)
  })

  it("finds a value equal to itself before reading it", () => {
    let reads = 0
    const changing = new Error("a")
    Object.defineProperty(changing, "count", { get: () => ++reads, enumerable: true })
    assert.deepStrictEqual(changing, changing)
    // Each field is read once, an enumerable `message` too, as chai reads it.
    let messages = 0
    const counting = new Error()
    Object.defineProperty(counting, "message", { get: () => String(++messages), enumerable: true })
    assert.deepStrictEqual(counting, Object.defineProperty(new Error(), "message", { value: "1", enumerable: true }))
    // The type tag is read once, as chai reads it.
    let tags = 0
    const tagged = Object.defineProperty(new Error("closed"), Symbol.toStringTag, {
      get: () => (++tags === 1 ? "Error" : "Changed"),
      enumerable: true
    })
    assert.deepStrictEqual(
      tagged,
      Object.defineProperty(new Error("closed"), Symbol.toStringTag, { value: "Error", enumerable: true })
    )
    // A pair in a cycle is checked before its type is read again.
    let cycleTags = 0
    const looping = Object.defineProperty(new Error("closed"), Symbol.toStringTag, {
      get: () => (++cycleTags === 1 ? "Error" : "Changed")
    })
    const plain = new Error("closed")
    Reflect.set(looping, "cause", plain)
    Reflect.set(plain, "cause", looping)
    const loopingOther = new Error("closed")
    const plainOther = new Error("closed")
    Reflect.set(loopingOther, "cause", plainOther)
    Reflect.set(plainOther, "cause", loopingOther)
    assert.deepStrictEqual(looping, loopingOther)
    assert.strictEqual(cycleTags, 1)
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    assert.deepStrictEqual(proxy, proxy)
  })

  it("compares errors whose fields lead back to them", () => {
    const left = new Failed({ message: "a", cause: [] })
    const right = new Failed({ message: "a", cause: [] })
    Reflect.set(left, "cause", left)
    Reflect.set(right, "cause", right)
    assert.deepStrictEqual(left, right)
    assert.notDeepEqual(left, new Failed({ message: "a", cause: 1 }))
    // A pair met the other way round is the same pair, so a field is not read again for it.
    let codes = 0
    const one = new Error("a")
    const other = new Error("a")
    Object.defineProperty(one, "code", { get: () => String(++codes) })
    Object.defineProperty(other, "code", { value: "1" })
    Reflect.set(one, "cause", other)
    Reflect.set(other, "cause", one)
    assert.deepStrictEqual(one, other)
  })
})
