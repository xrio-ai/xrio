// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Makes chai's deep equality compare an Error's fields, not its name, message
 * and code alone.
 *
 * chai 6 compares two Errors by `name`, `message` and `code`, and an Effect
 * `TaggedError`'s `name` is its tag and its `message` is empty unless it
 * declares one, so without this any two errors of one kind with the same
 * message and code compare equal, whatever their other fields hold. chai
 * reads this module's comparison, `chai.config.deepEqual`, in every deep
 * assertion of Vitest's and `@effect/vitest`'s `assert`: `deepEqual`,
 * `deepStrictEqual`, `notDeepEqual`, and the deep forms of `include`,
 * `property`, `keys` and `members`. It sees
 * each pair of values chai compares with it: an Error held anywhere chai looks,
 * and no other. So it does not see an Error that chai skips, as one in an
 * array's named property, or that chai compares without it, as what a `Date`'s
 * own `valueOf` returns. Object-subset `deepInclude` compares the second
 * object's own enumerable string keys one by one, so an Error given there is
 * checked by those, and not by its fields that are not enumerable or its
 * symbol keys.
 *
 * Its limits, each in a case nothing in the tests writes:
 * - Where chai sorts entries, a Set's or a Map's and what an object it
 *   compares as a generic object yields as an iterator, it sorts the whole
 *   entries, a Map's key and value together, by their `String` form, and
 *   pairs them in that order, keeping their own where those tie, as they do
 *   for errors of one name and message; so equal collections of errors in
 *   another order can compare unequal, and a negated assertion on them can
 *   pass falsely.
 * - A getter on an Error that gives another value each time it is read can
 *   make the comparison differ from chai's, which reads it a different number
 *   of times.
 * - What an Error's iterator yields is not compared.
 * - A proxy on an Error's prototype has its traps run as this module reads
 *   the Error, which can differ from how chai reads it.
 *
 * Every project in `vitest.config.ts` runs it before its tests.
 *
 * @module
 */
import { types } from "node:util"
import { chai } from "vitest"

/**
 * The fields compared of every Error beside its enumerable ones: those
 * chai compares, and those an Error holds without enumerating them: its
 * constructor's `cause`, an `AggregateError`'s `errors`, and a
 * `SuppressedError`'s `error` and `suppressed`. Each is compared on every
 * Error, so two Errors that differ in one they were given by
 * `Object.defineProperty` are unequal too.
 */
const errorFields = ["name", "message", "code", "cause", "errors", "error", "suppressed"] as const

/**
 * The keys chai's deep equality compares of an object: its enumerable string
 * keys, inherited ones included, and its own enumerable symbols.
 */
const enumerableKeys = (value: object): ReadonlyArray<PropertyKey> => {
  const keys: Array<PropertyKey> = []
  for (const key in value) keys.push(key)
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, symbol)) keys.push(symbol)
  }
  return keys
}

/**
 * An object's type as chai's deep equality reads it: its `Symbol.toStringTag`
 * when a string, else its built-in tag, which reads the tag again, as chai's
 * does.
 */
const typeOf = (value: object): { readonly type: string; readonly tag: unknown } => {
  const tag: unknown = Reflect.get(value, Symbol.toStringTag)
  return { type: typeof tag === "string" ? tag : Object.prototype.toString.call(value).slice(8, -1), tag }
}

const isObject = (value: unknown): value is object =>
  (typeof value === "object" && value !== null) || typeof value === "function"

type Equal = (left: unknown, right: unknown) => boolean

/**
 * Whether two Errors of one type have the same enumerable keys, and equal
 * values for those and for `errorFields`, each read once: their type tags'
 * values as `typeOf` read them.
 */
const errorsEqual = (left: Error, right: Error, leftTag: unknown, rightTag: unknown, equal: Equal) => {
  const keys = enumerableKeys(left)
  const rightKeys = enumerableKeys(right)
  if (keys.length !== rightKeys.length || !keys.every((key) => rightKeys.includes(key))) return false
  if (keys.includes(Symbol.toStringTag) && !equal(leftTag, rightTag)) return false
  const fields = new Set<PropertyKey>([...errorFields, ...keys])
  fields.delete(Symbol.toStringTag)
  return Array.from(fields).every((field) => equal(Reflect.get(left, field), Reflect.get(right, field)))
}

/** chai's deep equality, with each pair of Errors chai compares compared as above. */
const deepEqual = (left: unknown, right: unknown): boolean => {
  // The pairs being compared, each left value with the right ones, so that a
  // comparison that leads back to one still being compared ends, as chai's own does.
  const comparing = new WeakMap<object, WeakSet<object>>()
  const equal: Equal = (leftValue, rightValue) => chai.util.eql(leftValue, rightValue, options)
  const compare = (leftValue: object, rightValue: object, by: () => boolean) => {
    // Either way round, as chai's own cycle check is.
    if (comparing.get(rightValue)?.has(leftValue) === true) return true
    const compared = comparing.get(leftValue) ?? new WeakSet<object>()
    if (compared.has(rightValue)) return true
    comparing.set(leftValue, compared.add(rightValue))
    try {
      return by()
    } finally {
      compared.delete(rightValue)
    }
  }
  const options = {
    comparator: (leftValue: unknown, rightValue: unknown): boolean | null => {
      // A value is equal to itself, and chai says so before reading either.
      if (leftValue === rightValue || !isObject(leftValue) || !isObject(rightValue)) return null
      // Brand checks, which hold across realms and run no proxy's traps. An
      // Error equals no other value, where chai would trust a `Symbol.toStringTag`.
      const leftIsError = types.isNativeError(leftValue)
      if (leftIsError !== types.isNativeError(rightValue)) return false
      if (leftIsError && types.isNativeError(rightValue)) {
        // Two kinds of Error chai tells apart by their type, as a `DOMException` and an `Error`, are unequal; the
        // pair is checked for a cycle first, so that nothing is read again for one already being compared.
        return compare(
          leftValue,
          rightValue,
          () => {
            const leftType = typeOf(leftValue)
            const rightType = typeOf(rightValue)
            return leftType.type === rightType.type &&
              errorsEqual(leftValue, rightValue, leftType.tag, rightType.tag, equal)
          }
        )
      }
      return null
    }
  }
  return equal(left, right)
}

chai.config.deepEqual = deepEqual
