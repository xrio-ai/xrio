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

/**
 * How many bytes one job keeps at most, unless the Engine's settings say
 * otherwise: its pages' requests and results, as the Engine's database keeps
 * them, in UTF-8, 32 GiB. Over about 8,900 saved pages of real sites, a page
 * kept about 1.6 MB with every Format, so 10,000 such pages, the most a Batch
 * takes, keep about 15 GiB: the bound is the least power of two at least
 * twice that. A Batch of pages made to be as long as one page's Formats may
 * be reaches it sooner.
 */
export const defaultJobMaxStoredBytes = 32 * 2 ** 30
