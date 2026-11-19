// SPDX-License-Identifier: AGPL-3.0-only
import { RuleTester } from "oxlint/plugins-dev"
import { describe, it } from "vitest"
import { effectFnDefaultParameterType } from "./Plugin.ts"

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } })

tester.run("effect-fn-default-parameter-type", effectFnDefaultParameterType, {
  valid: [
    {
      name: "a default with a type",
      code: `Effect.fn("Probe.typed")(function*(headless: boolean = true) { return headless })`
    },
    {
      // The compiler reports this one itself, through the Effect language service.
      name: "a parameter with neither a type nor a default",
      code: `Effect.fn("Probe.bare")(function*(headless) { return headless })`
    },
    {
      name: "a destructured default with a type",
      code: `Effect.fnUntraced(function*({ port }: { port: number } = { port: 0 }) { return port })`
    },
    {
      name: "a default in a function that Effect.fn is not given",
      code: `const launch = (headless = true) => Effect.succeed(headless)`
    },
    {
      name: "a default in a function given to another Effect function",
      code: `Effect.map(Effect.succeed(1), (value = 0) => value)`
    },
    {
      name: "a function that is not Effect's",
      code: `Other.fn("Probe.other")(function*(headless = true) { return headless })`
    }
  ],
  invalid: [
    {
      name: "a named Effect.fn",
      code: `Effect.fn("Probe.named")(function*(page: Page, headless = true) { return headless })`,
      errors: [{ messageId: "untyped", data: { parameter: "headless" } }]
    },
    {
      name: "an unnamed Effect.fn",
      code: `Effect.fn(function*(count = 1) { return count })`,
      errors: [{ messageId: "untyped", data: { parameter: "count" } }]
    },
    {
      name: "an Effect.fn given pipeable functions after its body",
      code: `Effect.fn("Probe.piped")(function*(count = 1) { return count }, Effect.orDie)`,
      errors: [{ messageId: "untyped", data: { parameter: "count" } }]
    },
    {
      name: "each untyped default, beside a typed one",
      code: `Effect.fn("Probe.several")(function*(a = 1, b: number = 2, c = "") { return a + b + c })`,
      errors: [
        { messageId: "untyped", data: { parameter: "a" } },
        { messageId: "untyped", data: { parameter: "c" } }
      ]
    },
    {
      name: "a destructured default in Effect.fnUntraced",
      code: `Effect.fnUntraced(function*({ port } = { port: 0 }) { return port })`,
      errors: [{ messageId: "untyped", data: { parameter: "{ port }" } }]
    },
    {
      name: "an Effect.fn whose body is an arrow function",
      code: `Effect.fn("Probe.arrow")((count = 1) => Effect.succeed(count))`,
      errors: [{ messageId: "untyped", data: { parameter: "count" } }]
    },
    {
      name: "a default in Effect.fnUntracedEager",
      code: `Effect.fnUntracedEager(function*(after = -1) { return after })`,
      errors: [{ messageId: "untyped", data: { parameter: "after" } }]
    }
  ]
})
