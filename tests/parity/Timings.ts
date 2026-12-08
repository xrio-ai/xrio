// SPDX-License-Identifier: AGPL-3.0-only

/** The median of `values`, or `NaN` where there are none. */
export const median = (values: ReadonlyArray<number>): number => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length / 2
  return Number.isInteger(middle)
    ? ((sorted[middle - 1] ?? Number.NaN) + (sorted[middle] ?? Number.NaN)) / 2
    : sorted[Math.floor(middle)] ?? Number.NaN
}

/** How far the reading of `readings` farthest outside the range of `others` lies outside it, or 0. */
const farthestOutside = (readings: ReadonlyArray<number>, others: ReadonlyArray<number>): number => {
  const low = Math.min(...others)
  const high = Math.max(...others)
  return Math.max(0, ...readings.map((reading) => Math.max(low - reading, reading - high)))
}

/**
 * Whether two groups of timings of one thing, each taken one way, differ by
 * more than `bound`: their medians lie more than `bound` apart, or a reading
 * of either lies more than `bound` outside the other's range. The medians
 * alone would miss groups that every reading tells apart but whose middles
 * match, as 3, 3, 250 and 250 ms against 125 to 128 ms.
 */
export const differBeyond = (bound: number, one: ReadonlyArray<number>, other: ReadonlyArray<number>): boolean =>
  Math.abs(median(one) - median(other)) > bound ||
  farthestOutside(one, other) > bound ||
  farthestOutside(other, one) > bound
