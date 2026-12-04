// SPDX-License-Identifier: AGPL-3.0-only
// Where the files the Engine reads at run time are: the Persona library,
// beside the Engine's sources. The `xrio` package's build copies the library
// to the same place beside its bundle, which holds this module, so the one
// path serves both (apps/xrio/scripts/build.ts).
import { fileURLToPath } from "node:url"

/** The folder of the Persona library, one JSON file for each device. */
export const personaLibraryFolder: string = fileURLToPath(new URL("../personas", import.meta.url))
