// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { requestMetaAlone } from "./Common.ts"
import { described } from "./Field.ts"

/** The Engine's health: it is running and takes requests. An Engine that cannot take them does not answer at all. */
export const Health = Schema.Struct({
  status: described(Schema.Literal("ok"), "ok, once the Engine has started")
})
export type Health = typeof Health.Type

/**
 * The answer to a health request, `GET /v1/health`: the health in `data`,
 * and in `meta` the request's id alone, since it obtained nothing.
 */
export const HealthResponse = Schema.Struct({
  data: described(Health, "The Engine's health"),
  meta: requestMetaAlone
})
export type HealthResponse = typeof HealthResponse.Type
