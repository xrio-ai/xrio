// SPDX-License-Identifier: AGPL-3.0-only
import type { SearchBackendName } from "@xrio/contract"
import type { SearchBackend } from "../SearchBackend.ts"
import { bing } from "./Bing.ts"

/**
 * Every Search Backend this Engine has, by its name: a name the contract
 * lists and that has no backend here yet is refused when a Search names it.
 */
export const backends: { readonly [Name in SearchBackendName]?: SearchBackend & { readonly name: Name } } = { bing }

/** The backend a Search uses when neither its request nor the Engine's setting names one. */
export const backendByDefault: SearchBackendName = "bing"
