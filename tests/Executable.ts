// SPDX-License-Identifier: AGPL-3.0-only
import type { ServerResponse } from "node:http"

/**
 * An executable's first bytes. Chromium's Safe Browsing checks a download of
 * every file type it does not know to be safe, an executable's among them,
 * with Google's servers.
 */
export const executable = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(510, 0x41)])

/** Answers with `executable` as a file to save, named `setup.exe`. */
export const sendExecutable = (response: ServerResponse) => {
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-disposition": "attachment; filename=setup.exe"
  }).end(executable)
}
