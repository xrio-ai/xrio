// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Effect } from "effect"
import * as BrowserRun from "../src/BrowserRun.ts"
import * as StorageState from "../src/StorageState.ts"

const start = Effect.fn("StorageRecoveryProcess.start")(function*() {
  const state = yield* StorageState.make({ directory: process.argv[2] ?? "" })
  return yield* BrowserRun.use({
    ownerPath: process.argv[3] ?? "",
    browser: {
      executablePath: process.argv[4] ?? "",
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "disable_non_proxied_udp",
      environment: { LANG: "C" }
    }
  }, () => Effect.sync(() => process.stdout.write("BROWSER_READY\n")).pipe(Effect.andThen(Effect.never)))
    .pipe(Effect.provideService(StorageState.StorageState, state))
})
NodeRuntime.runMain(Effect.scoped(start()))
