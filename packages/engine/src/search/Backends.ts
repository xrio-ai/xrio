// SPDX-License-Identifier: AGPL-3.0-only
import type { SearchBackendName } from "@xrio/contract"
import { bing } from "./Bing.ts"
import { duckDuckGo } from "./DuckDuckGo.ts"
import type { SearchBackend } from "./SearchBackend.ts"

/**
 * The Engine's Search Backends, by name: one for each name the contract
 * lists, which the type holds, so that a Search names none the Engine lacks.
 */
export const backends: { readonly [Name in SearchBackendName]: SearchBackend & { readonly name: Name } } = {
  bing,
  duckduckgo: duckDuckGo
}

/** The backend a Search uses when neither its request nor the Engine's setting names one. */
export const backendByDefault: SearchBackendName = "bing"
