// SPDX-License-Identifier: AGPL-3.0-only
import { CountryCode } from "@xrio/contract"
import { Option, Schema } from "effect"

// Codes that ISO 3166 leaves for private use, which sources of location answer
// with for an address they cannot place, such as `XX` or `ZZ`.
const privateUseCountry = /^(AA|Q[M-Z]|X[A-Z]|ZZ)$/

/**
 * Two letters, in either case, as the CountryCode a request's `country`
 * takes, codes for private use included; undefined for anything else.
 */
export const countryCodeOf = (value: string | undefined): CountryCode | undefined =>
  // Checked before case mapping, which turns `ß` into `SS`.
  value === undefined || !/^[a-zA-Z]{2}$/.test(value)
    ? undefined
    : Option.getOrUndefined(Schema.decodeOption(CountryCode)(value.toUpperCase()))

/**
 * The country a source of location names, as a CountryCode, or undefined
 * when it names none: not two letters, or a code for private use.
 */
export const countryOf = (value: string | undefined): CountryCode | undefined => {
  const code = countryCodeOf(value)
  return code === undefined || privateUseCountry.test(code) ? undefined : code
}
