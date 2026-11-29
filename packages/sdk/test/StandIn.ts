// SPDX-License-Identifier: MIT
/**
 * What the SDK's tests share: a key of the form the Engine writes, a
 * stand-in of an Engine on 127.0.0.1, both clients of one, what a Promise
 * rejected with, and a value passed as a program without types can pass it.
 *
 * @module
 */
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createClient } from "../src/index.ts"
import * as XrioClient from "../src/XrioClient.ts"

/** A key in the contract's one form of an Engine's key (`EngineKey`). */
export const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hc"

/**
 * A stand-in of an Engine on 127.0.0.1, closed with the scope, that answers
 * each request with `answer`, given the request and its whole body as text;
 * and its URL.
 */
export const standIn = (answer: (request: IncomingMessage, body: string, response: ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const server: Server = createServer((request, response) => {
        let body = ""
        request.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8")
        })
        request.on("end", () => answer(request, body, response))
      })
      return new Promise<Server>((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)))
    }),
    (server) => Effect.sync(() => server.close())
  ).pipe(
    Effect.map((server) => {
      const address = server.address()
      return `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
    })
  )

/** Both clients of the Engine at `url`, the Effect client and the Promise client, given the key. */
export const clients = (url: string) =>
  Effect.all([
    XrioClient.make({ url, key }).pipe(Effect.provide(FetchHttpClient.layer)),
    Effect.promise(() => createClient({ url, key }))
  ])

/** What a Promise rejected with, or a failure of the test when it resolved. */
export const rejection = (promise: () => Promise<unknown>) =>
  Effect.promise(async () => {
    try {
      await promise()
    } catch (failure) {
      return failure
    }
    throw new Error("Expected a rejection")
  })

/** `value` where a parameter takes a `T`, as a program without types can pass it. */
// `T` is the type the value is passed as, which only the caller names.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
export const asIf = <T>(value: unknown): T =>
  // What the test passes is what the types forbid.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  value as T
