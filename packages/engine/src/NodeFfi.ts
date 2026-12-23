// SPDX-License-Identifier: AGPL-3.0-only
import { load as heldLoad } from "@xrio-ai/driver/NodeFfi"
import { firstFfiRelease } from "xrio-contract/windows"

// How the Engine loads Node's own foreign function interface, `node:ffi`,
// which Node 26.1 added, for the calls into the operating system that no
// module of Node's makes: which processes hold a machine's sockets; and on
// Windows, the owner and the access list of the state directory, the browser
// directory, all they hold and the folders they are in, the account the
// Engine runs as, the private folders it makes, and the key file's move into
// place. Node 24, the oldest Node the packages take, has no such
// module, so each caller checks the module for the part it uses.

/**
 * `node:ffi`, or `undefined` where this Node has none, loaded without the
 * warning Node prints as it first loads it in a thread, that the module is
 * experimental: the driver's, which the driver takes for its own calls too,
 * so that every thread that loads it holds it back alike.
 */
export const load: () => object | undefined = heldLoad

/**
 * Whether `module`, `node:ffi` as this Node loads it, holds `dlopen` and each
 * function `more` names: false where this Node has none. Each caller narrows
 * by it to the signatures it opens a library by, which it does not read.
 * The contract's `hasFfi`, which its reads on Windows take, asks the same of
 * `toBuffer` and `getRawPointer`, and a change to one is made to both.
 */
export const offers = (module: object | undefined, ...more: ReadonlyArray<string>): boolean =>
  module !== undefined && ["dlopen", ...more].every((name) => typeof Reflect.get(module, name) === "function")

/**
 * Why `who`, as "On Windows, the Engine" names it, cannot run on Node
 * `version`, which has no `node:ffi`: the release it needs, the contract's
 * `firstFfiRelease`, which a client's refusal names too, then `use`, what it
 * does through `node:ffi`, so that each refusal names the release alike.
 */
export const needed = (who: string, version: string, use: string) =>
  `${who} needs Node ${firstFfiRelease} or later, and this is Node ${version}: ${use}`

/**
 * Why `xrio` cannot run on Windows on Node `version`, as
 * `process.versions.node` gives it, which has no `node:ffi`, or one without
 * the functions the calls on Windows use: the one reason a refusal gives,
 * naming the release needed, the same whether `xrio` refuses to start or an
 * Engine refuses its state directory.
 */
export const windowsNeeds = (version: string) =>
  needed(
    "on Windows, xrio",
    version,
    "it reads the access lists of the state directory, the browser directory and all they hold, and who owns them "
      + "and the folders they are in, through functions of Node's node:ffi that this Node does not have"
  )
