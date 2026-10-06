// SPDX-License-Identifier: AGPL-3.0-only
import { UnsupportedPersonaSchema } from "@xrio/contract"
import { Effect } from "effect"

/** An admitted finite ASCII expression and its maximum encoded input length. */
export interface NativePattern {
  readonly source: string
  readonly maximumBytes: number
}

interface Extent {
  readonly maximum: number
  readonly cost: number
  readonly repetitions: number
}

/**
 * Admit the subset whose language is unchanged by native full matching. The
 * JSON compiler already rejects Unicode/classes/escapes with different semantics;
 * this additional grammar admits finite whole-string expressions and bounds the
 * expansion before RE2 sees it. Unsupported definitions are never narrowed.
 */
export const nativePattern = Effect.fn("PersonaNativeGeneration.nativePattern")(
  function*(source: string, path: string) {
    const fail = (construct: string) => Effect.fail(new UnsupportedPersonaSchema({ path, construct }))
    if (source.length > 4096) return yield* fail("native expression exceeds 4096 source bytes")
    if (!source.startsWith("^") || !source.endsWith("$")) {
      return yield* fail("native pattern requires whole-string anchors")
    }
    const expression = source.slice(1, -1)
    let position = 0
    const bounded = (extent: Extent) => {
      if (extent.maximum > 4096 || extent.cost > 4096) {
        return fail("native pattern exceeds 4096 bytes or expanded operations")
      }
      return extent.repetitions <= 1000
        ? Effect.succeed(extent)
        : fail("native nested repetition exceeds RE2's count limit of 1000")
    }
    const decimal = Effect.fn("PersonaNativeGeneration.patternDecimal")(function*() {
      const start = position
      while (/[0-9]/.test(expression[position] ?? "x")) position++
      if (start === position) return yield* fail("native repetition requires a finite count")
      const digits = expression.slice(start, position)
      // JavaScript treats leading-zero counts as repetitions; RE2 treats them
      // as literal braces. Reject this semantic difference before emission.
      if (digits.length > 1 && digits.startsWith("0")) {
        return yield* fail("native repetition requires canonical decimal counts")
      }
      const value = Number(digits)
      if (!Number.isSafeInteger(value) || value > 1000) {
        return yield* fail("native repetition exceeds RE2's count limit of 1000")
      }
      return value
    })
    const sequence: (depth: number) => Effect.Effect<Extent, UnsupportedPersonaSchema> = Effect.fn(
      "PersonaNativeGeneration.patternSequence"
    )(function*(depth) {
      if (depth > 32) return yield* fail("native pattern exceeds 32 nested groups")
      let result: Extent = { maximum: 0, cost: 1, repetitions: 1 }
      while (position < expression.length && expression[position] !== "|" && expression[position] !== ")") {
        const character = expression[position++]
        let atom: Extent = { maximum: 1, cost: 2, repetitions: 1 }
        if (character === "(") {
          if (expression.slice(position, position + 2) === "?:") position += 2
          else if (expression[position] === "?") return yield* fail("unsupported native pattern group")
          atom = yield* alternatives(depth + 1)
          if (expression[position++] !== ")") return yield* fail("unterminated native pattern group")
          atom = { ...atom, cost: atom.cost + 2 }
        } else if (character === "[") {
          const start = position
          while (position < expression.length && expression[position] !== "]") {
            if (expression[position] === "\\") {
              position++
              if (expression[position] !== ".") return yield* fail("unsupported native class escape")
            }
            position++
          }
          if (position === start) return yield* fail("empty native ASCII class")
          if (expression[position++] !== "]") return yield* fail("unterminated native ASCII class")
        } else if (character === "\\") {
          if (expression[position++] !== ".") return yield* fail("unsupported native pattern escape")
        } else if (character === undefined || "^$.*+?{}]".includes(character)) {
          return yield* fail("unsupported native pattern token")
        }
        const quantifier = expression[position]
        if (quantifier === "*" || quantifier === "+") {
          return yield* fail("unbounded native ASCII pattern")
        }
        if (quantifier === "?") {
          position++
          atom = { ...atom, cost: atom.cost + 1 }
        } else if (quantifier === "{") {
          position++
          const minimum = yield* decimal()
          let maximum = minimum
          if (expression[position] === ",") {
            position++
            if (expression[position] === "}") return yield* fail("unbounded native ASCII pattern")
            maximum = yield* decimal()
          }
          if (minimum > maximum || expression[position++] !== "}") {
            return yield* fail("invalid finite native repetition")
          }
          // RE2 checks products along each nested repetition path. A zero
          // count does not erase an inner repetition from that parser check.
          atom = {
            maximum: atom.maximum * maximum,
            cost: (atom.cost + 1) * maximum + 1,
            repetitions: atom.repetitions * Math.max(maximum, 1)
          }
        }
        if (quantifier === "?" || quantifier === "{") {
          // Greediness affects chosen submatches, not full-match acceptance.
          if (expression[position] === "?") position++
        }
        result = yield* bounded({
          maximum: result.maximum + atom.maximum,
          cost: result.cost + atom.cost,
          repetitions: Math.max(result.repetitions, atom.repetitions)
        })
      }
      return result
    })
    const alternatives: (depth: number) => Effect.Effect<Extent, UnsupportedPersonaSchema> = Effect.fn(
      "PersonaNativeGeneration.patternAlternatives"
    )(function*(depth) {
      let result = yield* sequence(depth)
      while (expression[position] === "|") {
        position++
        const branch = yield* sequence(depth)
        result = yield* bounded({
          maximum: Math.max(result.maximum, branch.maximum),
          cost: result.cost + branch.cost + 2,
          repetitions: Math.max(result.repetitions, branch.repetitions)
        })
      }
      return result
    })
    const extent = yield* sequence(0)
    if (expression[position] === "|") {
      return yield* fail("native anchors must enclose the complete expression")
    }
    if (position !== expression.length) return yield* fail("unsupported native pattern suffix")
    return { source, maximumBytes: extent.maximum } satisfies NativePattern
  }
)
