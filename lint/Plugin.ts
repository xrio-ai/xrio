// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The repository's own lint rules, which oxlint loads as a JavaScript plugin
 * named `xrio` (see `.oxlintrc.json`).
 *
 * @module
 */
import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins"

/** The `Effect` functions that make a traced or untraced function from a body. */
const functionConstructors: ReadonlySet<string> = new Set(["fn", "fnUntraced", "fnUntracedEager"])

const isFunctionConstructor = (node: ESTree.Expression | ESTree.Super): boolean =>
  node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" &&
  node.object.name === "Effect" && functionConstructors.has(node.property.name)

/**
 * The body a call hands to `Effect.fn` or its untraced forms, written either
 * `Effect.fn(body)` or `Effect.fn("name")(body)`.
 */
const effectFunctionBody = (
  call: ESTree.CallExpression
): ESTree.Function | ESTree.ArrowFunctionExpression | undefined => {
  const { callee } = call
  const constructs = isFunctionConstructor(callee) ||
    (callee.type === "CallExpression" && isFunctionConstructor(callee.callee))
  const body = call.arguments[0]
  return constructs && (body?.type === "FunctionExpression" || body?.type === "ArrowFunctionExpression")
    ? body
    : undefined
}

/**
 * Asks for a type on every parameter with a default in an `Effect.fn` body.
 *
 * `Effect.fn` types its body as `(...args: Args) => ...` with
 * `Args extends Array<any>`, so unless an outer function type is given, as
 * when the result is assigned to a typed variable, each parameter of the body
 * is contextually typed `any`. The compiler uses a contextual parameter type
 * before a default's type, so a parameter with a default is `any` too. The
 * implicit-any checks, the compiler's own and the Effect language service's
 * for `Effect.fn` bodies, take a default as if it gave a type, so they report
 * only a parameter with neither. This rule reads syntax alone, so it also asks
 * for a type where an outer function type would have given one.
 */
export const effectFnDefaultParameterType = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require a type on each parameter with a default in an Effect.fn body, which is otherwise typed any"
    },
    messages: {
      untyped:
        "Give `{{parameter}}` a type: in an Effect.fn body, a parameter with a default and no type is typed `any`, not the default's type."
    }
  },
  create: (context) => ({
    CallExpression: (call) => {
      const body = effectFunctionBody(call)
      if (body === undefined) return
      for (const parameter of body.params) {
        if (parameter.type === "AssignmentPattern" && !parameter.left.typeAnnotation) {
          context.report({
            node: parameter,
            messageId: "untyped",
            data: { parameter: context.sourceCode.getText(parameter.left) }
          })
        }
      }
    }
  })
})

/** The `xrio` oxlint plugin. */
export default definePlugin({
  meta: { name: "xrio" },
  rules: { "effect-fn-default-parameter-type": effectFnDefaultParameterType }
})
