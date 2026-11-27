// SPDX-License-Identifier: MIT
import { Schema } from "effect"

/** The Engine's health: it is running and takes requests. An Engine that cannot take them does not answer at all. */
export const Health = Schema.Struct({ status: Schema.Literal("ok") })
export type Health = typeof Health.Type

/**
 * The answer to a health request, `GET /v1/health`: the health in `data`.
 * It has no `meta` yet: a result that obtained nothing is to carry one holding
 * its request id alone, which the REST API adds.
 */
export const HealthResponse = Schema.Struct({ data: Health })
export type HealthResponse = typeof HealthResponse.Type
