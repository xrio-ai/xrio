// SPDX-License-Identifier: AGPL-3.0-only
// What the `xrio` package's bundle puts in place of the content package's
// Files.ts, with the same exports, for where the package holds those files:
// the worker scripts are entry points of the bundle, beside every other
// module of it in dist/, and pdf.js's character maps are in cmaps/, at the
// package's root, where the build copies them (build.ts).
import { fileURLToPath } from "node:url"

/** The worker process's script, an entry point of the bundle. */
export const workerScript: URL = new URL("./Worker.js", import.meta.url)

/** The script of the thread that watches a worker process's memory, an entry point of the bundle. */
export const memoryWatchScript: URL = new URL("./MemoryWatch.js", import.meta.url)

/** The folder of pdf.js's character maps, ending with `/` on every platform, as pdf.js takes no other ending. */
export const characterMapFolder: string = `${fileURLToPath(new URL("../cmaps", import.meta.url))}/`
