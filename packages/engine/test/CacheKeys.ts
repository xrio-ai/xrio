// SPDX-License-Identifier: AGPL-3.0-only
import { FetchRequest } from "@xrio/contract"
import { Schema } from "effect"
import * as Cache from "../src/Cache.ts"

/** A request for the test article, with these `fields`. */
export const request = (fields: Readonly<Record<string, unknown>> = {}) =>
  Schema.decodeUnknownSync(FetchRequest)({ url: "https://example.com/article", ...fields })

/** The key and file of a request with these `fields`, which the cache keeps as `<key>.json`. */
export const named = (fields: Readonly<Record<string, unknown>> = {}) => {
  const key = Cache.keyOf(request(fields))
  return { key, file: `${key}.json` }
}
