// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { RequestMeta } from "./Common.ts"

/** The Engine's health: it is running and takes requests. An Engine that cannot take them does not answer at all. */
export const Health = Schema.Struct({ status: Schema.Literal("ok") })
export type Health = typeof Health.Type

/**
 * The answer to a health request, `GET /v1/health`: the health in `data`,
 * and in `meta` the request's id alone, since it obtained nothing.
 */
export const HealthResponse = Schema.Struct({ data: Health, meta: RequestMeta })
export type HealthResponse = typeof HealthResponse.Type
