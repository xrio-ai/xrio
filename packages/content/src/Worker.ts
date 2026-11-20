// SPDX-License-Identifier: AGPL-3.0-only
// The worker process that `Workers.ts` starts: it reads pages for the Content
// service, off the Engine's thread, and holds each page it parsed for a
// Verdict until the page is rendered or let go.
import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner"
import { Effect, Layer } from "effect"
import { RpcServer } from "effect/rpc"
import { inspectPage, renderPage } from "./Reading.ts"
import { ContentRpcs } from "./Rpcs.ts"

// The pages this worker parsed for their signals and holds for their render,
// by the number their caller gave them.
const held = new Map<number, Document>()

/** Takes the page held under `page`, if any: a render cleans it, so it serves one render only. */
const take = (page: number | undefined): Document | undefined => {
  if (page === undefined) return undefined
  const document = held.get(page)
  held.delete(page)
  return document
}

const handlers = ContentRpcs.toLayer({
  Inspect: ({ page, source, mode }) =>
    inspectPage(source, mode).pipe(
      Effect.map(({ signals, parsed }) => {
        if (parsed !== undefined) held.set(page, parsed)
        return signals
      })
    ),
  Render: ({ page, source, options }) => Effect.suspend(() => renderPage(source, options, take(page))),
  Release: ({ page }) => Effect.sync(() => void held.delete(page))
})

// A worker ends only as the Engine ends it: when the Engine's pool kills it,
// or when its channel to the Engine closes, as when the Engine is killed. A
// terminal's Ctrl+C, or a service manager stopping every process of the
// Engine's, reaches the worker too, which shares the Engine's process group:
// it is left to the Engine, which closes its pool as it stops.
process.once("disconnect", () => process.exit(0))
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => undefined)

RpcServer.layer(ContentRpcs).pipe(
  Layer.provide(handlers),
  Layer.provide(RpcServer.layerProtocolWorkerRunner),
  Layer.provide(NodeWorkerRunner.layer),
  Layer.launch,
  Effect.runFork
)
