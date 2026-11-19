// SPDX-License-Identifier: MIT
import { Schema } from "effect"

/** A job's id, given when it is submitted. */
export const JobId = Schema.String.pipe(Schema.brand("JobId"))
export type JobId = typeof JobId.Type

/** Where a job is: running until each of its items has ended, then completed, or cancelled before that. */
export const JobStatus = Schema.Literals(["running", "completed", "cancelled"])
export type JobStatus = typeof JobStatus.Type

/**
 * How long the Engine keeps a job once it has ended, with its results, unless
 * its settings say otherwise: 7 days. Then the job is removed, and asking for
 * it finds nothing.
 */
export const defaultJobRetentionMs = 7 * 24 * 60 * 60 * 1_000
