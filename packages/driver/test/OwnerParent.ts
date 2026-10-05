// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Exit, Schema, Scope, Stream } from "effect"
import { readFile } from "node:fs/promises"
import * as NodeBrowserOwner from "../src/NodeBrowserOwner.ts"

const run = Effect.fn("OwnerParent.run")(function*() {
  const marker = process.argv[4] ?? ""
  const mode = yield* Schema.decodeUnknownEffect(Schema.Literals(["kill", "wait"]))(process.argv[5] ?? "kill")
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const options = {
    ownerPath: process.argv[2] ?? "",
    executablePath: process.argv[3] ?? "",
    arguments: [marker, "hold"],
    environment: { PATH: "/usr/bin:/bin", LANG: "C" },
    ...(process.argv[6] === undefined ? {} : {
      ownedRun: { rootId: process.argv[6], rootPath: process.argv[7] ?? "", runId: process.argv[8] ?? "" }
    })
  }
  const owner = yield* NodeBrowserOwner.launch(options).pipe(Scope.provide(scope))
  const acknowledgement = yield* owner.events.pipe(Stream.take(1), Stream.runCollect)
  yield* Schema.decodeUnknownEffect(Schema.Literal("R"))(new TextDecoder().decode(acknowledgement[0]))
  const bytes = yield* Effect.promise(() => readFile(marker))
  yield* Schema.decodeUnknownEffect(Schema.Natural.check(Schema.isGreaterThan(0)))(bytes.length)
  yield* Effect.sync(() => {
    process.stdout.write(JSON.stringify({ ownerPid: owner.ownerPid, browserPid: owner.browserPid }) + "\n")
  })
  if (mode === "wait") {
    yield* Scope.close(scope, Exit.void)
    const completion = yield* owner.completion
    return yield* Effect.sync(() => {
      process.stdout.write(JSON.stringify(completion) + "\n")
    })
  }
  return yield* Effect.never
})

Effect.runPromise(Effect.scoped(run())).catch(() => {
  process.exitCode = 1
})
